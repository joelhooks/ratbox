import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

process.umask(0o077)
const [endpoint, storage, portText, home = homedir()] = process.argv.slice(2)
const port = Number(portText)
const canonical = (value, prefix) => {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === "https:" && (value === url.origin || (prefix && value === url.origin + "/ratbox"))
}
if (
  !canonical(endpoint, true) ||
  !canonical(storage, false) ||
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535
)
  throw new Error("Expected a canonical HTTPS service URL, private HTTPS S3 origin and local port")
const base = resolve(home)
const config = join(base, ".config", "ratbox")
const data = join(base, ".local", "share", "ratbox")
const setup = join(config, "bootstrap")
const parsers = join(base, ".local", "lib", "ratbox", "extractors", "usr", "bin")
const ca = join(config, "edge.crt")
if (!existsSync(ca))
  throw new Error("Install the NAS public edge certificate in the private configuration directory first")
for (const dir of [config, data]) mkdirSync(dir, { mode: 0o700, recursive: true })
if (
  ["server.json", "grants.json", "bootstrap"].some((path) => existsSync(join(config, path))) ||
  existsSync(join(data, "domain.sqlite"))
)
  throw new Error("Preserving existing configuration or state")
mkdirSync(setup, { mode: 0o700 })
const credentials = () => ({
  accessKey: randomBytes(12).toString("hex"),
  secretKey: randomBytes(32).toString("hex"),
})
const admin = credentials(),
  service = credentials(),
  bucket = "ratbox-originals"
const file = (path, value) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true })
const settings = ({ accessKey, secretKey }) => ({
  endpoint,
  port,
  database: join(data, "domain.sqlite"),
  grants: join(config, "grants.json"),
  ...(existsSync(join(parsers, "pdftotext")) ? { pdf: join(parsers, "pdftotext") } : {}),
  ...(existsSync(join(parsers, "tesseract")) ? { ocr: join(parsers, "tesseract") } : {}),
  store: {
    adapter: "seaweedfs",
    bucket,
    accessKeyId: accessKey,
    secretAccessKey: secretKey,
    endpoint: storage,
    ca,
  },
})
const api = {
  name: "ratbox",
  credentials: [service],
  actions: ["Read", "Write", "List"].map((action) => action + ":" + bucket),
}
const provisioner = {
  name: "ratbox-bootstrap",
  credentials: [admin],
  actions: ["Read", "Write", "List", "Admin"],
}
file(join(config, "server.json"), settings(service))
file(join(config, "grants.json"), [])
file(join(setup, "init.json"), settings(admin))
file(join(setup, "initial-store.json"), { identities: [provisioner, api] })
file(join(setup, "service-store.json"), { identities: [api] })
