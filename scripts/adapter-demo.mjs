import { connect, connectCodeMode } from "./mcp-client.mjs"
import { fixturePdf } from "./pdf-fixture.mjs"
import { storageProxy, transferProxy } from "./transfer-proxy.mjs"
import assert from "node:assert/strict"
import { spawn, execFile, execFileSync } from "node:child_process"
import { randomBytes, randomInt } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, writeFile, readFile, readdir, symlink, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

const execute = promisify(execFile)
const repo = fileURLToPath(new URL("..", import.meta.url))
const bin = join(repo, "apps/ratbox/dist/ratbox.mjs")
const mode = process.argv[2] ?? "seaweedfs"
assert.ok(["filesystem", "seaweedfs", "portable"].includes(mode))
const withWeed = mode !== "filesystem"
const initialAdapter = mode === "seaweedfs" ? "seaweedfs" : "filesystem"
const weed = process.env.RATBOX_WEED ?? join(repo, ".state/weed")
if (withWeed && !process.env.RATBOX_WEED) execFileSync("bash", [join(repo, "scripts/weed.sh")], { cwd: repo })
// SeaweedFS defaults its four gRPC ports to HTTP + 10000. Keep both sets
// below the usual ephemeral range so client connections cannot take them.
async function demoPorts() {
  const offsets = withWeed ? [0, 1, 2, 3, 4, 5, 6, 10001, 10002, 10003, 10004] : [0, 5]
  for (let attempt = 0; attempt < 24; attempt++) {
    const base = randomInt(12000, 21400)
    const listeners = []
    try {
      for (const offset of offsets) {
        const listener = createServer()
        listener.listen(base + offset, "127.0.0.1")
        await once(listener, "listening")
        listeners.push(listener)
      }
      return base
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error
    } finally {
      await Promise.all(listeners.map((listener) => new Promise((done) => listener.close(done))))
    }
  }
  throw new Error("Could not allocate loopback ports for the local demonstration")
}
const port = await demoPorts()
const dir = await mkdtemp(join(tmpdir(), "ratbox-test-"))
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
  let last = "no response"
  while (Date.now() - start < 30000 && proc.exitCode === null) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(800) })
      await res.body?.cancel()
      last = "HTTP " + res.status
      if (status.includes(res.status)) return
    } catch (error) {
      last = error.cause?.code ?? error.name
    }
    await delay(100)
  }
  throw new Error("Service failed readiness check (" + last + ")")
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
let legacy = mode === "seaweedfs" ? process.env.RATBOX_PREVIOUS_BIN : undefined
const start = async (file = config) => {
  server = launch(legacy ?? bin, ["serve", "--config", file])
  await ready(server, endpoint + "/healthz", [200])
}
const save = async (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 })
const grants = []
try {
  const discovery = await command(join(dir, "not-a-config.json"), "adapters")
  assert.deepEqual(discovery.adapters, ["filesystem", "seaweedfs", "s3", "r2", "s3-compatible"])
  console.log("Available storage adapters", discovery.adapters.join(", "))
  let remote
  const writer = {
    accessKeyId: randomBytes(12).toString("hex"),
    secretAccessKey: randomBytes(24).toString("hex"),
  }
  if (withWeed) {
    await mkdir(join(dir, "data"))
    edge = await storageProxy(port + 6, port + 1, dir)
    remote = { endpoint: edge.endpoint, ca: edge.ca, bucket, accessKeyId: access, secretAccessKey: secret }
    await save(join(dir, "s3.json"), {
      identities: [
        {
          name: "local",
          credentials: [{ accessKey: access, secretKey: secret }],
          actions: ["Admin", "Read", "Write", "List"],
        },
        {
          name: "writer",
          credentials: [{ accessKey: writer.accessKeyId, secretKey: writer.secretAccessKey }],
          actions: ["Read", "Write", "List"].map((action) => action + ":" + bucket),
        },
      ],
    })
    storage = launch(weed, [
      "server",
      "-dir=" + join(dir, "data"),
      "-s3",
      "-s3.config=" + join(dir, "s3.json"),
      "-s3.iam=false",
      "-s3.port.iceberg=0",
      "-s3.port.lance=0",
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
  }
  // Exercise the original, untagged SeaweedFS settings on the compatibility run.
  const store = initialAdapter === "filesystem" ? { adapter: "filesystem", root: "local-objects" } : remote
  const serverConfig = {
    endpoint,
    port: port + 5,
    grants: publicFile,
    database: "ratbox.sqlite",
    store,
    ...(mode === "seaweedfs" && existsSync("/usr/bin/pdftotext") ? { pdf: "/usr/bin/pdftotext" } : {}),
  }
  await save(config, serverConfig)
  if (withWeed) {
    const untrusted = join(dir, "untrusted.json")
    await save(untrusted, { ...serverConfig, store: { ...remote, ca: undefined } })
    await fails(command(untrusted, "init-store"), "StoreUnavailable")
    console.log("Untrusted TLS storage certificate rejected")
  }
  assert.deepEqual(await command(config, "init-store"), { ready: true, adapter: initialAdapter })
  console.log("Starting signed agent workflow on", initialAdapter)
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
  const readyStatus = await client("studio", "status")
  assert.equal(readyStatus.storage, "ready")
  if (!legacy) assert.equal(readyStatus.adapter, initialAdapter)
  const original = Buffer.from("An ergonomic split keyboard with twelve degrees of tenting angle.\n")
  await writeFile(join(dir, "research.md"), original)
  const put = ["put", "research.md", "--request-id", "first"]
  const first = await client("capture", ...put)
  console.log(initialAdapter, first.ref, first.sha256)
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
    const mode = await connectCodeMode(bin, by("studio"))
    try {
      assert.ok(
        mode.tools.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint),
      )
      const catalog = await mode.call("search", { query: "" })
      assert.deepEqual(catalog.matches.map((entry) => entry.name).sort(), ["find", "inspect"])
      const program = {
        code: `const {hits} = await tools.find({query: input, limit: 1});
          console.log("caller only", hits[0].ref);
          return await tools.inspect({ref: hits[0].ref});`,
        input: "tenting angle",
      }
      const inspectLink = { code: "return await tools.inspect({ref: input});", input: first.link }
      const [run, byLink, byRef] = await Promise.all([
        mode.call("execute", program),
        mode.call("execute", inspectLink),
        mode.call("execute", { ...inspectLink, input: first.ref }),
      ])
      assert.deepEqual(run.toolCalls, ["find", "inspect"])
      assert.equal(run.truncated, false)
      assert.equal(run.result.sha256, first.sha256)
      assert.deepEqual(run.logs, ["log: caller only " + first.ref])
      assert.deepEqual(byLink.result, run.result)
      assert.deepEqual(byRef.result, run.result)
      assert.deepEqual(byLink.logs, [])
      assert.deepEqual(byRef.toolCalls, ["inspect"])
      const foreign = await mode.call(
        "execute",
        { ...inspectLink, input: "https://other.invalid/v1/files/" + first.ref },
        true,
      )
      assert.equal(JSON.parse(foreign[0].text).tag, "NotFound")
      for (const name of ["Ratbox_Get", "Ratbox_Put"]) {
        const rejected = await mode.call(
          "execute",
          { code: "return await tools[input]({});", input: name },
          true,
        )
        assert.equal(JSON.parse(rejected[0].text).kind, "UnknownTool")
      }
      const excess = await mode.call("execute", { ...program, endpoint: "https://other.invalid" }, true)
      assert.match(excess[0].text, /excess property/)
      const [failure] = await mode.call(
        "execute",
        { code: "console.log('x'.repeat(50000)); return await tools.find({ limit: 101 });" },
        true,
      )
      assert.equal(JSON.parse(failure.text).kind, "InvalidToolInput")
      assert.equal(JSON.parse(failure.text).truncated, true)
      assert.ok(Buffer.byteLength(failure.text) <= 32_768)
      assert.equal((await command(config, "revoke", "--actor", studio)).changed, true)
      for (const input of [program, inspectLink]) {
        const denied = await mode.call("execute", input, true)
        assert.equal(JSON.parse(denied[0].text).tag, "Unauthorized")
      }
      console.log("Verified read-only code mode, a pinned lookup by link, and revocation in one session")
    } finally {
      await mode.close()
      assert.equal(mode.stderr().includes("caller only"), false)
      assert.equal(mode.stderr().includes(first.ref), false)
    }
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
      const upgrading = legacy && name === "multipart"
      if (upgrading) legacy = undefined
      await start()
      if (upgrading) {
        assert.equal((await client("studio", "status")).adapter, initialAdapter)
        assert.deepEqual(first, await client("capture", ...put))
        console.log("Upgraded the previous ledger with a committed receipt and one multipart part in flight")
      }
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
  const marker = "woodpeckermarker"
  const note = "bluejaymarker.txt"
  await writeFile(join(dir, note), marker)
  const saveNote = ["put", note, "--request-id", "retire-note"]
  const target = await client("capture", ...saveNote)
  assert.equal((await client("studio", "find", "--query", marker)).hits[0].ref, target.ref)
  const operator = join(dir, "operator.json")
  await save(operator, {
    ...serverConfig,
    store: initialAdapter === "seaweedfs" ? { ...remote, ...writer } : store,
  })
  await fails(command(operator, "purge", target.link), "InvalidInput")
  await fails(command(operator, "purge", target.ref, "--reason", "anything"), "InvalidInput")
  await fails(command(operator, "purge", target.ref, first.ref), "InvalidInput")
  await fails(command(operator, "purge", target.ref), "LedgerBusy")
  await stop(server, "SIGKILL")
  const ledger = join(dir, serverConfig.database)
  const wal = await readFile(ledger + "-wal")
  for (const value of [marker, note]) assert.ok(wal.includes(value))
  const retired = await command(operator, "purge", target.ref, "--reason", "mistake")
  assert.equal(retired.status, "purged")
  for (const suffix of ["", "-wal", "-shm"]) {
    if (!existsSync(ledger + suffix)) continue
    const data = await readFile(ledger + suffix)
    if (suffix === "-wal") assert.equal(data.length, 0)
    for (const value of [marker, note, target.sha256]) assert.ok(!data.includes(value))
  }
  assert.equal((await command(operator, "purge", target.ref)).status, "already-purged")
  await start()
  await fails(client("studio", "inspect", "--ref", target.ref), "Purged")
  await fails(client("studio", "get", "--ref", target.ref, "--to", "absent.txt"), "Purged")
  await fails(client("capture", ...saveNote), "Purged")
  assert.equal((await client("studio", "find", "--query", marker)).hits.length, 0)
  console.log("Verified offline purge, WAL cleanup and typed refusal after restart")
  const report = await command(config, "audit", "--verify")
  assert.equal(report.purged, 1)
  assert.equal(report.unfinishedPurges, 0)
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
  const recoveredStore = withWeed
    ? { ...remote, adapter: "seaweedfs", bucket: bucket + "-recovered" }
    : { adapter: "filesystem", root: "restored-objects" }
  await save(newConfig, {
    ...serverConfig,
    grants: restoredGrants,
    database: "restored.sqlite",
    store: recoveredStore,
  })
  assert.equal((await command(newConfig, "init-store")).adapter, recoveredStore.adapter)
  const wrong = join(dir, "wrong-storage.json")
  await save(wrong, { ...serverConfig, store: recoveredStore })
  await fails(command(wrong, "serve"), "RestoreConflict")
  await fails(command(wrong, "audit"), "RestoreConflict")
  await fails(command(wrong, "reindex"), "RestoreConflict")
  console.log("Changing only the storage settings correctly refused")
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
  assert.equal((await client("capture", "status")).adapter, recoveredStore.adapter)
  const recoveredReceipt = await client("capture", ...put)
  assert.deepEqual(first, recoveredReceipt)
  console.log(recoveredStore.adapter, recoveredReceipt.ref, recoveredReceipt.sha256)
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
  console.log("Verified recovery of an in-flight multipart upload into the replacement store")
  if (mode === "portable") {
    let previous = newConfig
    for (const target of [
      { ...remote, adapter: "s3-compatible", region: "us-east-1", bucket: bucket + "-generic" },
      { adapter: "filesystem", root: "return-objects" },
    ]) {
      const label = target.adapter
      await stop(server)
      const destination = join(dir, label + "-server.json")
      const next = { ...serverConfig, database: label + "-ledger.sqlite", store: target }
      if (label === "s3-compatible") {
        // Generic S3 targets must already exist. Provision only in the temporary SeaweedFS instance.
        await save(destination, { ...next, store: { ...target, region: undefined, adapter: "seaweedfs" } })
        await command(destination, "init-store")
      }
      await save(destination, next)
      const backup = await command(previous, "snapshot", "--to", label + "-backup")
      assert.equal((await command(destination, "init-store")).adapter, label)
      await command(destination, "restore", "--from", backup.directory, "--manifest", backup.manifest)
      await start(destination)
      assert.equal((await client("studio", "status")).adapter, label)
      const receipt = await client("capture", ...put)
      assert.deepEqual(receipt, first)
      const reader = await connect(bin, by("studio"), workspace)
      try {
        const filename = label + "-original.md"
        assert.equal((await reader.call("Inspect_ask", { input: { ref: first.link } })).sha256, first.sha256)
        await reader.call("Get", { ref: first.ref, to: filename })
        assert.deepEqual(await readFile(join(workspace, filename)), original)
        const results = await reader.call("Find_ask", { input: { from: first.ref } })
        assert.equal(results.hits.length, 1)
        assert.equal(
          (await reader.call("Put", { path: "summary.txt", requestId: "derived-1", from: [first.ref] })).ref,
          results.hits[0].ref,
        )
      } finally {
        await reader.close()
      }
      const check = await command(destination, "audit", "--verify")
      assert.equal(check.verified, backup.objects)
      assert.equal(check.missing, 0)
      console.log(label, receipt.ref, receipt.sha256)
      previous = destination
    }
    console.log("Same reference, receipt, verified bytes and lineage via CLI and MCP at every target.")
  }
  console.log("PASS")
} catch (error) {
  console.error(messages.slice(-12).join("").slice(-2600))
  console.error(error.message, error.stderr ?? "")
  if (error.stack)
    console.error(
      error.stack
        .split("\n")
        .filter((x) => x.includes("adapter-demo"))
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
