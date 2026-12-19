import { NodeServices } from "@effect/platform-node"
import { expect, it } from "@effect/vitest"
import { AgentApi, Find, Inspect, type Inspection, NotFound } from "@ratbox/domain"
import { Context, Effect, Layer, Option, type Schema, Stream, Tracer } from "effect"
import { Tool } from "effect/ai"
import { limits, projection, queries, sandboxLayer, toolkit } from "../src/code-mode.ts"

const receipt: Inspection = {
  ref: "rb_" + "a".repeat(32) + "@1",
  actor: "did:web:producer.example.invalid",
  name: "example.txt",
  mediaType: "text/plain",
  bytes: 17,
  sha256: "b".repeat(64),
  space: "shared",
  from: [],
  createdAt: 1,
  index: "indexed",
}
const link = "https://files.example.invalid/ratbox/v1/files/" + receipt.ref
const hit = { ...receipt, page: null, snippet: "private excerpt" }

const handlers = (api: typeof AgentApi.Client.Service) =>
  projection.layer.pipe(
    Layer.provide(Layer.succeed(AgentApi.Client, api)),
    Layer.provide(sandboxLayer),
    Layer.provide(NodeServices.layer),
  )
const runner = Effect.gen(function* () {
  const tools = yield* toolkit
  return (code: string, input: Schema.Json = null) =>
    tools.handle("execute", { code, input }).pipe(
      Stream.unwrap,
      Stream.runHead,
      Effect.map((reply) => Option.getOrThrow(reply).result),
    )
})

it("projects only the two read-only Domain queries and their exact schemas", () => {
  expect(Object.keys(toolkit.tools)).toEqual(["search", "execute"])
  expect(queries.map(({ contract }) => contract.name)).toEqual(["find", "inspect"])
  expect(projection.catalog.capabilities.map(({ name }) => name)).toEqual(["find", "inspect"])
  for (const { contract } of queries) {
    expect(contract.annotations).toMatchObject({ readOnly: true, destructive: false })
  }
  for (const tool of Object.values(toolkit.tools)) {
    expect(Context.get(tool.annotations, Tool.Readonly)).toBe(true)
    expect(Tool.getStrictMode(tool)).toBe(true)
  }
  expect(queries[0].contract.input.fields).toEqual(Find.definition.input)
  expect(queries[1].contract.input.fields).toEqual(Inspect.definition.input)
  expect(queries[0].contract.output).toBe(Find.definition.success)
  expect(queries[1].contract.output).toBe(Inspect.definition.success)
  const projected = projection.toolkit.tools.execute
  const mounted = toolkit.tools.execute
  expect(mounted.parametersSchema).toBe(projected.parametersSchema)
  expect(mounted.successSchema).toBe(projected.successSchema)
  expect(mounted.failureSchema).toBe(projected.failureSchema)
  expect(mounted.failureMode).toBe("return")
})

it.live("keeps search terms, locators, guest source, output and logs out of span attributes", () => {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  const query = "private phrase"
  return Effect.gen(function* () {
    const execute = yield* runner
    const result = yield* execute(
      `const page = await tools.find({query: input.query});
       console.log("private log", page.hits[0].snippet);
       return await tools.inspect({ref: input.link});`,
      { query, link },
    )
    expect(result).toMatchObject({
      toolCalls: ["find", "inspect"],
      result: receipt,
      logs: ["log: private log private excerpt"],
      truncated: false,
    })
    const calls = spans.filter((s) => s.name === "CodeMode.call")
    expect(calls.map((s) => s.attributes.get("tool.path"))).toEqual(["find", "inspect"])
    const attributes = JSON.stringify(spans.map((s) => [...s.attributes]))
    for (const value of [
      query,
      link,
      receipt.ref,
      receipt.sha256,
      "private log",
      hit.snippet,
      "tools.find",
    ]) {
      expect(attributes).not.toContain(value)
    }
  }).pipe(
    Effect.provide(
      handlers({
        Find: (input) => {
          expect(input).toEqual({ query })
          return Effect.succeed({ hits: [hit], next: null, pending: 0 })
        },
        Inspect: (input) => {
          expect(input).toEqual({ ref: link })
          return Effect.succeed(receipt)
        },
      }),
    ),
    Effect.withTracer(tracer),
  )
})

it.live("refuses transfers, unknown authority fields and invalid searches before dispatch", () => {
  let calls = 0
  const unexpected = () => {
    calls++
    return Effect.die("unexpected read")
  }
  return Effect.gen(function* () {
    const execute = yield* runner
    expect(yield* execute("return [typeof process, typeof require, typeof fetch];")).toMatchObject({
      result: ["undefined", "undefined", "undefined"],
      toolCalls: [],
    })
    expect(yield* execute("return await import('node:fs');")).toMatchObject({
      kind: "ParseError",
      toolCalls: [],
    })
    for (const name of ["Ratbox_Get", "Ratbox_Put", "get", "put"]) {
      expect(yield* execute("return await tools[input]({});", name)).toMatchObject({
        kind: "UnknownTool",
        toolCalls: [name],
      })
    }
    for (const key of ["identity", "workspace", "endpoint"]) {
      for (const name of ["find", "inspect"]) {
        const args = name === "find" ? { [key]: "other" } : { ref: receipt.ref, [key]: "other" }
        expect(yield* execute(`return await tools.${name}(input);`, args)).toMatchObject({
          kind: "InvalidToolInput",
          toolCalls: [name],
        })
      }
    }
    expect(yield* execute("return await tools.find({limit: 101});")).toMatchObject({
      kind: "InvalidToolInput",
    })
    expect(yield* execute("return await tools.inspect({ref: 'latest'});")).toMatchObject({
      kind: "InvalidToolInput",
    })
    expect(calls).toBe(0)
  }).pipe(Effect.provide(handlers({ Find: unexpected, Inspect: unexpected })))
})

it.live("bounds source, host calls and the combined result and log output", () => {
  let reads = 0
  return Effect.gen(function* () {
    const execute = yield* runner
    expect(yield* execute("//" + "é".repeat(limits.maxCodeBytes / 2))).toMatchObject({
      kind: "ParseError",
      toolCalls: [],
    })
    const large = yield* execute("console.log('extra'); return await tools.find({ limit: 100 });")
    expect(large).toMatchObject({ toolCalls: ["find"], truncated: true })
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(limits.maxOutputBytes)
    const repeated = yield* execute(
      "for (let i = 0; i <= input; i++) await tools.find({ limit: 1 });",
      limits.maxToolCalls,
    )
    expect(repeated).toMatchObject({
      kind: "ToolCallLimitExceeded",
      toolCalls: Array(limits.maxToolCalls).fill("find"),
    })
    expect(reads).toBe(1 + limits.maxToolCalls)
    expect(yield* execute("return await tools.inspect({ref: input});", receipt.ref)).toMatchObject({
      kind: "ToolFailure",
      tag: "NotFound",
    })
  }).pipe(
    Effect.provide(
      handlers({
        Find: ({ limit }) => {
          reads++
          const hits = Array.from({ length: limit ?? 1 }, () => ({ ...hit, snippet: "é".repeat(480) }))
          return Effect.succeed({ hits, next: null, pending: 0 })
        },
        Inspect: () => Effect.fail(new NotFound()),
      }),
    ),
  )
})
