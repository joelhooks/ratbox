import { createHash, randomUUID } from "node:crypto"
import { constants, createReadStream, createWriteStream, existsSync, openSync, readFileSync } from "node:fs"
import { copyFile, link, mkdir, open, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { backup, DatabaseSync } from "node:sqlite"
import { Transform, type Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { isDeepStrictEqual } from "node:util"
import { Hash, partCount, partLength, Published, Ref, Size } from "@ratbox/domain"
import { Clock, Effect, Schema, Stream } from "effect"
import { Grants, loadFile, type ServerConfig } from "./config.ts"
import { openDatabase, rebuild, workload, bindStore, checkBinding } from "./database.ts"
import { asFailure, decode, fail, Failure } from "./errors.ts"
import { ObjectStore, type Objects } from "./storage/contract.ts"

const Entry = Schema.Struct({ ref: Ref, key: Hash, bytes: Size, sha256: Hash })
type Entry = typeof Entry.Type
const Manifest = Schema.Struct({
  format: Schema.Literal("ratbox-1"),
  createdAt: Schema.Int,
  database: Hash,
  objects: Schema.Array(Entry),
})
type Manifest = typeof Manifest.Type
const bad = () =>
  fail("BackupInvalid", "Check snapshot files and checksums. Restore only a complete, trusted snapshot.")
const conflict = () => fail("RestoreConflict", "Select an unused database path and a dedicated empty store.")
const readable = (path: string) => new DatabaseSync(path, { readOnly: true, timeout: 5000 })
const stream = (file: string) =>
  createReadStream(file, { fd: openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW), autoClose: true })
const syncFile = async (file: string) => {
  const handle = await open(file, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
function entries(db: DatabaseSync): readonly Entry[] {
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw bad()
  const event = Schema.decodeUnknownSync(Schema.fromJsonString(Published))
  const objects = db
    .prepare("SELECT id,seq,event FROM events WHERE kind='DriveFile' ORDER BY position")
    .all()
    .map((row) => {
      const {
        key,
        receipt: { ref, sha256, bytes },
      } = event(row.event)
      if (ref !== row.id + "@" + row.seq) throw bad()
      return { ref, key, sha256, bytes }
    })
  if (new Set(objects.map((o) => o.key)).size !== objects.length) throw bad()
  return objects
}
// Audit and backup also open pre-v4 ledgers read-only.
function tombstones(db: DatabaseSync) {
  const retired = new Map<string, string>()
  const unfinished = new Set<string>()
  if (db.prepare("PRAGMA user_version").get()?.user_version === 4) {
    for (const row of db.prepare("SELECT ticket,ref,state FROM tombstones").all()) {
      const ref = decode(Ref, row.ref)
      retired.set(decode(Hash, row.ticket), ref)
      if (row.state !== "complete") unfinished.add(ref)
    }
  }
  return { retired, unfinished }
}

const checksum = async (file: string) => {
  const hash = createHash("sha256")
  for await (const chunk of stream(file)) hash.update(chunk)
  return hash.digest("hex")
}
const verifyFile = async (source: Readable, entry: Entry, dest?: string) => {
  const hash = createHash("sha256")
  let bytes = 0
  const digest = (chunk: Buffer) => {
    hash.update(chunk)
    bytes += chunk.length
  }
  if (dest !== undefined) {
    const meter = new Transform({
      transform(chunk: Buffer, _, done) {
        digest(chunk)
        done(bytes > entry.bytes ? bad() : null, chunk)
      },
    })
    await pipeline(source, meter, createWriteStream(dest, { flags: "wx", mode: 0o600 }))
    await syncFile(dest)
  } else for await (const chunk of source) digest(chunk)
  if (bytes !== entry.bytes || hash.digest("hex") !== entry.sha256) throw bad()
}

const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: asFailure })
const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      Schema.is(Failure)(cause)
        ? cause
        : fail("BackupInvalid", "Check snapshot paths, available space and file permissions."),
  })

