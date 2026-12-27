import { Readable } from "node:stream"
import { expect, it } from "@effect/vitest"
import { Effect, Schema, Stream } from "effect"
import {
  adapterNames,
  examples,
  resolveStore,
  StoreConfig,
  type NetworkStore,
} from "../src/storage/config.ts"
import { ObjectStore } from "../src/storage/contract.ts"
import { s3Layer } from "../src/storage/s3.ts"

const decode = Schema.decodeUnknownSync(StoreConfig, { onExcessProperty: "error" })
function network(input: unknown): NetworkStore {
  const result = decode(input)
  if (result.adapter === "filesystem") throw new Error("Expected network adapter")
  return result
}
it("decodes all advertised examples, defaults only the original SeaweedFS format and redacts credentials", () => {
  expect(Object.keys(examples)).toEqual(adapterNames)
  for (const [name, config] of Object.entries(examples)) expect(decode(config).adapter).toBe(name)
  const { adapter, ...legacy } = examples.seaweedfs
  expect(decode(legacy).adapter).toBe(adapter)
  const resolved = resolveStore("/srv/ratbox", decode({ ...legacy, ca: "./edge.crt" }))
  expect(resolved).toMatchObject({ adapter: "seaweedfs", ca: "/srv/ratbox/edge.crt" })
  expect(resolveStore("/srv/ratbox", decode(examples.filesystem))).toEqual({
    adapter: "filesystem",
    root: "/srv/ratbox/objects",
  })
  expect(JSON.stringify(resolved)).not.toContain("<secret>")
  expect(JSON.stringify(resolved)).not.toContain("<key-id>")
  expect(() => Schema.encodeSync(StoreConfig)(resolved)).toThrow()
})
it("rejects unknown, mixed, insecure, incomplete and malformed adapter settings", () => {
  for (const config of [
    {},
    { root: "./data" },
    { ...examples.seaweedfs, adapter: "unknown" },
    { ...examples.filesystem, root: "" },
    { ...examples.filesystem, bucket: "accidental" },
    { ...examples.seaweedfs, endpoint: "http://storage.example.invalid" },
    { ...examples["s3-compatible"], endpoint: "https://storage.example.invalid/prefix" },
    { ...examples["s3-compatible"], forcePathStyle: "false" },
    { ...examples.s3, endpoint: "https://override.invalid" },
    { ...examples.s3, accessKeyId: "incomplete" },
    { ...examples.s3, secretAccessKey: "incomplete" },
    { ...examples.s3, sessionToken: "incomplete" },
    { ...examples.s3, bucket: "bad/path" },
    { ...examples.r2, jurisdiction: "us" },
    { ...examples.r2, accountId: "arbitrary.example.invalid" },
  ])
    expect(() => decode(config)).toThrow()
})

