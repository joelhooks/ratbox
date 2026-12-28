import { existsSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "@effect/vitest"
import { AgentApi, type Intent } from "@ratbox/domain"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { newIdentity, publicGrant, type ServerConfig } from "../src/config.ts"
import { openDatabase, rebuild } from "../src/database.ts"
import { audit, restore, snapshot } from "../src/maintenance.ts"
import { ProjectionQueue } from "../src/platform.ts"
import { purge } from "../src/purge.ts"
import { sqliteApplication } from "../src/runtime.ts"
import { digest, ObjectStore } from "../src/storage/contract.ts"
import { filesystemLayer } from "../src/storage/filesystem.ts"
import { Transfers } from "../src/transfers.ts"

const fixture = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "ratbox-purge-"))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )
  const endpoint = "http://127.0.0.1:18123"
  const identity = newIdentity("author")
  const grants = join(dir, "grants.json")
  writeFileSync(grants, JSON.stringify([publicGrant({ identity, endpoint }, "write")]))
  const drive = (name: string) => {
    const root = join(dir, name)
    const database = root + ".sqlite"
    const config: ServerConfig = {
      endpoint,
      grants,
      database,
      port: 18123,
      store: { adapter: "filesystem", root },
    }
    const storage = filesystemLayer(root)
    const app = sqliteApplication(config).pipe(Layer.provideMerge(storage))
    const init = ObjectStore.use((s) => s.initialize()).pipe(Effect.provide(storage))
    const erase = (ref: string) => purge(config, ref, "mistake").pipe(Effect.provide(storage))
    const report = (verify = false) => audit(config, verify).pipe(Effect.provide(storage))
    return { config, database, root, storage, app, init, erase, report }
  }
  const original = drive("original")
  yield* original.init
  const save = Effect.fn("Test.save")(function* (
    requestId: string,
    bytes: Buffer,
    fields: Partial<Intent> = {},
  ) {
    const transfers = yield* Transfers
    const intent: Intent = {
      requestId,
      bytes: bytes.length,
      sha256: digest(bytes),
      name: requestId + ".txt",
      mediaType: "text/plain",
      space: "shared",
      from: [],
      replace: null,
      ...fields,
    }
    const { ticket } = yield* transfers.reserve(identity.did, intent)
    yield* transfers.part(identity.did, ticket, 1, bytes)
    const { ref } = yield* transfers.finish(identity.did, ticket)
    return { ref, ticket, intent }
  })
  return { dir, actor: identity.did, save, drive, ...original }
})

function sql(path: string, run: (db: DatabaseSync) => void) {
  const db = openDatabase(path)
  try {
    run(db)
  } finally {
    db.close()
  }
}
const raw = (path: string) =>
  Buffer.concat(
    ["", "-wal", "-shm"].flatMap((suffix) =>
      existsSync(path + suffix) ? [readFileSync(path + suffix)] : [],
    ),
  )
const name = "rosefinchmarker"
const text = "grebeoriginalmarker"
const body = Buffer.from((text + " ").repeat(15000))
const fields = { name: name + ".txt", mediaType: "text/examplemarker" }

