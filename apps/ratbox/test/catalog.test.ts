import { expect, it } from "@effect/vitest"
import { AgentApi, type Intent, PartBytes } from "@ratbox/domain"
import { Clock, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Readable } from "node:stream"
import { Database, openDatabase, rebuild, workload } from "../src/database.ts"
import { fail } from "../src/errors.ts"
import { Access } from "../src/auth.ts"
import { extractorLayer } from "../src/extract.ts"
import { digest, fromAdapter, ObjectStore, type ObjectAdapter } from "../src/storage/contract.ts"
import { applicationLayer, sqliteServices } from "../src/runtime.ts"
import { ProjectionQueue } from "../src/platform.ts"
import { Transfers } from "../src/transfers.ts"

const actor = "did:web:author"
const memory = () => {
  const files = new Map<string, Buffer>()
  const sessions = new Set<string>()
  let sequence = 0
  const state = { offline: false, permission: true }
  const unsupported = async (): Promise<never> => {
    throw new Error("Unexpected storage operation")
  }
  const adapter: ObjectAdapter = {
    initialize: unsupported,
    check: unsupported,
    empty: unsupported,
    abort: unsupported,
    remove: unsupported,
    complete: unsupported,
    keys: async function* () {
      yield* files.keys()
    },
    multipart: async function* () {
      yield* []
    },

    begin: async () => {
      const id = "session-" + ++sequence
      sessions.add(id)
      return id
    },
    active: async (_, id) => sessions.has(id),
    exists: async (key) => files.has(key),
    part: async (key, uploadId, _n, bytes) => {
      if (!uploadId) files.set(key, bytes)
      return digest(bytes)
    },
    read: async (key) => {
      const bytes = files.get(key)
      if (!bytes || state.offline) throw fail("StoreUnavailable", "Store unavailable")
      return Readable.from([bytes])
    },
  }
  return { state, store: fromAdapter("memory", ["fixture"], adapter), files, sessions }
}

const fixture = Effect.fn("Test.fixture")(function* () {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => openDatabase(":memory:")),
    (db) => Effect.sync(() => db.close()),
  )
  const { state, store, files, sessions } = memory()
  const permissions = Layer.succeed(Access, {
    authenticate: () => Effect.die("No network in this fixture"),
    requireWrite: () => (state.permission ? Effect.void : Effect.fail(fail("PermissionDenied", "revoked"))),
  })
  const layer = applicationLayer.pipe(
    Layer.provideMerge(sqliteServices()),
    Layer.provide([Layer.succeed(Database, db), extractorLayer({}), permissions]),
    Layer.provide(Layer.succeed(ObjectStore, store)),
  )
  return { db, layer, state, files, sessions }
})
const metadata = (body: Buffer, requestId: string, options: Partial<Intent> = {}): Intent => ({
  requestId,
  name: "report-" + requestId + ".md",
  bytes: body.length,
  sha256: digest(body),
  mediaType: "text/markdown",
  space: "shared",
  from: [],
  replace: null,
  ...options,
})

it.effect("an outage delays indexing, leaves metadata searchable, and never hides a pinned revision", () =>
  Effect.gen(function* () {
    const { db, layer, state } = yield* fixture()
    yield* Effect.gen(function* () {
      const host = yield* ProjectionQueue
      const api = yield* AgentApi.clientInProcess
      const transfers = yield* Transfers
      const text = Buffer.from("café document with keyboard tenting")
      const { ticket } = yield* transfers.reserve(actor, metadata(text, "abc"))
      yield* transfers.part(actor, ticket, 1, text)
      const saved = yield* transfers.finish(actor, ticket)
      expect((yield* api.Inspect({ ref: saved.ref })).index).toBe("pending")
      state.offline = true
      expect(yield* host.processOne()).toBe(true)
      expect(yield* host.processOne()).toBe(false)
      expect((yield* api.Find({ query: "report" })).hits[0]?.index).toBe("pending")
      expect(workload(db)).toEqual({ revisions: 1, failed: 0, pending: 1 })
      state.offline = false
      yield* TestClock.adjust("16 seconds")
      expect(yield* host.processOne()).toBe(true)
      const hit = yield* api.Find({ query: "cafe document" })
      expect(hit.pending).toBe(0)
      expect(hit.hits[0]?.snippet).toContain("[café document]")
      rebuild(db)
      expect((yield* api.Inspect({ ref: saved.ref })).sha256).toBe(digest(text))
      expect((yield* api.Find({})).pending).toBe(1)
      yield* host.processOne()
      expect(yield* api.Find({ query: "cafe document" })).toEqual(hit)
    }).pipe(Effect.provide(layer))
  }),
)

