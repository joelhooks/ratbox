import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, statSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ratbox-install-"))
const config = join(home, ".config/ratbox")
const setup = join(config, "bootstrap")
const endpoint = "https://files.example.invalid/ratbox"
const storage = "https://10.0.0.1:19234"
const binary = resolve("apps/ratbox/dist/ratbox.mjs")
const run = (program, args) =>
  execFileSync(program, args, { env: { ...process.env, HOME: home }, stdio: "pipe", encoding: "utf8" })
const bootstrap = (url) => run("node", ["infra/bootstrap.mjs", url, storage, "18871", home])
const read = (path) => JSON.parse(readFileSync(path, "utf8"))
try {
  const pin = read("apps/ratbox/package.json").dependencies["@rat-stack/capability"]
  assert.ok(pin.startsWith("file:"))
  const archive = resolve("apps/ratbox", pin.slice(5))
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex")
  assert.ok(
    readFileSync("vendor/rat-stack/UPSTREAM.md", "utf8").includes(digest),
    "Undocumented Rat Stack archive",
  )
  if (process.env.RAT_STACK_DIR) {
    execFileSync("bash", ["vendor/rat-stack/pack.sh", process.env.RAT_STACK_DIR, "--check"], {
      stdio: "inherit",
    })
  }
  const sum = createHash("sha256").update(readFileSync(binary)).digest("hex")
  const install = (sha) => run("bash", ["infra/install.sh", binary, sha])
  const link = join(home, ".local/bin/ratbox")
  assert.throws(() => install("0".repeat(64)), /checksum mismatch/)
  assert.equal(existsSync(link), false)
  install(sum)
  install(sum)
  const replacement = join(home, "unverified.mjs")
  writeFileSync(
    replacement,
    'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HOME + "/ran", "")',
  )
  assert.throws(() => run("bash", ["infra/install.sh", replacement, sum]), /checksum mismatch/)
  assert.equal(existsSync(join(home, "ran")), false)
  assert.deepEqual(readFileSync(link), readFileSync(binary))
  assert.ok(JSON.parse(run(link, [])).result.commands.find((entry) => entry.name === "mcp"))
  assert.throws(() => bootstrap(endpoint))
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, "edge.crt"), "test fixture")
  assert.throws(() => bootstrap("http://files.example.invalid"))
  bootstrap(endpoint)
  const path = join(config, "server.json")
  const service = read(path)
  assert.equal(service.endpoint, endpoint)
  assert.equal(service.store.adapter, "seaweedfs")
  assert.equal(service.store.ca, join(config, "edge.crt"))
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const init = read(join(setup, "initial-store.json"))
  const runtime = read(join(setup, "service-store.json"))
  assert.equal(init.identities.length, 2)
  assert.equal(runtime.identities.length, 1)
  assert.deepEqual(runtime.identities[0].actions, [
    "Read:ratbox-originals",
    "Write:ratbox-originals",
    "List:ratbox-originals",
  ])
  assert.ok(runtime.identities[0].credentials[0].accessKey === service.store.accessKeyId)
  assert.ok(init.identities[0].credentials[0].accessKey !== service.store.accessKeyId)
  assert.throws(() => bootstrap(endpoint))
  assert.ok(read(path).store.accessKeyId === service.store.accessKeyId)
  assert.deepEqual(read(join(config, "grants.json")), [])
  console.log("PASS installation checksums, private bootstrap, scoped storage grants and overwrite refusal")
} finally {
  rmSync(home, { recursive: true, force: true })
}
