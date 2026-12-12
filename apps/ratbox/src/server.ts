import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { existsSync, statSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { pipeline } from "node:stream/promises"
import { AgentApi, Intent, PartBytes, Ref } from "@ratbox/domain"
import { Effect, Queue, Semaphore } from "effect"
import { HttpEffect } from "effect/http"
import { authorizer, type Operation } from "./auth.ts"
import { Grants, loadFile, type ServerConfig } from "./config.ts"
import { openDatabase, revision, workload } from "./database.ts"
import { asFailure, decode, fail, type Failure, invalid, unavailable } from "./errors.ts"
import { makeObjects, type Objects } from "./objects.ts"
import { runtime } from "./runtime.ts"
import { makeTransfers, type Transfers } from "./transfers.ts"

const requestBody = async (req: IncomingMessage, max: number) => {
  const parts: Buffer[] = []
  let size = 0
  const tooLarge = () => fail("TooLarge", "Request exceeds the allowed size.")
  if (Number(req.headers["content-length"]) > max) throw tooLarge()
  for await (const piece of req) {
    size += piece.length
    if (size > max) throw tooLarge()
    parts.push(piece)
  }
  return Buffer.concat(parts)
}
function reply(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}
const run = async <A>(effect: Effect.Effect<A, Failure>) => {
  const result = await Effect.runPromise(Effect.result(effect))
  if (result._tag === "Failure") throw result.failure
  return result.success
}

export function byteRange(value: string, total: number) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value)
  if (!match || (!match[1] && !match[2]) || total === 0) return undefined
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1
  if (!Number.isSafeInteger(start) || start < 0 || start > end) return undefined
  return { start, end, total }
}
async function download(
  db: DatabaseSync,
  objects: Objects,
  req: IncomingMessage,
  res: ServerResponse,
  ref: string,
) {
  const entry = revision(db, ref)
  if (!entry) throw unavailable()
  const { bytes, sha256 } = entry.receipt
  const range = req.headers.range === undefined ? undefined : byteRange(req.headers.range, bytes)
  if (req.headers.range !== undefined && !range) {
    res.writeHead(416, { "content-range": "bytes */" + bytes })
    res.end()
    return
  }
  const abort = new AbortController()
  res.once("close", () => abort.abort())
  const stream = await objects.read(entry.key, range, abort.signal)
  res.writeHead(range ? 206 : 200, {
    "content-type": "application/octet-stream",
    "content-disposition": "attachment",
    "accept-ranges": "bytes",
    "content-length": range ? range.end - range.start + 1 : bytes,
    "x-ratbox-sha256": sha256,
    ...(range ? { "content-range": "bytes " + range.start + "-" + range.end + "/" + bytes } : {}),
  })
  await pipeline(stream, res)
}

