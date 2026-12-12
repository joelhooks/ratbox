import { DatabaseSync } from "node:sqlite"
import { Published, splitRef } from "@ratbox/domain"
import { Schema } from "effect"

const createDocuments =
  "CREATE VIRTUAL TABLE docs USING fts5(name,body,position UNINDEXED,page UNINDEXED,tokenize='unicode61 remove_diacritics 2');"

export function openDatabase(filename: string) {
  const db = new DatabaseSync(filename, { timeout: 5000 })
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY",
  )
  const version = db.prepare("PRAGMA user_version").get()?.user_version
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
  } else if (version !== 1 && version !== 2) {
    db.close()
    throw new Error("Unsupported Ratbox database version")
  }
  if (version !== 2) {
    transaction(db, () =>
      db.exec(`
      ALTER TABLE deliveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE deliveries ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version=2;
    `),
    )
  }
  return db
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
