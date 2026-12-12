import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "@effect/vitest"
import { AgentApi } from "@ratbox/domain"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { AgentClient, clientLayer } from "../src/client.ts"
import { newIdentity, publicGrant } from "../src/config.ts"
import { ProjectionQueue } from "../src/platform.ts"
import { sqliteApplication } from "../src/runtime.ts"
import { ObjectStore, digest } from "../src/storage/contract.ts"
import { filesystemLayer } from "../src/storage/filesystem.ts"
import { Transfers } from "../src/transfers.ts"

it.effect("an injected layer is acquired once for the host, transfers and projection and closed once", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "ratbox-layer-"))),
      (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
    )
    const settings = {
      endpoint: "http://127.0.0.1:18200",
      port: 18200,
      database: join(root, "ledger.sqlite"),
      grants: join(root, "grants.json"),
    }
    const identity = newIdentity("writer")
    const grant = publicGrant({ identity, endpoint: settings.endpoint }, "write")
    yield* Effect.promise(() => writeFile(settings.grants, JSON.stringify([grant]), { mode: 0o600 }))
    const events: string[] = []
    const custom = Layer.effect(
      ObjectStore,
      Effect.gen(function* () {
        const disk = yield* ObjectStore
        yield* disk.initialize()
        events.push("open")
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            events.push("close")
          }),
        )
        return ObjectStore.of({
          ...disk,
          name: "instrumented",
          empty: () => {
            events.push("empty")
            return disk.empty()
          },
          part: (...args) => {
            events.push("part")
            return disk.part(...args)
          },
          verify: (entry) => {
            events.push("verify")
            return disk.verify(entry)
          },
          read: (...args) => {
            events.push("read")
            return disk.read(...args)
          },
        })
      }),
    ).pipe(Layer.provide(filesystemLayer(join(root, "data"))))
    const app = sqliteApplication(settings).pipe(Layer.provideMerge(custom))
    yield* Effect.gen(function* () {
      const transfers = yield* Transfers
      const worker = yield* ProjectionQueue
      const api = yield* AgentApi.clientInProcess
      const bytes = Buffer.from("the portable drive")
      const { ticket } = yield* transfers.reserve(identity.did, {
        requestId: "demo",
        name: "notes.txt",
        mediaType: "text/plain",
        space: "shared",
        bytes: bytes.length,
        sha256: digest(bytes),
        from: [],
        replace: null,
      })
      yield* transfers.part(identity.did, ticket, 1, bytes)
      const receipt = yield* transfers.finish(identity.did, ticket)
      expect(yield* worker.processOne()).toBe(true)
      expect((yield* api.Find({ query: "portable drive" })).hits[0]?.ref).toBe(receipt.ref)
      expect((yield* ObjectStore).name).toEqual("instrumented")
    }).pipe(Effect.provide(app))
    expect(events).toEqual(["open", "empty", "part", "verify", "read", "close"])
  }),
)

it.effect("the agent HTTP layer can be supplied in process, including for a legacy server", () =>
  Effect.gen(function* () {
    const identity = newIdentity("client")
    const endpoint = "https://service.example.invalid/ratbox"
    const requests: string[] = []
    const status = {
      actor: identity.did,
      storage: "ready",
      revisions: 7,
      pending: 0,
      failed: 0,
      pdf: false,
      ocr: false,
    }
    const transport = HttpClient.make((req, url) =>
      Effect.sync(() => {
        expect(req.headers.authorization?.startsWith("Bearer ")).toBe(true)
        requests.push(req.method + " " + url.href)
        return HttpClientResponse.fromWeb(req, Response.json(status))
      }),
    )
    const layer = clientLayer({ identity, endpoint }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, transport)),
    )
    expect(yield* AgentClient.use((agent) => agent.status()).pipe(Effect.provide(layer))).toEqual(status)
    expect(requests).toEqual(["GET " + endpoint + "/v1/status"])
  }),
)
