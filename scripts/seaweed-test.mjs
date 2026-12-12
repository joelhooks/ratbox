import { connect } from "./mcp-client.mjs"
import { fixturePdf } from "./pdf-fixture.mjs"
import { storageProxy, transferProxy } from "./transfer-proxy.mjs"
import assert from "node:assert/strict"
import { spawn, execFile, execFileSync } from "node:child_process"
import { randomBytes, randomInt } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, writeFile, readFile, readdir, symlink, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

const execute = promisify(execFile)
const repo = fileURLToPath(new URL("..", import.meta.url))
const bin = join(repo, "apps/ratbox/dist/ratbox.mjs")
const weed = process.env.RATBOX_WEED ?? join(repo, ".state/weed")
if (!process.env.RATBOX_WEED) execFileSync("bash", [join(repo, "scripts/weed.sh")], { cwd: repo })
const dir = await mkdtemp(join(tmpdir(), "ratbox-test-"))
const port = randomInt(21000, 39500)
const endpoint = "http://127.0.0.1:" + port
const bucket = "ratbox-test-" + randomBytes(6).toString("hex")
const config = join(dir, "server.json")
const publicFile = join(dir, "grants.json")
const accounts = ["capture", "studio", "outside"]
const by = (name) => join(dir, name + ".json")
const command = async (file, ...args) => {
  const { stdout } = await execute(bin, ["--config", file, ...args], {
    cwd: dir,
    timeout: 60000,
    env: { ...process.env, NO_COLOR: "1" },
  })
  const output = JSON.parse(stdout)
  assert.equal(output.ok, true)
  assert.ok(Array.isArray(output.next_actions))
  return output.result
}
const client = (name, ...args) => command(by(name), ...args)
async function fails(task, code) {
  try {
    await task
  } catch (error) {
    assert.equal(error.code, 1)
    assert.equal(error.stdout, "")
    const output = JSON.parse(error.stderr)
    assert.equal(output.ok, false)
    assert.equal(output.error.code, code, error.stderr)
    return output.error
  }
  assert.fail("Expected " + code)
}
const messages = []
function launch(binary, args) {
  const proc = spawn(binary, args, {
    cwd: dir,
    env: { ...process.env, GOMAXPROCS: "2" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  for (const stream of [proc.stdout, proc.stderr])
    stream.on("data", (data) => {
      messages.push(data.toString().replaceAll(secret, "[redacted]").replaceAll(access, "[redacted]"))
      if (messages.length > 100) messages.shift()
    })
  return proc
}
const ready = async (proc, url, status) => {
  const start = Date.now()
  while (Date.now() - start < 30000 && proc.exitCode === null) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(800) })
      await res.body?.cancel()
      if (status.includes(res.status)) return
    } catch {}
    await delay(100)
  }
  throw new Error("Service failed readiness check")
}
const stop = async (proc, signal = "SIGTERM") => {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const exited = once(proc, "exit")
  proc.kill(signal)
  const killer = setTimeout(() => proc.kill("SIGKILL"), 5000)
  try {
    await exited
  } finally {
    clearTimeout(killer)
  }
}
const access = randomBytes(12).toString("hex")
const secret = randomBytes(24).toString("hex")
let storage, server, proxy, edge
const start = async (file = config) => {
  server = launch(bin, ["serve", "--config", file])
  await ready(server, endpoint + "/healthz", [200])
}
const save = async (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 })
const grants = []
try {
  await mkdir(join(dir, "data"))
  edge = await storageProxy(port + 6, port + 1, dir)
  const store = { endpoint: edge.endpoint, ca: edge.ca, bucket, accessKeyId: access, secretAccessKey: secret }
  await save(join(dir, "s3.json"), {
    identities: [
      {
        name: "local",
        credentials: [{ accessKey: access, secretKey: secret }],
        actions: ["Admin", "Read", "Write", "List"],
      },
    ],
  })
  const serverConfig = {
    endpoint,
    port: port + 5,
    grants: publicFile,
    database: "ratbox.sqlite",
    store,
    ...(existsSync("/usr/bin/pdftotext") ? { pdf: "/usr/bin/pdftotext" } : {}),
  }
  await save(config, serverConfig)
  storage = launch(weed, [
    "server",
    "-dir=" + join(dir, "data"),
    "-s3",
    "-s3.config=" + join(dir, "s3.json"),
    "-s3.iam=false",
    "-master.telemetry=false",
    "-ip=127.0.0.1",
    "-ip.bind=127.0.0.1",
    "-volume.max=12",
    "-master.volumeSizeLimitMB=128",
    "-volume.pprof=false",
    "-metricsPort=0",
    "-debug=false",
    "-s3.port=" + (port + 1),
    "-filer.port=" + (port + 2),
    "-volume.port=" + (port + 3),
    "-master.port=" + (port + 4),
  ])
  await ready(storage, "http://127.0.0.1:" + (port + 1), [403, 401])
  console.log("SeaweedFS running, unauthenticated request denied")
  const untrusted = join(dir, "untrusted.json")
  await save(untrusted, { ...serverConfig, store: { ...store, ca: undefined } })
  await fails(command(untrusted, "init-store"), "StoreUnavailable")
  await command(config, "init-store")
  console.log("Private TLS storage edge verified, including rejection without the trusted certificate")
  for (const actor of accounts) {
    const grant = await client(actor, "init", "--name", actor, "--endpoint", endpoint)
    if (actor !== "outside") grants.push({ ...grant, access: "write" })
  }
  await save(publicFile, [])
  for (const [i, identity] of grants.entries()) {
    const path = join(dir, "public-" + i + ".json")
    await save(path, { ok: true, result: await client(accounts[i], "whoami") })
    const actor = identity.document.id
    const grant = ["grant", "--public", path, "--actor", actor]
    assert.equal((await command(config, ...grant)).access, "read")
    assert.equal((await command(config, ...grant, "--access", "write")).changed, true)
    assert.equal((await command(config, ...grant, "--access", "write")).changed, false)
    await fails(command(config, ...grant.slice(0, -1), "did:web:wrong"), "InvalidInput")
  }
  proxy = await transferProxy(port, serverConfig.port, () => stop(server, "SIGKILL"))
  await start()
  assert.equal((await client("studio", "status")).storage, "ready")
  const original = Buffer.from("An ergonomic split keyboard with twelve degrees of tenting angle.\n")
  await writeFile(join(dir, "research.md"), original)
  const put = ["put", "research.md", "--request-id", "first"]
  const first = await client("capture", ...put)
  console.log("Saved", first.ref)
  const inspect = await client("studio", "inspect", "--ref", first.ref)
  assert.equal(inspect.sha256, first.sha256)
  assert.deepEqual(await client("studio", "inspect", "--ref", first.link), inspect)
  await fails(
    client("studio", "get", "--ref", "https://wrong.invalid/v1/files/" + first.ref, "--to", "wrong.md"),
    "InvalidInput",
  )
  const found = await client("studio", "find", "--query", "tenting angle")
  assert.equal(found.hits[0]?.ref, first.ref)
  await client("studio", "get", "--ref", first.ref, "--to", "copy.md")
  assert.deepEqual(await readFile(join(dir, "copy.md")), original)
  console.log("Verified signed CLI put → inspect → find → get")
  await fails(
    client("capture", "put", "research.md", "--request-id", "first", "--name", "changed.md"),
    "RequestConflict",
  )
  await fails(client("capture", "find", "--limit", "101"), "InvalidInput")
  await fails(client("capture", "get", "--ref", first.ref, "--to", "copy.md"), "DestinationExists")
  await fails(client("capture", "inspect", "--ref", "rb_" + "e".repeat(32) + "@1"), "NotFound")
  proxy.corrupt()
  await fails(client("studio", "get", "--ref", first.ref, "--to", "corrupt.md"), "Integrity")
  assert.equal(existsSync(join(dir, "corrupt.md")), false)
  assert.equal(
    (await readdir(dir)).some((name) => name.endsWith(".partial")),
    false,
  )
  const ranged = proxy.range("bytes=3-14")
  await fails(client("studio", "get", "--ref", first.ref, "--to", "short.md"), "Integrity")
  const slice = await ranged
  assert.equal(slice.status, 206)
  assert.equal(slice.header, "bytes 3-14/" + original.length)
  assert.deepEqual(slice.bytes, original.subarray(3, 15))
  console.log(
    "Verified structured failures, protected destinations, integrity checks and private byte ranges",
  )
  assert.deepEqual(first, await client("capture", ...put))
  await stop(server, "SIGKILL")
  await start()
  assert.deepEqual(first, await client("capture", ...put))
  console.log("Verified command receipt after SIGKILL")
  const workspace = join(dir, "workspace")
  await mkdir(workspace)
  const mcp = await connect(bin, by("studio"), workspace)
  try {
    assert.equal((await mcp.call("Find_ask", { input: { query: "tenting angle" } })).hits[0].ref, first.ref)
    assert.equal((await mcp.call("Inspect_ask", { input: { ref: first.ref } })).sha256, first.sha256)
    await mcp.call("Get", { ref: first.link, to: "input.md" })
    assert.deepEqual(await readFile(join(workspace, "input.md")), original)
    await mcp.call("Get", { ref: first.ref, to: "input.md" }, true)
    await mcp.call("Get", { ref: first.ref, to: "../not-allowed.md" }, true)
    assert.equal(existsSync(join(dir, "not-allowed.md")), false)
    await mcp.call("Put", { path: "../research.md" }, true)
    await symlink(dir, join(workspace, "elsewhere"))
    await symlink(join(dir, "research.md"), join(workspace, "link.md"))
    await mcp.call("Put", { path: "link.md" }, true)
    await mcp.call("Get", { ref: first.ref, to: "elsewhere/not-allowed.md" }, true)
    assert.equal(existsSync(join(dir, "not-allowed.md")), false)
    await writeFile(join(workspace, "summary.txt"), "12 degrees")
    const result = await mcp.call("Put", { path: "summary.txt", requestId: "derived-1", from: [first.ref] })
    assert.deepEqual(result.from, [first.ref])
    const lineage = await client("capture", "find", "--from", first.ref)
    assert.equal(lineage.hits[0].ref, result.ref)
    console.log("All four MCP stdio tools verified, including workspace confinement and derived-file lineage")
    await writeFile(join(dir, "revised.md"), "A revised text with different bytes.")
    const writers = await Promise.allSettled(
      ["left", "right"].map((id) =>
        client("capture", "put", "revised.md", "--request-id", id, "--replace", first.ref),
      ),
    )
    assert.equal(writers.filter((item) => item.status === "fulfilled").length, 1)
    assert.equal(
      JSON.parse(writers.find((item) => item.status === "rejected").reason.stderr).error.code,
      "StaleRevision",
    )
    const updated = writers.find((item) => item.status === "fulfilled").value
    assert.notEqual(updated.sha256, first.sha256)
    assert.equal(updated.ref, first.ref.replace(/@1$/, "@2"))
    assert.deepEqual(first, await client("capture", ...put))
    await mcp.call("Get", { ref: first.ref, to: "original.md" })
    assert.deepEqual(await readFile(join(workspace, "original.md")), original)
    const studio = grants[1].document.id
    const authorization = ["grant", "--public", join(dir, "public-1.json"), "--actor", studio]
    await command(config, ...authorization)
    await fails(
      client("studio", "put", "workspace/summary.txt", "--request-id", "derived-1", "--from", first.ref),
      "PermissionDenied",
    )
    assert.equal((await client("studio", "inspect", "--ref", first.ref)).sha256, first.sha256)
    assert.equal((await command(config, "revoke", "--actor", studio)).changed, true)
    await fails(client("studio", "get", "--ref", first.ref, "--to", "revoked.md"), "Unauthorized")
    await fails(client("outside", "inspect", "--ref", first.ref), "Unauthorized")
    await fails(client("outside", "find", "--limit", "1"), "Unauthorized")
    await mcp.call("Inspect_ask", { input: { ref: first.ref } }, true)
    await mcp.call("Put", { path: "summary.txt", requestId: "revoked" }, true)
    await command(config, ...authorization, "--access", "write")
    assert.equal((await mcp.call("Inspect_ask", { input: { ref: first.ref } })).ref, first.ref)
    console.log("Verified pinned reads after replacement and grant revocation")
  } finally {
    await mcp.close()
  }
  for (const [name, body] of [
    ["empty", Buffer.alloc(0)],
    ["binary", randomBytes(17300)],
    ["multipart", randomBytes(17 * 1024 * 1024 + 41)],
  ]) {
    await writeFile(join(dir, name), body)
    if (name !== "empty") {
      proxy.interrupt()
      const error = await fails(
        client("capture", "put", name, "--request-id", "test-" + name),
        "TransferFailed",
      )
      assert.equal(error.requestId, "test-" + name)
      assert.equal(error.retryable, true)
      await start()
    }
    const receipt = await client("capture", "put", name, "--request-id", "test-" + name)
    if (name === "multipart") assert.deepEqual(proxy.parts, [1, 2, 3])
    if (name === "binary") assert.deepEqual(proxy.parts, [1])
    assert.equal(receipt.bytes, body.length)
    await client("studio", "get", "--ref", receipt.ref, "--to", "received-" + name)
    assert.deepEqual(await readFile(join(dir, "received-" + name)), body)
    console.log("Verified", name, receipt.bytes, "bytes")
  }
  const file = join(dir, "pdf.pdf")
  await writeFile(file, fixturePdf("A reversible planetary gearbox."))
  const pdf = await client("capture", "put", "pdf.pdf", "--request-id", "pdf")
  const state = await client("studio", "status")
  if (state.pdf && existsSync("/usr/bin/bwrap") && existsSync("/usr/bin/prlimit")) {
    const hit = await client("studio", "find", "--query", "planetary gearbox")
    assert.equal(hit.hits[0]?.ref, pdf.ref)
    assert.equal(hit.hits[0]?.page, 2)
  }
  const report = await command(config, "audit", "--verify")
  assert.equal(report.missing, 0)
  assert.equal(report.verified, report.recorded)
  const missingDB = join(dir, "missing-database.json")
  await save(missingDB, { ...serverConfig, database: "missing.sqlite" })
  await fails(command(missingDB, "serve"), "RestoreConflict")
  assert.equal(existsSync(join(dir, "missing.sqlite")), false)
  proxy.interrupt()
  const resume = ["put", "multipart", "--request-id", "resume-after-restore"]
  await fails(client("capture", ...resume), "TransferFailed")
  assert.deepEqual(proxy.parts, [1])
  const pending = await command(config, "audit")
  assert.equal(pending.multipart, 1)
  const snap = await command(config, "snapshot", "--to", "proof")
  assert.equal(snap.objects, report.recorded)
  await fails(command(config, "restore", "--from", "proof", "--manifest", snap.manifest), "RestoreConflict")
  const newConfig = join(dir, "restored.json")
  const restoredGrants = join(dir, "restored-grants.json")
  await save(restoredGrants, [grants[0]])
  await save(newConfig, {
    ...serverConfig,
    grants: restoredGrants,
    database: "restored.sqlite",
    store: { ...store, bucket: bucket + "-recovered" },
  })
  await command(newConfig, "init-store")
  await fails(command(newConfig, "restore", "--from", "proof", "--manifest", "0".repeat(64)), "BackupInvalid")
  const snapshotInfo = JSON.parse(await readFile(join(dir, "proof/manifest.json"), "utf8"))
  const item = join(dir, "proof/originals", snapshotInfo.objects[0].key)
  const originalCopy = await readFile(item)
  await writeFile(item, "damaged")
  await fails(command(newConfig, "restore", "--from", "proof", "--manifest", snap.manifest), "BackupInvalid")
  assert.equal(existsSync(join(dir, "restored.sqlite")), false)
  await writeFile(item, originalCopy)
  const restore = await command(newConfig, "restore", "--from", "proof", "--manifest", snap.manifest)
  assert.equal(restore.restored, snap.objects)
  await stop(server)
  await start(newConfig)
  assert.deepEqual(first, await client("capture", ...put))
  await fails(client("studio", "inspect", "--ref", first.ref), "Unauthorized")
  await client("capture", "get", "--ref", first.ref, "--to", "restored.md")
  assert.deepEqual(await readFile(join(dir, "restored.md")), original)
  assert.equal((await client("capture", "find", "--from", first.ref)).hits.length, 1)
  const verified = await command(newConfig, "audit", "--verify")
  assert.equal(verified.verified, snap.objects)
  assert.equal(verified.missing, 0)
  assert.equal(verified.pending, 0)
  console.log(
    "Verified independent object + database restore, fresh grants, digest checks, receipts, reindex and lineage",
  )
  const resumed = await client("capture", ...resume)
  assert.deepEqual(proxy.parts, [1, 1, 2, 3])
  await client("capture", "get", "--ref", resumed.ref, "--to", "resumed")
  assert.deepEqual(await readFile(join(dir, "resumed")), await readFile(join(dir, "multipart")))
  console.log("Verified recovery of an in-flight multipart intent into the replacement bucket")
  console.log("PASS")
} catch (error) {
  console.error(messages.slice(-12).join("").slice(-2600))
  console.error(error.message, error.stderr ?? "")
  if (error.stack)
    console.error(
      error.stack
        .split("\n")
        .filter((x) => x.includes("seaweed-test"))
        .join("\n"),
    )
  process.exitCode = 1
} finally {
  await stop(server)
  await proxy?.close()
  await edge?.close()
  await stop(storage)
  await rm(dir, { recursive: true, force: true })
}