it.effect("purge removes ledger and FTS bytes, blocks retry and survives reindex, snapshot and restore", () =>
  Effect.gen(function* () {
    const { dir, database, root, config, storage, app, save, actor, erase, report, drive } = yield* fixture
    const { base, target, next, derived } = yield* Effect.gen(function* () {
      const base = yield* save("base", Buffer.from("first"))
      const target = yield* save("target", body, { ...fields, from: [base.ref], replace: base.ref })
      const next = yield* save("next", Buffer.from("third"), { replace: target.ref })
      const derived = yield* save("derived", Buffer.from("derivative"), { from: [target.ref] })
      const worker = yield* ProjectionQueue
      while (yield* worker.processOne()) yield* Effect.yieldNow
      const api = yield* AgentApi.clientInProcess
      expect((yield* api.Find({ query: text })).hits[0]?.ref).toBe(target.ref)
      expect((yield* Effect.flip(erase(target.ref))).code).toBe("LedgerBusy")
      return { base, target, next, derived }
    }).pipe(Effect.provide(app))
    const { ref, ticket, intent } = target
    const original = join(root, "originals", ticket)
    const staging = join(root, "uploads", ".partial-legacy")
    linkSync(original, staging)
    const store = yield* ObjectStore.pipe(Effect.provide(storage))
    for (let i = 0; i < 2; i++) yield* store.part(ticket, yield* store.begin(ticket), 1, body)
    const keep = yield* store.begin(next.ticket)
    const reader = new DatabaseSync(database, { readOnly: true })
    const markers = [name, text, intent.sha256, intent.mediaType, "sessionmarker", "partmarker"]
    try {
      reader.exec("BEGIN; SELECT * FROM indexed")
      sql(database, (db) => {
        db.prepare("INSERT INTO parts VALUES(?,1,'partmarker','tag')").run(ticket)
        db.prepare("INSERT INTO sessions VALUES(?,'id','sessionmarker')").run(ticket)
      })
      for (const marker of markers) expect(raw(database).includes(marker)).toBe(true)
      const blocked = yield* Effect.flip(erase(ref))
      expect(blocked.code).toBe("LedgerBusy")
      expect(blocked.detail).toContain("ledger copy")
      expect(existsSync(original)).toBe(true)
    } finally {
      reader.close()
    }
    expect((yield* Effect.flip(erase(ref + "9"))).code).toBe("NotFound")
    const result = yield* erase(ref)
    expect(result).toMatchObject({ ref, operator: userInfo().username, status: "purged", reason: "mistake" })
    expect(result.warning).toContain("snapshots")
    expect(existsSync(original)).toBe(false)
    expect(existsSync(staging)).toBe(false)
    expect(yield* store.active(next.ticket, keep)).toBe(true)
    expect(yield* report(true)).toMatchObject({
      purged: 1,
      unfinishedPurges: 0,
      missing: 0,
      unknown: 0,
      verified: 3,
      multipart: 1,
    })
    const check = Effect.gen(function* () {
      const api = yield* AgentApi.clientInProcess
      const transfers = yield* Transfers
      const worker = yield* ProjectionQueue
      while (yield* worker.processOne()) yield* Effect.yieldNow
      expect((yield* Effect.flip(api.Inspect({ ref })))._tag).toBe("Purged")
      for (const query of [text, name, ref]) expect((yield* api.Find({ query })).hits).toEqual([])
      expect((yield* api.Find({ from: ref })).hits.map((hit) => hit.ref)).toEqual([derived.ref])
      expect((yield* api.Find({ from: base.ref })).hits).toEqual([])
      expect((yield* api.Inspect({ ref: next.ref })).name).toBe(next.intent.name)
      for (const saved of [base, next, derived])
        expect((yield* transfers.reserve(actor, saved.intent)).saved?.ref).toBe(saved.ref)
      for (const retry of [intent, { ...intent, name: "changed" }])
        expect((yield* Effect.flip(transfers.reserve(actor, retry))).code).toBe("Purged")
      expect((yield* Effect.flip(transfers.finish(actor, ticket))).code).toBe("NotFound")
      expect((yield* Effect.flip(transfers.part(actor, ticket, 1, body))).code).toBe("NotFound")
    })
    const clean = (path: string) => {
      for (const marker of markers) expect(raw(path).includes(marker), marker).toBe(false)
      if (existsSync(path + "-wal")) expect(readFileSync(path + "-wal")).toHaveLength(0)
    }
    clean(database)
    yield* check.pipe(Effect.provide(app))
    sql(database, rebuild)
    yield* check.pipe(Effect.provide(app))
    clean(database)
    const backup = yield* snapshot(config, join(dir, "backup")).pipe(Effect.provide(storage))
    const restored = drive("restored")
    yield* restored.init
    yield* restore(restored.config, backup.directory, backup.manifest).pipe(Effect.provide(restored.storage))
    yield* check.pipe(Effect.provide(restored.app))
    expect(yield* restored.erase(ref)).toEqual({ ...result, status: "already-purged" })
    clean(restored.database)
    expect(yield* restored.report()).toMatchObject({ purged: 1, unfinishedPurges: 0, missing: 0, unknown: 0 })
  }),
)

