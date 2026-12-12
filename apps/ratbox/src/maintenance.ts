import { createHash, randomUUID } from "node:crypto"
import { constants, createReadStream, createWriteStream, existsSync, openSync, readFileSync } from "node:fs"
import { copyFile, link, mkdir, open, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { backup, DatabaseSync } from "node:sqlite"
import { Transform, type Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { isDeepStrictEqual } from "node:util"
import { Hash, partCount, partLength, Published, Ref, Size } from "@ratbox/domain"
import { Schema } from "effect"
import { Grants, loadFile, type ServerConfig } from "./config.ts"
import { openDatabase, rebuild, workload } from "./database.ts"
import { decode, fail, Failure } from "./errors.ts"
import type { Objects } from "./objects.ts"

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
const conflict = () => fail("RestoreConflict", "Select an unused database path and a dedicated empty bucket.")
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

async function* keys(store: Objects) {
  let cursor: string | undefined
  do {
    const page = await store.list(cursor)
    yield* page.keys
    if (page.next && page.next === cursor)
      throw fail("StoreUnavailable", "The object listing did not advance.")
    cursor = page.next
  } while (cursor)
}

export async function audit(config: ServerConfig, store: Objects, verify: boolean) {
  const db = readable(config.database)
  try {
    const objects = entries(db)
    const committed = new Map(objects.map((entry) => [entry.key, entry]))
    const pending = db.prepare("SELECT 1 FROM heads WHERE kind='Upload' AND id=?")
    const unmatched: string[] = []
    let reserved = 0,
      unknown = 0,
      multipart = 0,
      verified = 0
    for await (const key of keys(store)) {
      if (committed.delete(key)) continue
      if (pending.get(key)) reserved++
      else unknown++
      if (unmatched.length < 20 && Schema.is(Hash)(key)) unmatched.push(key)
    }
    for await (const _item of store.multipart()) multipart++
    if (verify)
      for (const entry of objects) {
        if (!committed.has(entry.key)) {
          await store.verify({ key: entry.key, intent: entry })
          verified++
        }
      }
    const missing = [...committed.values()].slice(0, 20).map((e) => e.ref)
    return {
      ...workload(db),
      recorded: objects.length,
      verified,
      missing: committed.size,
      missingRefs: missing,
      unpublished: reserved,
      unknown,
      multipart,
      unmatchedKeys: unmatched,
    }
  } finally {
    db.close()
  }
}

export async function snapshot(config: ServerConfig, store: Objects, directory: string) {
  const database = join(directory, "domain.sqlite")
  const originals = join(directory, "originals")
  await mkdir(directory, { mode: 0o700 })
  await mkdir(originals, { mode: 0o700 })
  const source = readable(config.database)
  try {
    await backup(source, database)
  } finally {
    source.close()
  }
  const copy = readable(database)
  const objects = (() => {
    try {
      return entries(copy)
    } finally {
      copy.close()
    }
  })()
  await syncFile(database)
  const manifest: Manifest = {
    format: "ratbox-1",
    createdAt: Date.now(),
    database: await checksum(database),
    objects,
  }
  for (const entry of objects) {
    await verifyFile(await store.read(entry.key), entry, join(originals, entry.key))
  }
  const done = join(directory, "manifest.json")
  await writeFile(done, JSON.stringify(manifest) + "\n", { flag: "wx", mode: 0o600 })
  await syncFile(done)
  await syncFile(originals)
  await syncFile(directory)
  return {
    directory,
    manifest: await checksum(done),
    objects: objects.length,
    bytes: objects.reduce((n, e) => n + e.bytes, 0),
  }
}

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

async function importObject(store: Objects, source: string, entry: Entry) {
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const count = partCount(entry.bytes)
    const upload = count === 1 ? null : await store.begin(entry.key)
    const etags: string[] = []
    for (let n = 1; n <= count; n++) {
      const chunk = Buffer.alloc(partLength(entry.bytes, n))
      let read = 0
      while (read < chunk.length) {
        const { bytesRead } = await file.read(chunk, read, chunk.length - read)
        if (!bytesRead) throw bad()
        read += bytesRead
      }
      etags.push(await store.part(entry.key, upload, n, chunk))
    }
    if (upload !== null) await store.complete(entry.key, upload, etags)
    await store.verify({ key: entry.key, intent: entry })
  } finally {
    await file.close()
  }
}

export async function restore(config: ServerConfig, store: Objects, from: string, expected: string) {
  const destination = config.database
  if (["", "-shm", "-wal", "-journal"].some((ext) => existsSync(destination + ext))) throw conflict()
  loadFile(Grants, config.grants, false)
  const { database, manifest } = await validate(from, expected)
  if (!(await store.empty())) throw conflict()
  const stage = destination + "." + randomUUID() + ".partial"
  await copyFile(database, stage, constants.COPYFILE_EXCL)
  try {
    if ((await checksum(stage)) !== manifest.database) throw bad()
    const copy = openDatabase(stage)
    try {
      copy.exec("DELETE FROM parts")
      rebuild(copy)
      copy.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      copy.close()
    }
    await syncFile(stage)
    for (const object of manifest.objects)
      await importObject(store, join(from, "originals", object.key), object)
    await link(stage, destination)
    return { restored: manifest.objects.length, index: "pending", grants: "operator-supplied" }
  } catch (error) {
    if (Schema.is(Failure)(error)) throw error
    throw fail(
      "BackupInvalid",
      "Restore failed. Preserve the partial bucket for review and retry into a fresh destination.",
    )
  } finally {
    await unlink(stage)
  }
}
