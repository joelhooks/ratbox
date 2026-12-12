import { generateKeyPairSync, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Identity } from "@rat-king/mailbox-client"
import { Document } from "@rat-king/mailbox-client/auth"
import { Schema } from "effect"
import { decode, fail } from "./errors.ts"

const host = (allowPrefix = false) =>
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
export const ClientConfig = Schema.Struct({ endpoint: host(true), identity: Identity })
export type ClientConfig = typeof ClientConfig.Type
export const AgentGrant = Schema.Struct({ document: Document, access: Schema.Literals(["read", "write"]) })
export const Grants = Schema.Array(AgentGrant).check(
  Schema.isMaxLength(1024),
  Schema.makeFilter(
    (grants) =>
      new Set(grants.map((grant) => grant.document.id)).size === grants.length || "Duplicate agent grant",
  ),
)
export type Grants = typeof Grants.Type
export const StoreConfig = Schema.Struct({
  endpoint: host(),
  ca: Schema.optionalKey(Schema.NonEmptyString),
  bucket: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u)),
  accessKeyId: Schema.NonEmptyString,
  secretAccessKey: Schema.NonEmptyString,
})
export type StoreConfig = typeof StoreConfig.Type
export const ServerConfig = Schema.Struct({
  endpoint: host(true),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })),
  store: StoreConfig,
  database: Schema.NonEmptyString,
  grants: Schema.NonEmptyString,
  pdf: Schema.optionalKey(Schema.NonEmptyString),
  ocr: Schema.optionalKey(Schema.NonEmptyString),
})
export type ServerConfig = typeof ServerConfig.Type
export const loadFile = <A>(schema: Schema.Decoder<A>, path: string, privateFile = true): A => {
  try {
    const meta = statSync(path)
    if (!meta.isFile() || meta.size > 2 ** 20 || (privateFile && (meta.mode & 0o077) !== 0)) throw new Error()
    return decode(schema, JSON.parse(readFileSync(path, "utf8")))
  } catch {
    throw fail(
      "Configuration",
      "Check the configuration file, its format and its permissions. Private files require mode 0600.",
    )
  }
}
export const loadServer = (file: string) => {
  const config = loadFile(ServerConfig, file)
  const relative = (path: string) => resolve(dirname(file), path)
  return {
    ...config,
    database: relative(config.database),
    grants: relative(config.grants),
    ...(config.pdf ? { pdf: relative(config.pdf) } : {}),
    ...(config.ocr ? { ocr: relative(config.ocr) } : {}),
    store: { ...config.store, ...(config.store.ca ? { ca: relative(config.store.ca) } : {}) },
  }
}

function signingPair() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return privateKey.export({ format: "jwk" })
}
export function newIdentity(name: string) {
  if (!/^[a-z][a-z0-9-]{0,40}$/u.test(name))
    throw fail("InvalidInput", "Choose a short, lowercase agent name.")
  return decode(Identity, {
    did: "did:web:" + name + "-" + randomBytes(8).toString("hex") + ".agents.ratbox.invalid",
    signing: signingPair(),
    agreement: signingPair(),
  })
}
export function publicGrant(config: ClientConfig, access: "read" | "write" = "read") {
  const { did, signing } = config.identity
  const { x, y, kty, crv } = signing
  return decode(AgentGrant, {
    access,
    document: {
      id: did,
      authentication: [did + "#atproto"],
      keyAgreement: [],
      verificationMethod: [{ controller: did, id: did + "#atproto", publicKeyJwk: { x, y, crv, kty } }],
    },
  })
}
export function createClient(file: string, endpoint: string, name: string, identityFile?: string) {
  const identity = identityFile ? loadFile(Identity, identityFile) : newIdentity(name)
  const config = decode(ClientConfig, { endpoint, identity })
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(file, JSON.stringify(config) + "\n", { flag: "wx", mode: 0o600 })
  } catch {
    throw fail("Configuration", "Cannot initialize the client. Select a writable, unused configuration path.")
  }
  return publicGrant(config)
}