it.effect(
  "retirement is atomic; outage and lost delete acknowledgement leave a blocked, resumable head",
  () =>
    Effect.gen(function* () {
      const { root, database, save, app, erase, report, actor, storage, config } = yield* fixture
      const { ref, ticket, intent } = yield* save("unfinished", body, fields).pipe(Effect.provide(app))
      const original = join(root, "originals", ticket)
      sql(database, (db) =>
        db.exec(
          `CREATE TRIGGER interrupt BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'interrupted'); END`,
        ),
      )
      expect((yield* Effect.flip(erase(ref))).code).toBe("PurgeIncomplete")
      expect(yield* report()).toMatchObject({ recorded: 1, pending: 1, unfinishedPurges: 0 })
      sql(database, (db) => db.exec("DROP TRIGGER interrupt"))
      renameSync(root, root + "-offline")
      expect((yield* Effect.flip(erase(ref))).detail).toContain("still present")
      expect((yield* Effect.flip(report())).code).toBe("PurgeIncomplete")
      yield* Effect.gen(function* () {
        const api = yield* AgentApi.clientInProcess
        expect((yield* Effect.flip(api.Inspect({ ref })))._tag).toBe("Purged")
        expect(yield* (yield* ProjectionQueue).processOne()).toBe(false)
        expect((yield* Effect.flip((yield* Transfers).reserve(actor, intent))).code).toBe("Purged")
      }).pipe(Effect.provide(app))
      renameSync(root + "-offline", root)
      expect(existsSync(original)).toBe(true)
      expect(yield* report(true)).toMatchObject({
        purged: 0,
        unfinishedPurges: 1,
        unfinishedRefs: [ref],
        pending: 0,
        unknown: 0,
        missing: 0,
      })
      expect((yield* Effect.flip(snapshot(config, root + "-copy").pipe(Effect.provide(storage)))).code).toBe(
        "PurgeIncomplete",
      )
      sql(database, (db) =>
        db.exec(
          `CREATE TRIGGER interrupt BEFORE UPDATE ON tombstones BEGIN SELECT RAISE(ABORT,'interrupted'); END`,
        ),
      )
      expect((yield* Effect.flip(erase(ref))).code).toBe("PurgeIncomplete")
      expect(existsSync(original)).toBe(false)
      expect(yield* report()).toMatchObject({ unfinishedPurges: 1, missing: 0 })
      sql(database, (db) => db.exec("DROP TRIGGER interrupt"))
      expect((yield* erase(ref)).status).toBe("purged")
      expect((yield* erase(ref)).status).toBe("already-purged")
      expect(raw(database).includes(name)).toBe(false)
      expect(raw(database).includes(intent.sha256)).toBe(false)
      const replacement = yield* save("again", Buffer.from("next"), { replace: ref }).pipe(
        Effect.provide(app),
      )
      expect(replacement.ref).toBe(ref.replace("@1", "@2"))
    }),
)