interface Signed {
  readonly method: string
  readonly protocol: string
  readonly hostname: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly query: Record<string, string>
}
const response = (body = "", statusCode = 200, headers: Record<string, string> = {}) => ({
  response: { statusCode, headers, body: Readable.from([Buffer.from(body)]) },
})
const key = "0".repeat(64)
const bucket = "ratbox-tests"
const auth = { accessKeyId: "test-id", secretAccessKey: "test-secret", sessionToken: "test-session" }
const account = examples.r2.accountId
for (const [label, settings, host, region, prefix] of [
  ["AWS S3", examples.s3, bucket + ".s3.us-west-2.amazonaws.com", "us-west-2", ""],
  ["Cloudflare R2", examples.r2, account + ".r2.cloudflarestorage.com", "auto", "/" + bucket],
  [
    "R2 EU",
    { ...examples.r2, jurisdiction: "eu" },
    account + ".eu.r2.cloudflarestorage.com",
    "auto",
    "/" + bucket,
  ],
  [
    "R2 FedRAMP",
    { ...examples.r2, jurisdiction: "fedramp" },
    account + ".fedramp.r2.cloudflarestorage.com",
    "auto",
    "/" + bucket,
  ],
  [
    "SeaweedFS",
    { ...examples.seaweedfs, endpoint: "https://storage.example.invalid" },
    "storage.example.invalid",
    "us-east-1",
    "/" + bucket,
  ],
  [
    "S3 custom virtual host",
    { ...examples["s3-compatible"], region: "custom-1", forcePathStyle: false },
    bucket + ".storage.example.invalid",
    "custom-1",
    "",
  ],
] as const) {
  it.effect(label + " builds signed, create-only requests and closes its transport", () =>
    Effect.gen(function* () {
      const requests: Signed[] = []
      let closed = 0
      const config = network({ ...settings, bucket, ...auth })
      const layer = s3Layer(config, {
        handle: async (request: Signed) => {
          requests.push(request)
          if (request.method === "GET")
            return response("at", 206, { "content-range": "bytes 1-2/3", "content-length": "2" })
          if (request.method === "POST")
            return response(
              "<CompleteMultipartUploadResult><ETag>done</ETag></CompleteMultipartUploadResult>",
            )
          return response()
        },
        destroy: () => {
          closed++
        },
      })
      yield* Effect.gen(function* () {
        const store = yield* ObjectStore
        yield* store.initialize()
        yield* store.part(key, null, 1, Buffer.from("rat"))
        yield* store.complete(key, "session", ["tag1", "tag2"])
        const body = yield* store.read(key, { start: 1, end: 2, total: 3 })
        const bytes = yield* Effect.promise(() => body.toArray())
        expect(Buffer.concat(bytes).toString()).toBe("at")
      }).pipe(Effect.scoped, Effect.provide(layer))
      expect(closed).toBe(1)
      expect(requests.map((item) => item.method)).toEqual(["HEAD", "PUT", "POST", "GET"])
      for (const item of requests) {
        expect(item.protocol).toBe("https:")
        expect(item.hostname).toBe(host)
        expect(item.headers.authorization).toContain("/" + region + "/s3/aws4_request")
        expect(item.headers["x-amz-security-token"]).toBe("test-session")
        if (item.method !== "HEAD") expect(item.path).toBe(prefix + "/originals/" + key)
      }
      expect(requests[1]?.headers["if-none-match"]).toBe("*")
      expect(requests[2]?.headers["if-none-match"]).toBe("*")
      expect(requests[2]?.query.uploadId).toBe("session")
      expect(requests[3]?.headers.range).toBe("bytes=1-2")
    }),
  )
}
it.effect("names the missing delete permission", () =>
  Effect.gen(function* () {
    const layer = s3Layer(network({ ...examples.s3, ...auth }), {
      handle: async (request: Signed) =>
        request.method === "DELETE"
          ? response("<Error><Code>AccessDenied</Code></Error>", 403)
          : response("<VersioningConfiguration/>"),
    })
    const error = yield* ObjectStore.use((store) => store.remove(key)).pipe(
      Effect.flip,
      Effect.provide(layer),
    )
    expect(error.detail).toContain("s3:DeleteObject")
  }),
)

it.effect("refuses enabled and suspended versioning before deleting any object", () =>
  Effect.gen(function* () {
    for (const status of ["Enabled", "Suspended"]) {
      const calls: string[] = []
      const layer = s3Layer(network({ ...examples.s3, ...auth }), {
        handle: async (request: Signed) => {
          calls.push(request.method)
          if ("versions" in request.query) {
            expect(request.query.prefix).toBe("originals/" + key)
            return response(
              "<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>originals/" +
                key +
                "</Key></Version></ListVersionsResult>",
            )
          }
          expect(request.query).toHaveProperty("versioning")
          return response(
            "<VersioningConfiguration><Status>" + status + "</Status></VersioningConfiguration>",
          )
        },
      })
      const error = yield* ObjectStore.use((store) => store.remove(key)).pipe(
        Effect.flip,
        Effect.provide(layer),
      )
      expect(error.detail).toContain("versioning")
      expect(calls).toEqual(["GET", "GET"])
    }
  }),
)

