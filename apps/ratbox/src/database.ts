import { existsSync, statSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { Published, splitRef } from "@ratbox/domain"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import { asFailure, fail } from "./errors.ts"
import { ObjectStore } from "./storage/contract.ts"

const createDocuments =
  "CREATE VIRTUAL TABLE docs USING fts5(name,body,position UNINDEXED,page UNINDEXED,tokenize='unicode61 remove_diacritics 2');"

export function openDatabase(filename: string) {
  const db = new DatabaseSync(filename, { timeout: 5000 })
  try {
    initializeDatabase(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function initializeDatabase(db: DatabaseSync) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version
  if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4)
    throw new Error("Unsupported Ratbox database version")
  if (version === 0 && db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get())
    throw new Error("Expected a dedicated empty database")
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY",
  )
  if (version === 0) {
    transaction(db, () =>
      db.exec(`
      CREATE TABLE heads (
        kind TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(kind,id)
      ) STRICT;
      CREATE TABLE events (
        position INTEGER PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL,
        seq INTEGER NOT NULL, event TEXT NOT NULL, envelope TEXT NOT NULL,
        UNIQUE(kind,id,seq)
      ) STRICT;
      CREATE TABLE receipts (
        kind TEXT NOT NULL, id TEXT NOT NULL, command TEXT NOT NULL, response TEXT NOT NULL,
        PRIMARY KEY(kind,id,command)
      ) STRICT;
      CREATE TABLE deliveries (
        position INTEGER PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0, UNIQUE(source,seq)
      ) STRICT;
      CREATE INDEX todo ON deliveries(position) WHERE done=0;
      CREATE TABLE seen (issuer TEXT NOT NULL, nonce TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY(issuer,nonce)) STRICT;
      CREATE INDEX expiry ON seen(until);
      CREATE TABLE parts (
        upload TEXT NOT NULL, part INTEGER NOT NULL, sha TEXT NOT NULL, etag TEXT NOT NULL,
        PRIMARY KEY(upload,part)
      ) STRICT;
      CREATE TABLE indexed (
        position INTEGER PRIMARY KEY REFERENCES events(position),
        ref TEXT UNIQUE NOT NULL, status TEXT NOT NULL, actor TEXT NOT NULL,
        media TEXT NOT NULL, stamp INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX by_actor ON indexed(actor,position);
      CREATE INDEX by_media ON indexed(media,position);
      CREATE TABLE inputs (
        source TEXT NOT NULL, position INTEGER NOT NULL REFERENCES indexed(position) ON DELETE CASCADE,
        PRIMARY KEY(source,position)
      ) STRICT;
      ${createDocuments}
      PRAGMA user_version=1;
    `),
    )
  }
  if (version === 0 || version === 1) {
    transaction(db, () =>
      db.exec(`
      ALTER TABLE deliveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE deliveries ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version=2;
    `),
    )
  }
  if (version !== 3 && version !== 4) {
    transaction(db, () =>
      db.exec(`
      CREATE TABLE storage (singleton INTEGER PRIMARY KEY CHECK(singleton=1), binding TEXT NOT NULL) STRICT;
      CREATE TABLE sessions (upload TEXT PRIMARY KEY, session TEXT NOT NULL, remote TEXT NOT NULL) STRICT;
      INSERT INTO sessions
        SELECT id, json_extract(state,'$.uploadId'), json_extract(state,'$.uploadId')
        FROM heads WHERE kind='Upload' AND json_extract(state,'$.uploadId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM events WHERE kind='DriveFile'
              AND id=json_extract(heads.state,'$.reservation.fileId')
              AND seq=json_extract(heads.state,'$.reservation.base')+1
          );
      PRAGMA user_version=3;
    `),
    )
  }
  if (version !== 4) {
    transaction(db, () =>
      db.exec(`
      CREATE TABLE tombstones (
        ref TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL,
        stamp INTEGER NOT NULL, operator TEXT NOT NULL,
        reason TEXT CHECK(reason IN ('mistake','request','policy')),
        state TEXT NOT NULL CHECK(state IN ('pending','complete'))
      ) STRICT;
      PRAGMA user_version=4;
    `),
    )
  }
}

export function workload(db: DatabaseSync) {
  const count = (sql: string) => Number(db.prepare(sql).get()?.n)
  return {
    revisions: count("SELECT count(*) AS n FROM events WHERE kind='DriveFile'"),
    pending: count("SELECT count(*) AS n FROM deliveries WHERE done=0"),
    failed: count("SELECT count(*) AS n FROM indexed WHERE status='failed'"),
  }
}

export function transaction<A>(db: DatabaseSync, write: () => A): A {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = write()
    db.exec("COMMIT")
    return result
  } catch (cause) {
    db.exec("ROLLBACK")
    throw cause
  }
}

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Published))
export function revision(db: DatabaseSync, ref: string) {
  const { id, rev } = splitRef(ref)
  const row = db
    .prepare(`SELECT position,event FROM events WHERE kind='DriveFile' AND id=? AND seq=?`)
    .get(id, rev)
  if (!row) return undefined
  const event = decodeEvent(row.event)
  if (event.receipt.ref !== ref || typeof row.position !== "number")
    throw new Error("Invalid stored revision")
  return { position: row.position, ...event }
}