it.effect(
  "a repeated purge removes bytes restored under a completed ticket without changing the tombstone",
  () =>
    Effect.gen(function* () {
      const { save, app, erase, storage, root, database, report } = yield* fixture
      const { ref, ticket } = yield* save("restored", body).pipe(Effect.provide(app))
      const first = yield* erase(ref)
      const store = yield* ObjectStore.pipe(Effect.provide(storage))
      yield* store.part(ticket, null, 1, body)
      expect(yield* report()).toMatchObject({ purged: 0, unfinishedPurges: 1, unfinishedRefs: [ref] })
      yield* TestClock.adjust("1 minute")
      expect(yield* erase(ref)).toEqual({ ...first, status: "already-purged" })
      expect(yield* store.exists(ticket)).toBe(false)
      expect(yield* report(true)).toMatchObject({
        purged: 1,
        unfinishedPurges: 0,
        unfinishedRefs: [],
        unknown: 0,
        missing: 0,
      })
      sql(database, (db) => {
        expect(db.prepare("SELECT stamp,operator FROM tombstones WHERE ref=?").get(ref)).toEqual({
          stamp: first.stamp,
          operator: first.operator,
        })
      })
      renameSync(root, root + "-offline")
      expect((yield* Effect.flip(erase(ref))).code).toBe("PurgeIncomplete")
    }),
)

it.effect("an interrupted vacuum never reaches the store and is repeated on resume", () =>
  Effect.gen(function* () {
    const { save, app, erase, root, database, report } = yield* fixture
    const { ref, ticket } = yield* save("interrupt", body, fields).pipe(Effect.provide(app))
    const exec = DatabaseSync.prototype.exec
    const fault = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      statement,
    ) {
      if (statement === "VACUUM") throw new Error("Interrupted")
      exec.call(this, statement)
    })
    try {
      expect((yield* Effect.flip(erase(ref))).detail).toContain("ledger copy")
    } finally {
      fault.mockRestore()
    }
    expect(existsSync(join(root, "originals", ticket))).toBe(true)
    expect(yield* report()).toMatchObject({ recorded: 0, unfinishedPurges: 1, unfinishedRefs: [ref] })
    expect((yield* erase(ref)).status).toBe("purged")
    expect(raw(database).includes(name)).toBe(false)
    expect(existsSync(join(root, "originals", ticket))).toBe(false)
  }),
)

it.effect("refuses a shared key without retiring either revision", () =>
  Effect.gen(function* () {
    const { save, app, database, erase, root } = yield* fixture
    const first = yield* save("first", body).pipe(Effect.provide(app))
    const second = yield* save("second", body).pipe(Effect.provide(app))
    expect(first.ticket).not.toBe(second.ticket)
    sql(database, (db) => {
      db.prepare(`UPDATE events SET event=json_set(event,'$.key',?) WHERE kind='DriveFile'
        AND json_extract(event,'$.key')=?`).run(first.ticket, second.ticket)
    })
    expect((yield* Effect.flip(erase(first.ref))).code).toBe("Integrity")
    expect(existsSync(join(root, "originals", first.ticket))).toBe(true)
    sql(database, (db) => expect(db.prepare("SELECT * FROM tombstones").all()).toEqual([]))
  }),
)

for (const version of [1, 2, 3]) {
  it.effect("upgrades v" + version + " on open and removes failed extraction work", () =>
    Effect.gen(function* () {
      const { database, app, save, erase, report } = yield* fixture
      const { ref } = yield* Effect.gen(function* () {
        const revision = yield* save("invalid", Buffer.from([255]), fields)
        yield* (yield* ProjectionQueue).processOne()
        return revision
      }).pipe(Effect.provide(app))
      expect((yield* report()).failed).toBe(1)
      sql(database, (db) => {
        db.exec("DROP TABLE tombstones")
        if (version < 3) db.exec("DROP TABLE storage; DROP TABLE sessions")
        if (version === 1)
          db.exec("ALTER TABLE deliveries DROP COLUMN attempts; ALTER TABLE deliveries DROP COLUMN retry_at")
        db.exec("PRAGMA user_version=" + version)
      })
      yield* erase(ref)
      expect(yield* report(true)).toMatchObject({ failed: 0, purged: 1 })
      expect(raw(database).includes(name)).toBe(false)
      sql(database, rebuild)
      expect((yield* report()).pending).toBe(0)
    }),
  )
}