const sourceDatabase = Effect.fn("Maintenance.source")(function* (path: string, binding: string) {
  const db = yield* Effect.acquireRelease(
    attempt(() => readable(path)),
    (db) => Effect.sync(() => db.close()),
  )
  yield* attempt(() => checkBinding(db, binding))
  return db
})

export const audit = Effect.fn("Maintenance.audit")(function* (config: ServerConfig, verify: boolean) {
  const store = yield* ObjectStore
  const db = yield* sourceDatabase(config.database, store.binding)
  const { retired, unfinished } = yield* attempt(() => tombstones(db))
  const inventoryFailure = (error: Failure) =>
    unfinished.size
      ? fail(
          "PurgeIncomplete",
          unfinished.size + " unfinished purge(s). Restore storage and rerun purge. " + error.detail,
        )
      : error
  const objects = yield* attempt(() => entries(db))
  const committed = new Map(objects.map((entry) => [entry.key, entry]))
  const pending = db.prepare("SELECT 1 FROM heads WHERE kind='Upload' AND id=?")
  const unmatched: string[] = []
  let reserved = 0,
    unknown = 0,
    verified = 0
  yield* Stream.runForEach(store.keys, (key) =>
    Effect.sync(() => {
      if (committed.delete(key)) return
      const ref = retired.get(key)
      if (ref) {
        unfinished.add(ref)
        return
      }
      if (pending.get(key)) reserved++
      else unknown++
      if (unmatched.length < 20 && Schema.is(Hash)(key)) unmatched.push(key)
    }),
  ).pipe(Effect.mapError(inventoryFailure))
  const multipart = yield* Stream.runCount(
    store.multipart.pipe(
      Stream.tap(({ key }) =>
        Effect.sync(() => {
          const ref = retired.get(key)
          if (ref) unfinished.add(ref)
        }),
      ),
    ),
  ).pipe(Effect.mapError(inventoryFailure))
  if (verify)
    for (const entry of objects) {
      if (!committed.has(entry.key)) {
        yield* store.verify({ key: entry.key, intent: entry }).pipe(Effect.mapError(inventoryFailure))
        verified++
      }
    }
  return {
    adapter: store.name,
    ...workload(db),
    purged: retired.size - unfinished.size,
    unfinishedPurges: unfinished.size,
    unfinishedRefs: [...unfinished].slice(0, 20),
    recorded: objects.length,
    verified,
    missing: committed.size,
    missingRefs: [...committed.values()].slice(0, 20).map((e) => e.ref),
    unpublished: reserved,
    unknown,
    multipart,
    unmatchedKeys: unmatched,
  }
}, Effect.scoped)

const copyDatabase = Effect.fn("Maintenance.copyDatabase")(function* (
  path: string,
  target: string,
  binding: string,
) {
  const source = yield* sourceDatabase(path, binding)
  if (yield* attempt(() => tombstones(source).unfinished.size > 0))
    return yield* fail("PurgeIncomplete", "Finish pending purges before taking a snapshot.")
  yield* io(() => backup(source, target))
  const copy = yield* sourceDatabase(target, binding)
  return yield* attempt(() => entries(copy))
}, Effect.scoped)

const copyOriginal = Effect.fn("Maintenance.copyOriginal")(function* (
  store: Objects,
  entry: Entry,
  dest: string,
) {
  const body = yield* store.read(entry.key)
  yield* io(() => verifyFile(body, entry, dest))
}, Effect.scoped)