export function isPurged(db: DatabaseSync, ref: string) {
  return !!db.prepare("SELECT 1 FROM tombstones WHERE ref=?").get(ref)
}

export function rebuild(db: DatabaseSync) {
  transaction(db, () =>
    db.exec(`
    DROP TABLE IF EXISTS docs;
    ${createDocuments}
    DELETE FROM inputs;
    DELETE FROM indexed;
    UPDATE deliveries SET done=0,retry_at=0,attempts=0;
  `),
  )
}

export class Database extends Context.Service<Database, DatabaseSync>()("Ratbox/Database") {}

export const storeConflict = () =>
  fail(
    "RestoreConflict",
    "This database and object store do not match. Use the original pair or restore a verified snapshot into a fresh pair.",
  )

export function checkBinding(db: DatabaseSync, binding: string) {
  // Existing v1/v2 installations predate storage selection.
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage'").get()
  const row = exists && db.prepare("SELECT binding FROM storage WHERE singleton=1").get()
  if (row && row.binding !== binding) throw storeConflict()
  return !!row
}

export function bindStore(db: DatabaseSync, binding: string) {
  db.prepare("INSERT INTO storage VALUES(1,?)").run(binding)
}

const databaseFailure = () => fail("Configuration", "Check the Ratbox database path, format and permissions.")

export const databaseLayer = (path: string, mode: "normal" | "exclusive" = "normal") =>
  Layer.effect(
    Database,
    Effect.gen(function* () {
      const store = yield* ObjectStore
      const fresh = yield* Effect.try({
        try: () => !existsSync(path) || statSync(path).size === 0,
        catch: databaseFailure,
      })
      if (fresh && mode === "exclusive") return yield* databaseFailure()
      if (fresh && !(yield* store.empty())) return yield* storeConflict()
      const db = yield* Effect.acquireRelease(
        Effect.try({
          try: () => new DatabaseSync(path, { timeout: mode === "exclusive" ? 0 : 5000 }),
          catch: databaseFailure,
        }),
        (db) => Effect.sync(() => db.close()),
      )
      // Set this before the first WAL access. Even an idle service holds a shared
      // lock. EXCLUSIVE retains the file lock across commits until db.close().
      if (mode === "exclusive")
        yield* Effect.try({
          try: () => db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT"),
          catch: (cause) =>
            cause instanceof Error && "errcode" in cause && cause.errcode === 5
              ? fail(
                  "LedgerBusy",
                  "Purge unfinished: ledger locked; the ledger copy may still be present. Stop the service, close other readers and rerun purge.",
                )
              : databaseFailure(),
        })
      const bound = yield* Effect.try({ try: () => checkBinding(db, store.binding), catch: asFailure })
      // Check an old, unbound ledger before making any schema changes. A bound
      // ledger can always serve existing metadata while the provider is offline.
      if (!fresh && !bound) {
        const previous = yield* Effect.try({
          try: () => {
            const row = db
              .prepare("SELECT event FROM events WHERE kind='DriveFile' ORDER BY position LIMIT 1")
              .get()
            return {
              sample: row ? decodeEvent(row.event).key : undefined,
              hasUploads: !!db.prepare("SELECT 1 FROM heads LIMIT 1").get(),
            }
          },
          catch: databaseFailure,
        })
        if (previous.sample) {
          if (!(yield* store.exists(previous.sample))) return yield* storeConflict()
        } else if (previous.hasUploads) {
          const owns = db.prepare("SELECT 1 FROM heads WHERE kind='Upload' AND id=?")
          const requireOwned = (key: string) => (owns.get(key) ? Effect.void : Effect.fail(storeConflict()))
          yield* Stream.runForEach(store.keys, requireOwned)
          yield* Stream.runForEach(store.multipart, (session) => requireOwned(session.key))
        } else if (!(yield* store.empty())) return yield* storeConflict()
      }
      yield* Effect.try({
        try: () => {
          initializeDatabase(db)
          if (!bound) bindStore(db, store.binding)
        },
        catch: databaseFailure,
      })
      return db
    }),
  )