function routes(
  config: ServerConfig,
  db: DatabaseSync,
  objects: Objects,
  transfers: Transfers,
  rpc: (request: Request) => Promise<Response>,
  wake: () => void,
) {
  const { authenticate } = authorizer(db, config)
  const memory = Semaphore.makeUnsafe(4)
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "private, no-store")
    res.setHeader("x-content-type-options", "nosniff")
    const path = req.url ?? ""
    const auth = (operation: Operation) => run(authenticate(req.headers.authorization ?? null, operation))
    if (path === "/healthz" && req.method === "GET") return reply(res, { service: "ratbox", ok: true })
    if (path === "/v1/status" && req.method === "GET") {
      const actor = await auth("read")
      const storage = await objects.check().then(
        () => "ready",
        () => "unavailable",
      )
      return reply(res, { actor, storage, ...workload(db), pdf: !!config.pdf, ocr: !!config.ocr })
    }
    if ((path === "/v1/rpc" || path === "/v1/rpc/") && req.method === "POST") {
      await auth("read")
      const input = await requestBody(req, 64 * 1024)
      const result = await rpc(
        new Request(config.endpoint + path, {
          method: "POST",
          headers: { "content-type": "application/ndjson" },
          body: new Uint8Array(input),
        }),
      )
      res.writeHead(result.status, {
        "content-type": result.headers.get("content-type") ?? "application/ndjson",
      })
      res.end(Buffer.from(await result.arrayBuffer()))
      return
    }
    if (path === "/v1/uploads" && req.method === "POST") {
      const actor = await auth("reserve")
      const body = await requestBody(req, 64 * 1024)
      let metadata: unknown
      try {
        metadata = JSON.parse(body.toString("utf8"))
      } catch {
        throw invalid()
      }
      return reply(res, await run(transfers.reserve(actor, decode(Intent, metadata))))
    }
    const match = /^\/v1\/uploads\/([0-9a-f]{64})\/(?:parts\/([1-9][0-9]{0,4})|finish)$/u.exec(path)
    const id = match?.[1]
    if (id && match?.[2] && req.method === "PUT") {
      const actor = await auth("part")
      const part = Number(match[2])
      const upload = Effect.tryPromise({ try: () => requestBody(req, PartBytes), catch: asFailure }).pipe(
        Effect.flatMap((body) => transfers.part(actor, id, part, body)),
        memory.withPermits(1),
      )
      return reply(res, await run(upload))
    }
    if (id && path.endsWith("/finish") && req.method === "POST") {
      const actor = await auth("finish")
      const receipt = await run(transfers.finish(actor, id))
      wake()
      return reply(res, receipt)
    }
    if (req.method === "GET" && path.startsWith("/v1/files/")) {
      await auth("download")
      return download(db, objects, req, res, decode(Ref, path.slice("/v1/files/".length)))
    }
    throw unavailable()
  }
}

export const serve = Effect.fn("Ratbox.serve")(function* (config: ServerConfig) {
  yield* Effect.try({ try: () => loadFile(Grants, config.grants, false), catch: asFailure })
  const objects = yield* Effect.acquireRelease(
    Effect.try({
      try: () => makeObjects(config.store),
      catch: () => fail("Configuration", "Check the server storage configuration and TLS certificate."),
    }),
    (store) => Effect.sync(store.close),
  )
  if (!existsSync(config.database) || statSync(config.database).size === 0) {
    const empty = yield* Effect.tryPromise({ try: objects.empty, catch: asFailure })
    if (!empty)
      return yield* fail(
        "RestoreConflict",
        "A populated store requires its original database. Check its path or restore a snapshot.",
      )
  }
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => openDatabase(config.database),
      catch: () => fail("Configuration", "Check the Ratbox database path, format and permissions."),
    }),
    (db) => Effect.sync(() => db.close()),
  )
  const host = runtime(db, objects, config)
  const grants = authorizer(db, config)
  const application = Effect.gen(function* () {
    const transfers = yield* makeTransfers(db, objects, (actor) => grants.requireGrant(actor, true))
    const api = yield* AgentApi
    const rpc = HttpEffect.toWebHandler(api.fetch)
    const wakeups = yield* Queue.dropping<boolean>(1)
    const wake = () => {
      Queue.offerUnsafe(wakeups, true)
    }
    const worker = Effect.gen(function* () {
      yield* Queue.take(wakeups).pipe(Effect.timeoutOption("15 seconds"))
      while (yield* host.processOne()) yield* Effect.yieldNow
    }).pipe(
      Effect.catchCause(() => Effect.sync(() => console.error('{"code":"IndexUnavailable"}'))),
      Effect.forever,
    )
    yield* Effect.forkScoped(worker)
    wake()
    const handle = routes(config, db, objects, transfers, rpc, wake)
    const server = createServer((req, res) => {
      handle(req, res).catch((cause: unknown) => {
        const error = asFailure(cause)
        if (error.code === "InternalError") console.error('{"code":"InternalError"}')
        if (res.headersSent || res.destroyed) {
          res.destroy()
          return
        }
        reply(res, error, error.status)
      })
    })
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          new Promise<void>((accept, reject) => {
            server.once("error", reject)
            server.listen(config.port, "127.0.0.1", () => {
              server.off("error", reject)
              accept()
            })
          }),
        catch: () => fail("Configuration", "Could not bind the local Ratbox port."),
      }),
      () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
    console.error(JSON.stringify({ service: "ratbox", status: "ready", port: config.port }))
    return yield* Effect.never
  })
  return yield* application.pipe(Effect.provide(host.layer))
})
