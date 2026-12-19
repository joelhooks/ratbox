import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { once } from "node:events"
import assert from "node:assert/strict"

export async function connect(bin, config, root) {
  return connectStdio(bin, config, ["--root", root], "Ratbox_", ["Find_ask", "Get", "Inspect_ask", "Put"])
}

export async function connectCodeMode(bin, config) {
  return connectStdio(bin, config, ["--code-mode"], "", ["execute", "search"])
}

async function connectStdio(bin, config, args, prefix, names) {
  const server = spawn(bin, ["--config", config, "mcp", ...args], { stdio: ["pipe", "pipe", "pipe"] })
  const ended = once(server, "exit")
  let stderr = ""
  server.stderr.setEncoding("utf8")
  server.stderr.on("data", (value) => {
    stderr = (stderr + value).slice(-1000)
  })
  let id = 0
  const pending = new Map()
  const lines = createInterface({ input: server.stdout })
  lines.on("line", (line) => {
    const response = JSON.parse(line)
    if (response.id !== undefined) pending.get(response.id)?.(response)
  })
  server.on("exit", () => {
    for (const complete of pending.values()) complete({ error: { message: "MCP exited. " + stderr } })
  })
  const send = (message) => server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  const request = (method, params) =>
    new Promise((accept, reject) => {
      const requestId = ++id
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error("MCP did not respond to " + method))
      }, 20000)
      pending.set(requestId, (response) => {
        pending.delete(requestId)
        clearTimeout(timer)
        if (response.error) reject(new Error(JSON.stringify(response.error)))
        else accept(response.result)
      })
      send({ method, params, id: requestId })
    })
  const close = async () => {
    server.stdin.end()
    const force = setTimeout(() => server.kill("SIGKILL"), 4000)
    try {
      await ended
    } finally {
      clearTimeout(force)
    }
  }
  try {
    const hello = await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "Ratbox proof", version: "1.0.0" },
    })
    assert.equal(hello.protocolVersion, "2025-11-25")
    send({ method: "notifications/initialized" })
    const { tools } = await request("tools/list", {})
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      names.map((name) => prefix + name),
    )
    const call = async (name, input, expectError = false) => {
      const reply = await request("tools/call", { name: prefix + name, arguments: input })
      assert.equal(Boolean(reply.isError), expectError, "Unexpected MCP outcome from " + name)
      return reply.structuredContent ?? reply.content
    }
    return { call, close, tools, stderr: () => stderr }
  } catch (error) {
    await close()
    throw error
  }
}
