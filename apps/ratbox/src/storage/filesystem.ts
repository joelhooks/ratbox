import { randomBytes, randomUUID } from "node:crypto"
import { constants, type Stats } from "node:fs"
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { PartBytes } from "@ratbox/domain"
import { Layer } from "effect"
import { fail, invalid } from "../errors.ts"
import { digest, fromAdapter, ObjectStore, type ObjectAdapter } from "./contract.ts"

const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"
const unsafe = () =>
  fail(
    "Configuration",
    "Use a dedicated private Ratbox directory owned by the service, without symbolic links.",
  )
const folder = { mode: 0o700 }
const privatePath = (stat: Stats) =>
  (Number(stat.mode) & 0o077) === 0 && (!process.getuid || Number(stat.uid) === process.getuid())

async function directory(path: string, sync = false) {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!privatePath(await dir.stat())) throw unsafe()
    if (sync) await dir.sync()
  } finally {
    await dir.close()
  }
}

async function regularFile(path: string, limit?: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !privatePath(stat) || (limit !== undefined && stat.size > limit)) throw unsafe()
    return { file, size: stat.size }
  } catch (error) {
    await file.close()
    throw error
  }
}

async function readBounded(path: string, limit: number) {
  const { file } = await regularFile(path, limit)
  try {
    return await file.readFile()
  } finally {
    await file.close()
  }
}

async function isEmpty(dir: string) {
  for await (const _item of await opendir(dir)) return false
  return true
}

function filesystemAdapter(root: string): ObjectAdapter {
  const originals = join(root, "originals")
  const uploads = join(root, "uploads")
  const marker = join(root, ".ratbox-v1")
  const format = "Ratbox object store v1\n"
  const check = async () => {
    await directory(root)
    if ((await readBounded(marker, format.length)).toString() !== format) throw unsafe()
    await directory(originals)
    await directory(uploads)
  }
  const session = (key: string, id: string) => {
    if (!/^[a-f0-9]{32}$/u.test(id)) throw invalid()
    return join(uploads, key + "-" + id)
  }
  const object = (key: string) => join(originals, key)
  // Closed and synced before publication. Hard links make originals create-only,
  // even when another process completes the same key first.
  async function publish(
    key: string,
    path: string,
    replacePart: boolean,
    write: (out: FileHandle) => Promise<void>,
  ) {
    const temp = join(uploads, ".partial-" + key + "-" + randomUUID())
    const out = await open(temp, "wx", 0o600)
    try {
      await write(out)
      await out.sync()
      await out.close()
      if (replacePart) await rename(temp, path)
      else await link(temp, path)
      await directory(dirname(path), true)
    } finally {
      await out.close()
      await unlink(temp).catch((e: unknown) => {
        if (!missing(e)) throw e
      })
    }
  }
  async function abort(key: string, id: string) {
    await check()
    const path = session(key, id)
    await directory(path)
    await rm(path, { recursive: true })
    await directory(uploads, true)
  }
  return {
    check,
    async initialize() {
      await mkdir(root, { ...folder, recursive: true })
      await directory(root)
      if (await isEmpty(root)) {
        await writeFile(marker, format, { mode: 0o600, flag: "wx", flush: true })
        await mkdir(originals, folder)
        await mkdir(uploads, folder)
        await directory(root, true)
      } else if (!(await readdir(root)).includes(".ratbox-v1")) throw unsafe()
      await check()
    },
    async empty() {
      await check()
      return (await readdir(root)).length === 3 && (await isEmpty(originals)) && (await isEmpty(uploads))
    },
    async exists(key) {
      await check()
      try {
        const stat = await lstat(object(key))
        if (!stat.isFile() || !privatePath(stat)) throw unsafe()
        return true
      } catch (error) {
        if (missing(error)) return false
        throw error
      }
    },
    async remove(key) {
      await check()
      const path = object(key)
      const original = await lstat(path).catch((cause: unknown) => {
        if (!missing(cause)) throw cause
      })
      if (original && (!original.isFile() || !privatePath(original))) throw unsafe()
      // A crash after link() can leave a second name for the original. Older
      // staging names had no key; only remove those sharing this exact inode.
      for await (const entry of await opendir(uploads)) {
        if (!entry.isFile() || !entry.name.startsWith(".partial-")) continue
        const temp = join(uploads, entry.name)
        const stat = await lstat(temp)
        if (
          entry.name.startsWith(".partial-" + key + "-") ||
          (original && stat.ino === original.ino && stat.dev === original.dev)
        )
          await unlink(temp)
      }
      await directory(uploads, true)
      if (original) await unlink(path)
      await directory(originals, true)
    },
    async begin(key) {
      await check()
      const id = randomBytes(16).toString("hex")
      await mkdir(session(key, id), folder)
      await directory(uploads, true)
      return id
    },
    async active(key, id) {
      await check()
      if (!/^[a-f0-9]{32}$/u.test(id)) return false
      try {
        await directory(session(key, id))
        return true
      } catch (error) {
        if (missing(error)) return false
        throw error
      }
    },
    abort,
    async part(key, id, n, body) {
      await check()
      const path = id === null ? object(key) : join(session(key, id), String(n))
      if (id !== null) await directory(dirname(path))
      await publish(key, path, id !== null, (out) => out.writeFile(body))
      return digest(body)
    },
    async complete(key, id, tags) {
      await check()
      const dir = session(key, id)
      await directory(dir)
      await publish(key, object(key), false, async (out) => {
        for (const [i, tag] of tags.entries()) {
          const bytes = await readBounded(join(dir, String(i + 1)), PartBytes)
          if (digest(bytes) !== tag) throw fail("Integrity", "Staged part did not match its receipt.")
          await out.writeFile(bytes)
        }
      })
      await abort(key, id)
    },
    async read(key, range, signal) {
      await check()
      const { file, size } = await regularFile(object(key))
      try {
        if (range && range.total !== size)
          throw fail("Integrity", "Original does not have its expected length.")
        return file.createReadStream({
          ...(range ? { start: range.start, end: range.end } : {}),
          ...(signal ? { signal } : {}),
        })
      } catch (error) {
        await file.close()
        throw error
      }
    },
    async *keys() {
      await check()
      for await (const entry of await opendir(originals)) {
        if (!entry.isFile()) throw unsafe()
        yield entry.name
      }
    },
    async *multipart() {
      await check()
      for await (const entry of await opendir(uploads)) {
        if (entry.isFile() && entry.name.startsWith(".partial-")) continue
        if (!entry.isDirectory() || !/^[a-f0-9]{64}-[a-f0-9]{32}$/u.test(entry.name)) throw unsafe()
        yield { key: entry.name.slice(0, 64), uploadId: entry.name.slice(65) }
      }
    },
  }
}

export const filesystemLayer = (directory: string) =>
  Layer.sync(ObjectStore, () => {
    const root = resolve(directory)
    return ObjectStore.of(fromAdapter("filesystem", [root], filesystemAdapter(root)))
  })