it.effect(
  "accepts an empty version history after operator removal and skips the unsupported R2 version API",
  () =>
    Effect.gen(function* () {
      for (const settings of [examples.s3, examples.r2]) {
        const calls: string[] = []
        const layer = s3Layer(network({ ...settings, ...auth }), {
          handle: async (request: Signed) => {
            calls.push(request.method)
            if ("versioning" in request.query)
              return response("<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>")
            if ("versions" in request.query)
              return response("<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>")
            if (request.method === "HEAD") return response("", 404)
            if (request.method === "DELETE") return response("", 204)
            return response("<ListMultipartUploadsResult/>")
          },
        })
        yield* ObjectStore.use((store) => store.remove(key)).pipe(Effect.provide(layer))
        expect(calls).toEqual(
          settings.adapter === "s3" ? ["GET", "GET", "GET", "HEAD", "GET"] : ["DELETE", "GET", "HEAD", "GET"],
        )
      }
    }),
)

it.effect("checks for version markers and aborts only multipart sessions belonging to the removed key", () =>
  Effect.gen(function* () {
    for (const marker of [true, false]) {
      const deleted: string[] = []
      const layer = s3Layer(network({ ...examples.s3, ...auth }), {
        handle: async (request: Signed) => {
          if ("versioning" in request.query) return response("<VersioningConfiguration/>")
          if (request.method === "DELETE") {
            expect(request.path).toBe("/originals/" + key)
            deleted.push(request.query.uploadId ?? "object")
            return response("", 204, marker ? { "x-amz-delete-marker": "true" } : {})
          }
          if (request.method === "HEAD") return response("", 404)
          const upload = (id: string, ticket: string) =>
            "<Upload><Key>originals/" + ticket + "</Key><UploadId>" + id + "</UploadId></Upload>"
          return response(
            "<ListMultipartUploadsResult>" +
              upload("other", "a".repeat(64)) +
              (deleted.includes("one") ? "" : upload("one", key)) +
              "</ListMultipartUploadsResult>",
          )
        },
      })
      const result = yield* ObjectStore.use((store) => store.remove(key)).pipe(
        Effect.result,
        Effect.provide(layer),
      )
      expect(result._tag).toBe(marker ? "Failure" : "Success")
      expect(deleted).toEqual(marker ? ["object"] : ["object", "one"])
    }
  }),
)

it.effect("does not provision missing cloud or generic buckets", () =>
  Effect.gen(function* () {
    for (const config of [examples.s3, examples.r2, examples["s3-compatible"]]) {
      const methods: string[] = []
      const layer = s3Layer(network({ ...config, ...auth }), {
        handle: async (request: Signed) => {
          methods.push(request.method)
          return response("", 404)
        },
      })
      const failed = yield* ObjectStore.use((store) => store.initialize()).pipe(
        Effect.flip,
        Effect.provide(layer),
      )
      expect(failed.code).toBe("StoreUnavailable")
      expect(methods).toEqual(["HEAD"])
    }
  }),
)
it.effect("rejects a misleading range response and refuses an inventory that stops advancing", () =>
  Effect.gen(function* () {
    const layer = s3Layer(network({ ...examples.s3, ...auth }), {
      handle: async (request: Signed) => {
        if (request.headers.range) return response("rat")
        return response(
          "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>stuck</NextContinuationToken></ListBucketResult>",
        )
      },
    })
    yield* Effect.gen(function* () {
      const store = yield* ObjectStore
      expect((yield* Effect.flip(store.read(key, { start: 1, end: 2, total: 3 }))).code).toBe(
        "StoreUnavailable",
      )
      expect((yield* Effect.flip(Stream.runCount(store.keys))).code).toBe("StoreUnavailable")
    }).pipe(Effect.provide(layer))
  }),
)
