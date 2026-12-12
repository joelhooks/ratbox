import { expect, it } from "@effect/vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { authorizer, signer } from "../src/auth.ts"
import { ClientConfig, Grants, newIdentity, publicGrant, StoreConfig } from "../src/config.ts"
import { openDatabase } from "../src/database.ts"
import { byteRange } from "../src/server.ts"

const endpoint = "https://files.example.invalid/ratbox"
it("permits only canonical private service paths and secures the object endpoint independently", () => {
  const identity = newIdentity("example")
  for (const path of [
    endpoint,
    "https://files.example.invalid",
    "http://127.0.0.1:16666",
    "http://[::1]:5125",
  ]) {
    expect(Schema.is(ClientConfig)({ endpoint: path, identity })).toBe(true)
  }
  for (const path of [
    endpoint + "/",
    endpoint + "?arg",
    endpoint + "#other",
    "http://example.invalid",
    "https://user@files.example.invalid",
    "https://files.example.invalid/path",
  ]) {
    expect(Schema.is(ClientConfig)({ endpoint: path, identity })).toBe(false)
  }
  expect(
    Schema.is(StoreConfig)({ endpoint, accessKeyId: "example", secretAccessKey: "unused", bucket: "test" }),
  ).toBe(false)
})
it("exports only public signing material and fails closed on conflicting grants", () => {
  const identity = newIdentity("test")
  const grant = publicGrant({ identity, endpoint })
  expect(grant.access).toBe("read")
  expect(grant.document.verificationMethod[0]?.publicKeyJwk).not.toHaveProperty("d")
  expect(grant.document.keyAgreement).toEqual([])
  expect(Schema.is(Grants)([grant, { ...grant, access: "write" }])).toBe(false)
})
it("rechecks the active grant and binds fresh signatures to service and operation across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ratbox-auth-"))
  const identity = newIdentity("test")
  const client = { identity, endpoint }
  const database = join(dir, "ledger.sqlite")
  const grants = join(dir, "grants.json")
  const config = {
    endpoint,
    grants,
    database,
    port: 18000,
    store: Schema.decodeUnknownSync(StoreConfig)({
      adapter: "seaweedfs",
      endpoint: "http://localhost:8888",
      accessKeyId: "test",
      secretAccessKey: "unused",
      bucket: "test",
    }),
  }
  let db = openDatabase(database)
  try {
    const sign = await Effect.runPromise(signer(client))
    const other = await Effect.runPromise(signer({ ...client, endpoint: "https://files.example.invalid" }))
    const save = (access: "read" | "write") =>
      writeFileSync(grants, JSON.stringify([publicGrant(client, access)]))
    save("write")
    const { authorization } = await Effect.runPromise(sign("read"))
    const wrong = (await Effect.runPromise(other("read"))).authorization
    const check = (token: string, op: "read" | "finish" = "read") =>
      authorizer(db, config).authenticate(token, op)
    const denied = (token: string, op: "read" | "finish" = "read") =>
      Effect.runPromise(Effect.flip(check(token, op))).then((e) => e.code)
    expect(await denied(wrong)).toBe("Unauthorized")
    expect(await denied(authorization, "finish")).toBe("Unauthorized")
    expect(await Effect.runPromise(check(authorization))).toBe(identity.did)
    db.close()
    db = openDatabase(database)
    expect(await denied(authorization)).toBe("Unauthorized")
    save("read")
    expect(await denied((await Effect.runPromise(sign("finish"))).authorization, "finish")).toBe(
      "PermissionDenied",
    )
    expect(await Effect.runPromise(check((await Effect.runPromise(sign("read"))).authorization))).toBe(
      identity.did,
    )
    writeFileSync(grants, "[]")
    expect(await denied((await Effect.runPromise(sign("read"))).authorization)).toBe("Unauthorized")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
it("bounds inclusive, open-ended and suffix ranges against the committed byte count", () => {
  expect(byteRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5, total: 10 })
  expect(byteRange("bytes=-3", 10)).toEqual({ start: 7, end: 9, total: 10 })
  expect(byteRange("bytes=0-999", 10)).toEqual({ start: 0, end: 9, total: 10 })
  expect(byteRange("bytes=2-", 10)).toEqual({ start: 2, end: 9, total: 10 })
  for (const range of ["bytes=10-", "bytes=2-1", "bytes=-0", "bytes=1-2,4-6", "bytes=-", "none"])
    expect(byteRange(range, 10)).toBeUndefined()
  expect(byteRange("bytes=0-", 0)).toBeUndefined()
})
