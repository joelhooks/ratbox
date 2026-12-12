import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, open, rename, unlink } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  Actor,
  AgentApi,
  FileName,
  Intent,
  Locator,
  MediaType,
  partCount,
  partLength,
  PartBytes,
  pinnedRef,
  Receipt,
  Ref,
  RequestId,
  Size,
  Sources,
} from "@ratbox/domain"
import { Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { type Operation, type Sign, signer } from "./auth.ts"
import type { ClientConfig } from "./config.ts"
import { decode, fail, Failure, networkFailure, readFailure } from "./errors.ts"
import { Ticket } from "./transfers.ts"

const extensions: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  html: "text/html",
  htm: "text/html",
  json: "application/json",
  csv: "text/csv",
  xml: "application/xml",
  ts: "text/typescript",
  js: "text/javascript",
  py: "text/x-python",
  tsx: "text/typescript",
  jsx: "text/javascript",
  yaml: "application/yaml",
  yml: "application/yaml",
  log: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  heic: "image/heic",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp4: "video/mp4",
  mov: "video/quicktime",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  webm: "video/webm",
  zip: "application/zip",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
const fileError = () =>
  fail("FileUnavailable", "Use an accessible regular file and an existing destination directory.")
const localFailure = (cause: unknown) => (Schema.is(Failure)(cause) ? cause : fileError())
const workspaceFailure = () =>
  fail("PermissionDenied", "Use a regular path inside the MCP workspace, without symbolic links.")
const withPath = Effect.fn("Client.resolve")(function* (root: string | undefined, path: string) {
  const absolute = resolve(root ?? process.cwd(), path)
  if (!root) return { absolute, local: absolute }
  const rel = relative(root, absolute)
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !rel) return yield* workspaceFailure()
  const components = rel.split(sep)
  let parent = root
  for (const segment of ["", ...components.slice(0, -1)]) {
    const dir = join(parent, segment)
    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
        catch: workspaceFailure,
      }),
      (handle) => Effect.promise(() => handle.close()),
    )
    parent = process.platform === "linux" ? "/proc/self/fd/" + handle.fd : dir
  }
  return { absolute, local: join(parent, basename(absolute)) }
})
const endpoint = (config: ClientConfig, ref: string) => config.endpoint + "/v1/files/" + ref

export const PutInput = Schema.Struct({
  path: Schema.NonEmptyString,
  name: Schema.optionalKey(FileName),
  mediaType: Schema.optionalKey(MediaType),
  requestId: Schema.optionalKey(RequestId),
  from: Schema.optionalKey(Sources),
  replace: Schema.optionalKey(Ref),
  space: Schema.optionalKey(Schema.Literal("shared")),
})
export type PutInput = typeof PutInput.Type
export const GetInput = Schema.Struct({ ref: Locator, to: Schema.NonEmptyString })
export type GetInput = typeof GetInput.Type
export const Saved = Schema.Struct({ ...Receipt.fields, requestId: RequestId, link: Schema.String })
export const Fetched = Schema.Struct({
  ref: Ref,
  path: Schema.String,
  bytes: Size,
  sha256: Receipt.fields.sha256,
})
export const Status = Schema.Struct({
  actor: Actor,
  storage: Schema.Literals(["ready", "unavailable"]),
  revisions: Schema.Int,
  pending: Schema.Int,
  failed: Schema.Int,
  pdf: Schema.Boolean,
  ocr: Schema.Boolean,
})

const request = Effect.fn("Client.request")(function* (
  sign: Sign,
  op: Operation,
  url: string,
  method: string,
  body?: Uint8Array<ArrayBuffer> | string,
) {
  const headers = yield* sign(op)
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      fetch(url, {
        method,
        headers: {
          ...headers,
          "content-type": typeof body === "string" ? "application/json" : "application/octet-stream",
        },
        redirect: "error",
        signal,
        ...(body !== undefined ? { body } : {}),
      }),
    catch: networkFailure,
  })
  if (!response.ok) {
    const failure = yield* Effect.tryPromise({
      try: async () => decode(Failure, await response.json()),
      catch: networkFailure,
    })
    return yield* failure
  }
  return response
})

