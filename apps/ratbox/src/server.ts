import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { pipeline } from "node:stream/promises"
import { AgentApi, Intent, PartBytes, Ref } from "@ratbox/domain"
import { Cause, Context, Effect, Layer, Queue, Scope, Semaphore } from "effect"
import { HttpEffect } from "effect/http"
import { Access, type Operation } from "./auth.ts"
import type { ServerConfig } from "./config.ts"
import { asFailure, decode, fail, invalid, purged, unavailable } from "./errors.ts"
import { Journal } from "./journal.ts"
import { ProjectionQueue } from "./platform.ts"
import { runtime } from "./runtime.ts"
import { ObjectStore } from "./storage/contract.ts"
import { Transfers } from "./transfers.ts"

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
export function byteRange(value: string, total: number) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value)
  if (!match || (!match[1] && !match[2]) || total === 0) return undefined
  const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1
  if (!Number.isSafeInteger(start) || start < 0 || start > end) return undefined
  return { start, end, total }
}

const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: asFailure })
const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: asFailure })

const makeHandler = Effect.fn("Http.routes")(function* (
  config: Pick<ServerConfig, "endpoint" | "pdf" | "ocr">,
  wakeups: Queue.Queue<boolean>,
) {
  const objects = yield* ObjectStore
  const journal = yield* Journal
  const transfers = yield* Transfers
  const { authenticate } = yield* Access
  const api = yield* AgentApi
  const rpc = HttpEffect.toWebHandler(api.fetch)
  const memory = yield* Semaphore.make(4)

  const download = Effect.fn("Http.download")(function* (
    req: IncomingMessage,
    res: ServerResponse,
    ref: string,
  ) {
    const entry = yield* journal.revision(ref)
    if (!entry) return yield* (yield* journal.purged(ref)) ? purged() : unavailable()
    const { bytes, sha256 } = entry.receipt
    const range = req.headers.range === undefined ? undefined : byteRange(req.headers.range, bytes)
    if (req.headers.range !== undefined && !range) {
      res.writeHead(416, { "content-range": "bytes */" + bytes })
      res.end()
      return
    }
    const abort = new AbortController()
    res.once("close", () => abort.abort())
    const stream = yield* objects.read(entry.key, range, abort.signal)
    res.writeHead(range ? 206 : 200, {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment",
      "accept-ranges": "bytes",
      "content-length": range ? range.end - range.start + 1 : bytes,
      "x-ratbox-sha256": sha256,
      ...(range ? { "content-range": "bytes " + range.start + "-" + range.end + "/" + bytes } : {}),
    })
    yield* io(() => pipeline(stream, res))
  }, Effect.scoped)
  return Effect.fn("Http.request")(function* (req: IncomingMessage, res: ServerResponse) {
    res.setHeader("cache-control", "private, no-store")
    res.setHeader("x-content-type-options", "nosniff")
    const path = req.url ?? ""
    const auth = (operation: Operation) => authenticate(req.headers.authorization ?? null, operation)
    if (path === "/healthz" && req.method === "GET") return reply(res, { service: "ratbox", ok: true })
    if (path === "/v1/status" && req.method === "GET") {
      const actor = yield* auth("read")
      const storage = (yield* Effect.isSuccess(objects.check())) ? "ready" : "unavailable"
      return reply(res, {
        actor,
        adapter: objects.name,
        storage,
        ...(yield* journal.workload()),
        pdf: !!config.pdf,
        ocr: !!config.ocr,
      })
    }
    if ((path === "/v1/rpc" || path === "/v1/rpc/") && req.method === "POST") {
      yield* auth("read")
      const input = yield* io(() => requestBody(req, 64 * 1024))
      const result = yield* io(() =>
        rpc(
          new Request(config.endpoint + path, {
            method: "POST",
            headers: { "content-type": "application/ndjson" },
            body: new Uint8Array(input),
          }),
        ),
      )
      const body = yield* io(() => result.arrayBuffer())
      res.writeHead(result.status, {
        "content-type": result.headers.get("content-type") ?? "application/ndjson",
      })
      res.end(Buffer.from(body))
      return
    }
    if (path === "/v1/uploads" && req.method === "POST") {
      const actor = yield* auth("reserve")
      const body = yield* io(() => requestBody(req, 64 * 1024))
      const intent = yield* Effect.try({
        try: () => decode(Intent, JSON.parse(body.toString("utf8"))),
        catch: invalid,
      })
      return reply(res, yield* transfers.reserve(actor, intent))
    }
    const match = /^\/v1\/uploads\/([0-9a-f]{64})\/(?:parts\/([1-9][0-9]{0,4})|finish)$/u.exec(path)
    const id = match?.[1]
    if (id && match?.[2] && req.method === "PUT") {
      const actor = yield* auth("part")
      const part = Number(match[2])
      const upload = io(() => requestBody(req, PartBytes)).pipe(
        Effect.flatMap((body) => transfers.part(actor, id, part, body)),
        memory.withPermits(1),
      )
      return reply(res, yield* upload)
    }
    if (id && path.endsWith("/finish") && req.method === "POST") {
      const actor = yield* auth("finish")
      const receipt = yield* transfers.finish(actor, id)
      yield* Queue.offer(wakeups, true)
      return reply(res, receipt)
    }
    if (req.method === "GET" && path.startsWith("/v1/files/")) {
      yield* auth("download")
      const ref = yield* attempt(() => decode(Ref, path.slice("/v1/files/".length)))
      return yield* download(req, res, ref)
    }
    return yield* unavailable()
  })
})

const startIndexer = Effect.fn("Ratbox.indexer")(function* () {
  const host = yield* ProjectionQueue
  const wakeups = yield* Queue.dropping<boolean>(1)
  const worker = Effect.gen(function* () {
    yield* Queue.take(wakeups).pipe(Effect.timeoutOption("15 seconds"))
    while (yield* host.processOne()) yield* Effect.yieldNow
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.sync(() => console.error('{"code":"IndexUnavailable"}')),
    ),
    Effect.forever,
  )
  yield* Effect.forkScoped(worker)
  yield* Queue.offer(wakeups, true)
  return wakeups
})

export const httpLayer = (config: Pick<ServerConfig, "host" | "port" | "endpoint" | "pdf" | "ocr">) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const wakeups = yield* startIndexer()
      const handle = yield* makeHandler(config, wakeups)
      const runRequest = Effect.runPromiseWith(Context.omit(Scope.Scope)(yield* Effect.context()))
      const server = createServer((req, res) => {
        const onError = (cause: unknown) => {
          const error = asFailure(cause)
          if (error.code === "InternalError") console.error('{"code":"InternalError"}')
          if (res.headersSent || res.destroyed) {
            res.destroy()
            return
          }
          reply(res, error, error.status)
        }
        runRequest(Effect.result(handle(req, res))).then((result) => {
          if (result._tag === "Failure") onError(result.failure)
        }, onError)
      })
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            new Promise<void>((accept, reject) => {
              server.once("error", reject)
              server.listen(config.port, config.host ?? "127.0.0.1", () => {
                server.off("error", reject)
                accept()
              })
            }),
          catch: () => fail("Configuration", "Could not bind the local Ratbox port."),
        }),
        () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      )
      console.error(JSON.stringify({ service: "ratbox", status: "ready", port: config.port }))
    }),
  )

export const serve = (config: ServerConfig) =>
  Layer.launch(httpLayer(config).pipe(Layer.provide(runtime(config))))
