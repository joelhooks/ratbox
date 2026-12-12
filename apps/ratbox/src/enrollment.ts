import { randomUUID } from "node:crypto"
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Actor } from "@ratbox/domain"
import { Schema } from "effect"
import { AgentGrant, Grants, loadFile } from "./config.ts"
import { decode, fail, Failure } from "./errors.ts"

const PublicIdentity = Schema.Struct({ ok: Schema.Literal(true), result: AgentGrant })
const locked = () =>
  fail("Configuration", "Check grants file permissions and whether another operator is updating grants.")
function change(file: string, update: (grants: Grants) => Grants) {
  const lock = file + ".lock"
  const next = file + "." + randomUUID() + ".partial"
  try {
    closeSync(openSync(lock, "wx", 0o600))
  } catch {
    throw locked()
  }
  try {
    const previous = loadFile(Grants, file, false)
    const grants = decode(Grants, update(previous))
    if (isDeepStrictEqual(previous, grants)) return false
    writeFileSync(next, JSON.stringify(grants, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true })
    renameSync(next, file)
    const dir = openSync(dirname(file), "r")
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
    return true
  } catch (error) {
    if (Schema.is(Failure)(error)) throw error
    throw locked()
  } finally {
    rmSync(next, { force: true })
    rmSync(lock, { force: true })
  }
}

export function grant(file: string, source: string, actor: string, access: "read" | "write") {
  const identity = loadFile(PublicIdentity, source, false).result
  const document = identity.document
  if (document.id !== decode(Actor, actor))
    throw fail("InvalidInput", "The public identity does not match the intended agent.")
  const changed = change(file, (previous) => {
    const existing = previous.find((row) => row.document.id === actor)
    if (existing && !isDeepStrictEqual(existing.document, document))
      throw fail(
        "RequestConflict",
        "This agent already has a different key. Verify the new key and revoke the old grant first.",
      )
    return existing
      ? previous.map((row) => (row === existing ? { document, access } : row))
      : [...previous, { document, access }]
  })
  return { actor, access, changed }
}

export function revoke(file: string, actor: string) {
  decode(Actor, actor)
  const changed = change(file, (previous) => previous.filter((row) => row.document.id !== actor))
  return { actor, access: "none", changed }
}