it.effect("new publications never shift a cursor, and search filters never run user expressions", () =>
  Effect.gen(function* () {
    const { db, layer } = yield* fixture()
    yield* Effect.gen(function* () {
      const host = yield* ProjectionQueue
      const api = yield* AgentApi.clientInProcess
      const transfers = yield* Transfers
      const save = Effect.fn("Test.save")(function* (requestId: string, fields: Partial<Intent> = {}) {
        const body = Buffer.from("An ordinary report about " + requestId)
        const { ticket } = yield* transfers.reserve(actor, metadata(body, requestId, fields))
        yield* transfers.part(actor, ticket, 1, body)
        const revision = yield* transfers.finish(actor, ticket)
        yield* host.processOne()
        return revision.ref
      })
      const first = yield* save("first")
      const second = yield* save("second", { from: [first, first] })
      const third = yield* save("binary", { mediaType: "application/octet-stream", name: "fixture.bin" })
      const page = yield* api.Find({ limit: 2 })
      expect(page.hits.map((item) => item.ref)).toEqual([third, second])
      const now = yield* Clock.currentTimeMillis
      yield* TestClock.adjust("1 second")
      const fourth = yield* save("fourth")
      const after = yield* api.Find({ limit: 2, cursor: page.next ?? "1" })
      expect(after.hits.map((item) => item.ref)).toEqual([first])
      expect(after.next).toBeNull()
      expect(
        (yield* api.Find({ type: "text", before: now + 1, actor })).hits.map((item) => item.ref),
      ).toEqual([second, first])
      expect((yield* api.Find({ since: now + 1 })).hits[0]?.ref).toBe(fourth)
      expect((yield* api.Find({ from: first })).hits.map((item) => item.ref)).toEqual([second])
      expect((yield* api.Find({ query: third })).hits[0]?.index).toBe("metadata")
      expect((yield* api.Find({ query: "binary" })).hits).toHaveLength(0)
      expect((yield* api.Find({ query: 'ordinary" OR "first' })).hits).toHaveLength(0)
      db.exec("DROP TABLE docs")
      const error = yield* Effect.flip(api.Find({ query: "first" }))
      expect(error._tag).toBe("IndexUnavailable")
      expect((yield* api.Inspect({ ref: first })).ref).toBe(first)
      rebuild(db)
      while (yield* host.processOne()) yield* Effect.yieldNow
      expect((yield* api.Find({ query: "first" })).hits[0]?.ref).toBe(first)
    }).pipe(Effect.provide(layer))
  }),
)

it.effect("changing permissions before commit leaves a recoverable object and no revision", () =>
  Effect.gen(function* () {
    const { db, layer, state, files } = yield* fixture()
    yield* Effect.gen(function* () {
      const transfers = yield* Transfers
      const text = Buffer.from("first")
      const intent = metadata(text, "reserve")
      const { ticket } = yield* transfers.reserve(actor, intent)
      expect((yield* Effect.flip(transfers.part("did:web:other", ticket, 1, text))).code).toBe("NotFound")
      yield* transfers.part(actor, ticket, 1, text)
      state.permission = false
      expect((yield* Effect.flip(transfers.finish(actor, ticket))).code).toBe("PermissionDenied")
      expect(files.size).toBe(1)
      expect(workload(db).revisions).toBe(0)
      state.permission = true
      files.set(ticket, Buffer.from("other"))
      expect((yield* Effect.flip(transfers.finish(actor, ticket))).code).toBe("Integrity")
      files.set(ticket, text)
      const saved = yield* transfers.finish(actor, ticket)
      expect((yield* transfers.reserve(actor, intent)).saved).toEqual(saved)
      expect(workload(db).revisions).toBe(1)
      const conflict = yield* Effect.flip(transfers.reserve(actor, { ...intent, from: [saved.ref] }))
      expect(conflict.code).toBe("RequestConflict")
      const other = yield* transfers.reserve("did:web:other", intent)
      expect(other.ticket).not.toEqual(ticket)
    }).pipe(Effect.provide(layer))
  }),
)

it.effect("a lost multipart session does not reuse its saved part list", () =>
  Effect.gen(function* () {
    const { layer, sessions } = yield* fixture()
    yield* Effect.gen(function* () {
      const transfers = yield* Transfers
      const body = Buffer.from("tail")
      const intent = metadata(body, "multi", { bytes: PartBytes + body.length })
      const { ticket } = yield* transfers.reserve(actor, intent)
      yield* transfers.part(actor, ticket, 2, body)
      expect((yield* transfers.reserve(actor, intent)).parts).toEqual([2])
      expect((yield* Effect.flip(transfers.finish(actor, ticket))).code).toBe("Incomplete")
      sessions.clear()
      const resumed = yield* transfers.reserve(actor, intent)
      expect(resumed.parts).toEqual([])
      expect(resumed.ticket).toBe(ticket)
      expect(sessions.size).toBe(1)
    }).pipe(Effect.provide(layer))
  }),
)
