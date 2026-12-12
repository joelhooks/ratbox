import { Effect, Schema } from "effect"
import { resolve } from "node:path"

export const origin = (allowPrefix = false) =>
  Schema.String.check(
    Schema.makeFilter((input) => {
      if (!URL.canParse(input)) return "Expected an HTTPS origin"
      const url = new URL(input)
      const secure =
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      return (
        (secure && (url.origin === input || (allowPrefix && url.origin + "/ratbox" === input))) ||
        "Use a canonical HTTPS endpoint or loopback HTTP. Only the service may have a /ratbox prefix."
      )
    }),
  )

const bucket = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u))
const region = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u))
const secret = Schema.RedactedFromValue(Schema.NonEmptyString, { disallowEncode: true })
const accessKeyId = secret
const secretAccessKey = secret
const sessionToken = Schema.optionalKey(secret)
const credentials = { accessKeyId, secretAccessKey, sessionToken }
const custom = { endpoint: origin(), ca: Schema.optionalKey(Schema.NonEmptyString), bucket, ...credentials }

const filesystem = Schema.Struct({
  adapter: Schema.Literal("filesystem"),
  root: Schema.NonEmptyString,
})
const seaweed = Schema.Struct({
  adapter: Schema.Literal("seaweedfs").pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("seaweedfs" as const)),
  ),
  ...custom,
})
const compatible = Schema.Struct({
  adapter: Schema.Literal("s3-compatible"),
  ...custom,
  region: Schema.optionalKey(region),
  forcePathStyle: Schema.optionalKey(Schema.Boolean),
})
const amazon = Schema.Struct({
  adapter: Schema.Literal("s3"),
  region,
  bucket,
  accessKeyId: Schema.optionalKey(accessKeyId),
  secretAccessKey: Schema.optionalKey(secretAccessKey),
  sessionToken,
}).check(
  Schema.makeFilter(
    (s) =>
      (s.accessKeyId !== undefined && s.secretAccessKey !== undefined) ||
      (s.accessKeyId === undefined && s.secretAccessKey === undefined && s.sessionToken === undefined) ||
      "Use the AWS credential chain or supply a complete key pair",
  ),
)
const cloudflare = Schema.Struct({
  adapter: Schema.Literal("r2"),
  accountId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  jurisdiction: Schema.optionalKey(Schema.Literals(["eu", "fedramp"])),
  bucket,
  ...credentials,
})

export const StoreConfig = Schema.Union([filesystem, seaweed, compatible, amazon, cloudflare])
export type StoreConfig = typeof StoreConfig.Type
export type NetworkStore = Exclude<StoreConfig, { adapter: "filesystem" }>
export const examples = {
  filesystem: { adapter: "filesystem", root: "./objects" },
  seaweedfs: {
    adapter: "seaweedfs",
    endpoint: "http://127.0.0.1:8333",
    bucket: "ratbox-originals",
    accessKeyId: "<key-id>",
    secretAccessKey: "<secret>",
  },
  s3: { adapter: "s3", region: "us-west-2", bucket: "example-ratbox-originals" },
  r2: {
    adapter: "r2",
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "ratbox-originals",
    accessKeyId: "<key-id>",
    secretAccessKey: "<secret>",
  },
  "s3-compatible": {
    adapter: "s3-compatible",
    endpoint: "https://storage.example.invalid",
    bucket: "ratbox-originals",
    region: "us-east-1",
    forcePathStyle: true,
    accessKeyId: "<key-id>",
    secretAccessKey: "<secret>",
  },
} satisfies { [A in StoreConfig["adapter"]]: Extract<typeof StoreConfig.Encoded, { adapter?: A }> }

export const adapterNames = Object.keys(examples)

export function resolveStore(base: string, config: StoreConfig): StoreConfig {
  if (config.adapter === "filesystem") return { ...config, root: resolve(base, config.root) }
  if ("ca" in config && config.ca) return { ...config, ca: resolve(base, config.ca) }
  return config
}