export const snapshot = Effect.fn("Maintenance.snapshot")(function* (
  config: ServerConfig,
  directory: string,
) {
  const store = yield* ObjectStore
  const database = join(directory, "domain.sqlite")
  const originals = join(directory, "originals")
  yield* io(async () => {
    await mkdir(directory, { mode: 0o700 })
    await mkdir(originals, { mode: 0o700 })
  })
  const objects = yield* copyDatabase(config.database, database, store.binding)
  yield* io(() => syncFile(database))
  const manifest: Manifest = {
    format: "ratbox-1",
    createdAt: yield* Clock.currentTimeMillis,
    database: yield* io(() => checksum(database)),
    objects,
  }
  for (const entry of objects) yield* copyOriginal(store, entry, join(originals, entry.key))
  const done = join(directory, "manifest.json")
  return yield* io(async () => {
    await writeFile(done, JSON.stringify(manifest) + "\n", { flag: "wx", mode: 0o600 })
    await syncFile(done)
    await syncFile(originals)
    await syncFile(directory)
    await syncFile(dirname(directory))
    return {
      adapter: store.name,
      directory,
      manifest: await checksum(done),
      objects: objects.length,
      bytes: objects.reduce((n, e) => n + e.bytes, 0),
    }
  })
})

async function validate(directory: string, expected: string) {
  try {
    const file = join(directory, "manifest.json")
    if ((await checksum(file)) !== expected) throw bad()
    const manifest = decode(Manifest, JSON.parse(readFileSync(file, "utf8")))
    const database = join(directory, "domain.sqlite")
    if ((await checksum(database)) !== manifest.database) throw bad()
    const copy = readable(database)
    try {
      if (!isDeepStrictEqual(entries(copy), manifest.objects)) throw bad()
    } finally {
      copy.close()
    }
    for (const entry of manifest.objects)
      await verifyFile(stream(join(directory, "originals", entry.key)), entry)
    return { database, manifest }
  } catch {
    throw bad()
  }
}

const importObject = Effect.fn("Maintenance.importObject")(function* (
  store: Objects,
  source: string,
  entry: Entry,
) {
  const file = yield* Effect.acquireRelease(
    io(() => open(source, constants.O_RDONLY | constants.O_NOFOLLOW)),
    (file) => Effect.promise(() => file.close()),
  )
  const count = partCount(entry.bytes)
  const upload = count === 1 ? null : yield* store.begin(entry.key)
  const tags: string[] = []
  for (let n = 1; n <= count; n++) {
    const chunk = yield* io(async () => {
      const chunk = Buffer.alloc(partLength(entry.bytes, n))
      let read = 0
      while (read < chunk.length) {
        const { bytesRead } = await file.read(chunk, read, chunk.length - read)
        if (!bytesRead) throw bad()
        read += bytesRead
      }
      return chunk
    })
    tags.push(yield* store.part(entry.key, upload, n, chunk))
  }
  if (upload !== null) yield* store.complete(entry.key, upload, tags)
  yield* store.verify({ key: entry.key, intent: entry })
}, Effect.scoped)

export const restore = Effect.fn("Maintenance.restore")(function* (
  config: ServerConfig,
  from: string,
  expected: string,
) {
  const store = yield* ObjectStore
  const destination = config.database
  if (["", "-shm", "-wal", "-journal"].some((ext) => existsSync(destination + ext))) return yield* conflict()
  yield* attempt(() => loadFile(Grants, config.grants, false))
  const { database, manifest } = yield* io(() => validate(from, expected))
  if (!(yield* store.empty())) return yield* conflict()
  const stage = destination + "." + randomUUID() + ".partial"
  yield* Effect.acquireRelease(
    io(() => copyFile(database, stage, constants.COPYFILE_EXCL)),
    () => Effect.promise(() => unlink(stage)),
  )
  yield* io(async () => {
    if ((await checksum(stage)) !== manifest.database) throw bad()
    const copy = openDatabase(stage)
    try {
      copy.exec("DELETE FROM parts; DELETE FROM sessions; DELETE FROM storage")
      bindStore(copy, store.binding)
      rebuild(copy)
      copy.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      copy.close()
    }
    await syncFile(stage)
  })
  for (const object of manifest.objects)
    yield* importObject(store, join(from, "originals", object.key), object)
  yield* io(async () => {
    await link(stage, destination)
    await syncFile(dirname(destination))
  })
  return {
    adapter: store.name,
    restored: manifest.objects.length,
    index: "pending",
    grants: "operator-supplied",
  }
}, Effect.scoped)