const post = Effect.fn("Client.post")(function* <A>(
  sign: Sign,
  operation: Operation,
  url: string,
  schema: Schema.Decoder<A>,
  body?: string,
) {
  const response = yield* request(sign, operation, url, "POST", body)
  return yield* Effect.tryPromise({
    try: async () => decode(schema, await response.json()),
    catch: networkFailure,
  })
})
const withFile = Effect.fn("Client.open")(function* (root: string | undefined, path: string) {
  const { local } = yield* withPath(root, path)
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => open(local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
      catch: localFailure,
    }),
    (file) => Effect.promise(() => file.close()),
  )
})

export const makeClient = Effect.fn("Client.create")(function* (config: ClientConfig, root?: string) {
  const sign = yield* signer(config)
  const rpcUrl = config.endpoint + "/v1/rpc"
  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      client.pipe(
        HttpClient.mapRequestEffect((req) =>
          sign("read").pipe(
            Effect.orDie,
            Effect.map((headers) => HttpClientRequest.setHeaders(req, headers)),
          ),
        ),
        HttpClient.transformResponse((effect) =>
          Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "error" }),
        ),
        HttpClient.filterStatusOk,
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))
  const reader = AgentApi.clientHttp(rpcUrl).pipe(Effect.provide(http))
  const status = Effect.fn("Client.status")(function* () {
    const result = yield* request(sign, "read", config.endpoint + "/v1/status", "GET")
    return yield* Effect.tryPromise({
      try: async () => decode(Status, await result.json()),
      catch: networkFailure,
    })
  })
  const put = Effect.fn("Client.put")(function* (input: PutInput) {
    const requestId = input.requestId ?? randomUUID()
    const result = Effect.gen(function* () {
      const file = yield* withFile(root, input.path)
      const name = input.name ?? basename(input.path)
      const { intent, mtimeMs, ctimeMs } = yield* Effect.tryPromise({
        try: async () => {
          const stat = await file.stat()
          if (!stat.isFile()) throw fileError()
          if (!Schema.is(Size)(stat.size))
            throw fail("TooLarge", "The file exceeds the maximum multipart size.")
          const hash = createHash("sha256")
          if (stat.size > 0)
            for await (const chunk of file.createReadStream({
              start: 0,
              end: stat.size - 1,
              autoClose: false,
            }))
              hash.update(chunk)
          const extension = extname(name).slice(1).toLowerCase()
          const mediaType =
            input.mediaType ??
            (Object.hasOwn(extensions, extension) ? extensions[extension] : "application/octet-stream")
          const intent = decode(Intent, {
            name,
            requestId,
            mediaType,
            space: input.space ?? "shared",
            from: input.from ?? [],
            replace: input.replace ?? null,
            bytes: stat.size,
            sha256: hash.digest("hex"),
          })
          return { intent, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
        },
        catch: localFailure,
      })
      const unchanged = Effect.tryPromise({
        try: async () => {
          const current = await file.stat()
          if (current.size !== intent.bytes || current.mtimeMs !== mtimeMs || current.ctimeMs !== ctimeMs)
            throw fail(
              "SourceChanged",
              "The file changed during upload. Choose a stable source and a new request ID.",
            )
        },
        catch: localFailure,
      })
      yield* unchanged
      const uploads = config.endpoint + "/v1/uploads"
      const ticket = yield* post(sign, "reserve", uploads, Ticket, JSON.stringify(intent))
      const url = uploads + "/" + ticket.ticket
      if (!ticket.complete) {
        const existing = new Set(ticket.parts)
        for (let n = 1; n <= partCount(intent.bytes); n++) {
          if (existing.has(n)) continue
          const bytes = yield* Effect.tryPromise({
            try: async () => {
              const buffer = new Uint8Array(partLength(intent.bytes, n))
              let read = 0
              while (read < buffer.length) {
                const row = await file.read(buffer, read, buffer.length - read, (n - 1) * PartBytes + read)
                if (!row.bytesRead)
                  throw fail("SourceChanged", "The file changed during upload. Retry with a stable source.")
                read += row.bytesRead
              }
              return buffer
            },
            catch: localFailure,
          })
          yield* unchanged
          const part = yield* request(sign, "part", url + "/parts/" + n, "PUT", bytes)
          yield* Effect.tryPromise({ try: () => part.arrayBuffer(), catch: networkFailure })
        }
      }
      const saved = ticket.saved ?? (yield* post(sign, "finish", url + "/finish", Receipt))
      if (
        saved.sha256 !== intent.sha256 ||
        saved.bytes !== intent.bytes ||
        saved.actor !== config.identity.did ||
        saved.name !== intent.name ||
        saved.mediaType !== intent.mediaType ||
        saved.space !== intent.space ||
        saved.from.length !== intent.from.length ||
        saved.from.some((source, i) => intent.from[i] !== source)
      )
        return yield* fail("Integrity", "Receipt did not match this upload.")
      return { ...saved, requestId, link: endpoint(config, saved.ref) }
    })
    return yield* result.pipe(
      Effect.scoped,
      Effect.mapError((error) => new Failure({ ...error, requestId })),
    )
  })
  const get = Effect.fn("Client.get")(function* (input: GetInput, overwrite = false) {
    const ref = pinnedRef(config.endpoint, input.ref)
    if (!ref)
      return yield* fail(
        "InvalidInput",
        "Use a pinned reference or a link from the configured Ratbox service.",
      )
    const client = yield* reader
    const receipt = yield* client.Inspect({ ref }).pipe(Effect.mapError(readFailure))
    const { local: dest, absolute } = yield* withPath(root, input.to)
    const exists = () =>
      fail("DestinationExists", "Choose an unused destination. The existing file was preserved.")
    if (!overwrite)
      yield* Effect.tryPromise({
        try: async () => {
          const current = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error
          })
          if (current) throw exists()
        },
        catch: localFailure,
      })
    const response = yield* request(sign, "download", endpoint(config, ref), "GET")
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await response.body?.cancel().catch(() => {})
      }),
    )
    return yield* Effect.tryPromise({
      try: async () => {
        const scratch = join(dirname(dest), ".ratbox-" + randomUUID() + ".partial")
        const file = await open(scratch, "wx", 0o600)
        try {
          const hash = createHash("sha256")
          let size = 0
          if (!response.body) throw networkFailure()
          try {
            for await (const chunk of response.body) {
              size += chunk.byteLength
              if (size > receipt.bytes) throw fail("Integrity", "Response exceeded the revision size.")
              hash.update(chunk)
              await file.writeFile(chunk)
            }
          } catch (error) {
            throw Schema.is(Failure)(error) ? error : networkFailure()
          }
          if (receipt.ref !== ref || size !== receipt.bytes || hash.digest("hex") !== receipt.sha256)
            throw fail("Integrity", "Downloaded bytes did not match the selected revision.")
          await file.sync()
          await file.close()
          if (overwrite) await rename(scratch, dest)
          else await link(scratch, dest)
          return { ref, path: absolute, bytes: size, sha256: receipt.sha256 }
        } finally {
          await file.close()
          await unlink(scratch).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error
          })
        }
      },
      catch: (error) =>
        error instanceof Error && "code" in error && error.code === "EEXIST" ? exists() : localFailure(error),
    })
  }, Effect.scoped)
  return { put, get, status, http, reader, rpcUrl, sign }
})
export type Client = Effect.Success<ReturnType<typeof makeClient>>
