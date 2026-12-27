import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"
import { digest, ObjectStore } from "../src/storage/contract.ts"
import { filesystemLayer } from "../src/storage/filesystem.ts"
import { Database, databaseLayer, openDatabase } from "../src/database.ts"

const key = digest("ticket")
const bytes = Buffer.from("original text")
const expected = { key, intent: { bytes: bytes.length, sha256: digest(bytes) } }
const temporary = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "ratbox-files-"))),
  (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
)
const useDirectory = (root: string) => Layer.provide(filesystemLayer(join(root, "objects")))
it.effect("publishes privately, rejects overlapping creates and releases reads with their scope", () =>
  Effect.gen(function* () {
    const root = yield* temporary
    yield* Effect.gen(function* () {
      const store = yield* ObjectStore
      yield* store.initialize()
      yield* store.initialize()
      expect(yield* store.empty()).toBe(true)
      const writes = yield* Effect.all(
        [store.part(key, null, 1, bytes), store.part(key, null, 1, bytes)].map(Effect.result),
        { concurrency: 2 },
      )
      expect(writes.filter((r) => r._tag === "Success")).toHaveLength(1)
      expect(yield* store.empty()).toBe(false)
      expect(yield* Stream.runCollect(store.keys)).toEqual([key])
      yield* store.verify(expected)
      const original = join(root, "objects", "originals", key)
      expect((yield* Effect.promise(() => stat(original))).mode & 0o777).toBe(0o600)
      expect((yield* Effect.promise(() => stat(join(root, "objects")))).mode & 0o777).toBe(0o700)
      expect(yield* Effect.promise(() => readdir(join(root, "objects", "uploads")))).toEqual([])
      const closed = yield* Effect.scoped(store.read(key))
      expect(closed.destroyed).toBe(true)
      const stream = yield* store.read(key, { start: 0, end: 7, total: bytes.length })
      expect(Buffer.concat(yield* Effect.promise(() => stream.toArray())).toString()).toBe("original")
      expect((yield* Effect.flip(store.read(key, { start: 1, end: 3, total: bytes.length + 1 }))).code).toBe(
        "Integrity",
      )
      expect((yield* Effect.flip(store.read(key, { start: 1, end: 4, total: 3 }))).code).toBe("InvalidInput")
      yield* Effect.promise(() => writeFile(original, "different"))
      expect((yield* Effect.flip(store.verify(expected))).code).toBe("Integrity")
    }).pipe(Effect.provide(filesystemLayer(join(root, "objects"))))
  }),
)
it.effect("resumes multipart across acquisitions and validates every part before atomic assembly", () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const layer = filesystemLayer(root)
    const { id, last } = yield* Effect.gen(function* () {
      const store = yield* ObjectStore
      yield* store.initialize()
      const id = yield* store.begin(key)
      const last = yield* store.part(key, id, 2, bytes.subarray(8))
      expect(yield* store.empty()).toBe(false)
      expect(yield* store.exists(key)).toBe(false)
      return { id, last }
    }).pipe(Effect.provide(layer))
    yield* Effect.gen(function* () {
      const store = yield* ObjectStore
      expect(yield* store.active(key, id)).toBe(true)
      expect(yield* store.active(digest("other"), id)).toBe(false)
      expect(yield* Stream.runCollect(store.multipart)).toEqual([{ key, uploadId: id }])
      const first = yield* store.part(key, id, 1, bytes.subarray(0, 8))
      expect((yield* Effect.flip(store.complete(key, id, [last, first]))).code).toBe("Integrity")
      expect(yield* store.exists(key)).toBe(false)
      yield* store.complete(key, id, [first, last])
      yield* store.verify(expected)
      expect(yield* store.active(key, id)).toBe(false)
      const abandoned = yield* store.begin(key)
      const replacement = yield* store.part(key, abandoned, 1, Buffer.from("replacement"))
      yield* Effect.flip(store.complete(key, abandoned, [replacement]))
      yield* store.abort(key, abandoned)
      expect(yield* Stream.runCount(store.multipart)).toBe(0)
      yield* store.verify(expected)
    }).pipe(Effect.provide(layer))
  }),
)
it.effect(
  "preserves unrelated directories and rejects non-private roots, invalid keys and symbolic links",
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const file = join(root, "unrelated")
      const objects = join(root, "store")
      yield* Effect.promise(() => writeFile(file, bytes, { mode: 0o600 }))
      const init = ObjectStore.use((store) => store.initialize())
      expect((yield* Effect.flip(init.pipe(Effect.provide(filesystemLayer(root))))).code).toBe(
        "Configuration",
      )
      yield* Effect.promise(async () => {
        await mkdir(objects)
        await chmod(objects, 0o755)
      })
      const storage = filesystemLayer(objects)
      expect((yield* Effect.flip(init.pipe(Effect.provide(storage)))).code).toBe("Configuration")
      yield* Effect.promise(() => chmod(objects, 0o700))
      yield* Effect.gen(function* () {
        const store = yield* ObjectStore
        yield* store.initialize()
        expect((yield* Effect.flip(store.part("../file", null, 1, bytes))).code).toBe("InvalidInput")
        expect((yield* Effect.flip(store.part(key, "../../", 1, bytes))).code).toBe("InvalidInput")
        expect((yield* Effect.flip(store.part(key, null, 2, bytes))).code).toBe("InvalidInput")
        expect((yield* Effect.flip(store.abort(key, "../unrelated"))).code).toBe("InvalidInput")
        expect(yield* store.active(key, "foreign/id")).toBe(false)
        yield* Effect.promise(() => symlink(file, join(objects, "originals", key)))
        yield* Effect.flip(store.read(key))
        yield* Effect.flip(store.part(key, null, 1, bytes))
        yield* Effect.promise(async () => {
          await rename(join(objects, "uploads"), join(objects, "saved"))
          await symlink(root, join(objects, "uploads"))
        })
        yield* Effect.flip(store.begin(key))
        expect(yield* Effect.promise(() => readFile(file))).toEqual(bytes)
      }).pipe(Effect.provide(storage))
    }),
)
it.effect(
  "binds a ledger to its store, releases the database and preserves metadata access during outages",
  () =>
    Effect.gen(function* () {
      const root = yield* temporary
      const init = ObjectStore.use((store) => store.initialize())
      const filename = join(root, "ledger.sqlite")
      const layer = databaseLayer(filename).pipe(useDirectory(root))
      yield* init.pipe(Effect.provide(filesystemLayer(join(root, "objects"))))
      const db = yield* Database.pipe(Effect.provide(layer))
      expect(db.isOpen).toBe(false)
      const other = filesystemLayer(join(root, "other"))
      yield* init.pipe(Effect.provide(other))
      const wrong = databaseLayer(filename).pipe(Layer.provide(other))
      expect((yield* Effect.flip(Database.pipe(Effect.provide(wrong)))).code).toBe("RestoreConflict")
      yield* Effect.promise(() => rename(join(root, "objects"), join(root, "offline")))
      yield* Database.use((db) => Effect.sync(() => expect(db.isOpen).toBe(true))).pipe(Effect.provide(layer))
    }),
)

