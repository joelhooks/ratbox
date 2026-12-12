import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import type { IndexState, Published } from "@ratbox/domain"
import { Context, Effect, Layer } from "effect"
import { digest, ObjectStore, storageFailure } from "./storage/contract.ts"

interface Extraction {
  status: IndexState
  pages: readonly string[]
}
export interface Extractors {
  readonly pdf?: string | undefined
  readonly ocr?: string | undefined
}
const maxText = 2 * 1024 * 1024
const maxInput = 32 * 1024 * 1024
const maxPages = 512
const sandbox = async (binary: string, options: string[], body: Buffer) => {
  const libraries = resolve(dirname(binary), "../lib/x86_64-linux-gnu")
  const args = [
    "--unshare-all",
    "--new-session",
    "--die-with-parent",
    "--clearenv",
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/tmp",
    "--dev",
    "/dev",
  ]
  for (const path of [
    "/usr/lib",
    "/usr/lib64",
    "/lib",
    "/lib64",
    "/usr/share/poppler",
    "/usr/share/tesseract-ocr",
    "/usr/share/tessdata",
  ]) {
    if (existsSync(path)) args.push("--ro-bind", path, path)
  }
  if (existsSync(libraries) && !libraries.startsWith("/usr/"))
    args.push("--ro-bind", libraries, "/deps", "--setenv", "LD_LIBRARY_PATH", "/deps")
  const tessdata = resolve(dirname(binary), "../share/tesseract-ocr/5/tessdata")
  if (existsSync(tessdata))
    args.push("--ro-bind", tessdata, "/tessdata", "--setenv", "TESSDATA_PREFIX", "/tessdata")
  args.push("--ro-bind", binary, "/parser", "--setenv", "OMP_THREAD_LIMIT", "1", "/parser", ...options)
  const child = spawn("/usr/bin/prlimit", ["--cpu=20", "--as=805306368", "--", "/usr/bin/bwrap", ...args], {
    stdio: ["pipe", "pipe", "ignore"],
    env: {},
    timeout: 30000,
    killSignal: "SIGKILL",
  })
  return new Promise<string>((accept, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    child.stdout.on("data", (buf: Buffer) => {
      size += buf.length
      if (size <= maxText) chunks.push(buf)
      else child.kill("SIGKILL")
    })
    child.on("error", reject)
    child.stdin.on("error", () => {})
    child.on("close", (code) =>
      code === 0 && size <= maxText
        ? accept(Buffer.concat(chunks).toString("utf8"))
        : reject(new Error("Parser failed")),
    )
    child.stdin.end(body)
  })
}

export class Extractor extends Context.Service<
  Extractor,
  {
    readonly extract: (event: Published) => Effect.Effect<Extraction>
  }
>()("Ratbox/Extractor") {}

export const extractorLayer = (config: Extractors) =>
  Layer.effect(
    Extractor,
    Effect.gen(function* () {
      const store = yield* ObjectStore
      const load = Effect.fn("Extractor.load")(function* (event: Published) {
        const stream = yield* store.read(event.key)
        return yield* Effect.tryPromise({
          try: async () => {
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of stream) {
              size += chunk.length
              if (size > event.receipt.bytes) return undefined
              chunks.push(chunk)
            }
            return Buffer.concat(chunks)
          },
          catch: storageFailure,
        })
      }, Effect.scoped)
      return Extractor.of({
        extract: Effect.fn("Extractor.extract")(function* (event) {
          const { mediaType, bytes, sha256 } = event.receipt
          const text =
            mediaType.startsWith("text/") ||
            ["application/json", "application/xml", "application/x-ndjson", "application/yaml"].includes(
              mediaType,
            )
          const pdf = mediaType === "application/pdf" && config.pdf
          const ocr =
            ["image/png", "image/jpeg", "image/webp", "image/tiff"].includes(mediaType) && config.ocr
          if ((!text && !pdf && !ocr) || bytes > maxInput) return { status: "metadata", pages: [] }
          const result = yield* Effect.result(load(event))
          if (result._tag === "Failure") return { status: "pending", pages: [] }
          const body = result.success
          if (!body || body.length !== bytes || digest(body) !== sha256)
            return { status: "failed", pages: [] }
          return yield* Effect.promise(() => parse(body, text, pdf, ocr))
        }),
      })
    }),
  )

async function parse(
  body: Buffer,
  text: boolean,
  pdf: string | false | undefined,
  ocr: string | false | undefined,
): Promise<Extraction> {
  try {
    if (text) {
      const content = new TextDecoder("utf8", { fatal: true }).decode(body)
      return {
        status: content.length > maxText ? "partial" : "indexed",
        pages: [content.slice(0, maxText).replaceAll("\u0000", " ")],
      }
    }
    if (pdf) {
      const output = await sandbox(pdf, ["-q", "-enc", "UTF-8", "-l", String(maxPages + 1), "-", "-"], body)
      const pages = output.replace(/\f$/u, "").split("\f")
      return { status: pages.length > maxPages ? "partial" : "indexed", pages: pages.slice(0, maxPages) }
    }
    if (ocr) return { status: "indexed", pages: [await sandbox(ocr, ["stdin", "stdout", "-l", "eng"], body)] }
    return { status: "metadata", pages: [] }
  } catch {
    return { status: "failed", pages: [] }
  }
}
