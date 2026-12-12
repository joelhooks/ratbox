import { createServer, request } from "node:http"
import { once } from "node:events"

export async function transferProxy(port, upstream, crash) {
  let crashAfterPart = false
  let damage = false
  let inspectRange
  const parts = []
  const server = createServer((input, output) => {
    const headers = { ...input.headers }
    const part = input.method === "PUT" && /\/parts\/(\d+)$/.exec(input.url)
    if (part) parts.push(Number(part[1]))
    const download = input.method === "GET" && input.url.startsWith("/v1/files/")
    if (download && inspectRange) headers.range = inspectRange.range
    const forward = request(
      { hostname: "127.0.0.1", port: upstream, path: input.url, method: input.method, headers },
      (response) => {
        if (crashAfterPart && part && response.statusCode === 200) {
          crashAfterPart = false
          response.resume()
          response.once("end", async () => {
            await crash()
            output.destroy()
          })
          return
        }
        if (download && (damage || inspectRange)) {
          const chunks = []
          response.on("data", (chunk) => chunks.push(chunk))
          response.on("end", () => {
            const bytes = Buffer.concat(chunks)
            if (damage) bytes[0] ^= 0xff
            damage = false
            if (inspectRange) {
              inspectRange.accept({
                status: response.statusCode,
                header: response.headers["content-range"],
                bytes,
              })
              inspectRange = undefined
            }
            output.writeHead(response.statusCode, response.headers)
            output.end(bytes)
          })
          return
        }
        output.writeHead(response.statusCode, response.headers)
        response.pipe(output)
      },
    )
    forward.on("error", () => output.destroy())
    input.pipe(forward)
  })
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  return {
    parts,
    interrupt: () => {
      crashAfterPart = true
      parts.length = 0
    },
    corrupt: () => {
      damage = true
    },
    range: (value) =>
      new Promise((accept) => {
        inspectRange = { accept, range: value }
      }),
    close: () =>
      new Promise((accept) => {
        server.close(accept)
        server.closeAllConnections()
      }),
  }
}

export async function storageProxy(port, upstream, directory) {
  const { createServer: tls } = await import("node:https")
  const { execFileSync } = await import("node:child_process")
  const { readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const cert = join(directory, "edge.crt")
  const key = join(directory, "edge.key")
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  )
  const server = tls(
    { cert: readFileSync(cert), key: readFileSync(key), minVersion: "TLSv1.3" },
    (input, output) => {
      const forward = request(
        {
          hostname: "127.0.0.1",
          port: upstream,
          path: input.url,
          method: input.method,
          headers: input.headers,
        },
        (response) => {
          output.writeHead(response.statusCode, response.headers)
          response.pipe(output)
        },
      )
      forward.on("error", () => output.destroy())
      input.pipe(forward)
    },
  )
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  return {
    endpoint: "https://127.0.0.1:" + port,
    ca: cert,
    close: () =>
      new Promise((accept) => {
        server.close(accept)
        server.closeAllConnections()
      }),
  }
}