it.effect("refuses a mismatched legacy ledger before applying the schema upgrade", () =>
  Effect.gen(function* () {
    const root = yield* temporary
    const filename = join(root, "legacy.sqlite")
    const db = openDatabase(filename)
    try {
      db.exec("DROP TABLE tombstones; DROP TABLE sessions; DROP TABLE storage; PRAGMA user_version=2")
      const receipt = {
        actor: "did:web:test",
        name: "notes.md",
        mediaType: "text/markdown",
        bytes: bytes.length,
        sha256: digest(bytes),
        ref: "rb_" + "a".repeat(32) + "@1",
        space: "shared",
        createdAt: 1,
        from: [],
      }
      db.prepare("INSERT INTO events(kind,id,seq,event,envelope) VALUES('DriveFile',?,1,?,'{}')").run(
        receipt.ref.split("@")[0] ?? "",
        JSON.stringify({ _tag: "Published", key, receipt }),
      )
    } finally {
      db.close()
    }
    const storage = filesystemLayer(join(root, "objects"))
    const layer = databaseLayer(filename).pipe(Layer.provide(storage))
    yield* ObjectStore.use((store) => store.initialize()).pipe(Effect.provide(storage))
    expect((yield* Effect.flip(Database.pipe(Effect.provide(layer)))).code).toBe("RestoreConflict")
    const legacy = new DatabaseSync(filename, { readOnly: true })
    try {
      expect(legacy.prepare("PRAGMA user_version").get()?.user_version).toBe(2)
    } finally {
      legacy.close()
    }
    yield* ObjectStore.use((store) => store.part(key, null, 1, bytes)).pipe(Effect.provide(storage))
    const upgraded = yield* Database.use((db) =>
      Effect.sync(() => db.prepare("PRAGMA user_version").get()?.user_version),
    ).pipe(Effect.provide(layer))
    expect(upgraded).toBe(4)
  }),
)
