import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import * as Domain from "@alchemy.run/domain"
import * as DomainCli from "@alchemy.run/domain/Cli"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { AgentApi, exposed, Hash } from "@ratbox/domain"
import { Cause, Config, Console, Effect, Layer, Logger, Option } from "effect"
import { Argument, CliOutput, Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { makeClient, GetInput, PutInput } from "./client.ts"
import { ClientConfig, createClient, loadFile, loadServer, publicGrant } from "./config.ts"
import { openDatabase, rebuild } from "./database.ts"
import { grant, revoke } from "./enrollment.ts"
import { asFailure, decode, fail, invalid } from "./errors.ts"
import { domainOutput, errorOutput, presenter, printResult } from "./output.ts"
import { mcpLayer } from "./mcp.ts"
import { makeObjects, type Objects } from "./objects.ts"
import { audit, snapshot, restore } from "./maintenance.ts"
import type { ServerConfig } from "./config.ts"
import { serve } from "./server.ts"

process.umask(0o077)
const version = "0.1.0"
const args = process.argv.slice(2)
const versionInfo = { version, renderErrors: false }
const defaultFile = join(homedir(), ".config", "ratbox", "client.json")
const config = Effect.gen(function* () {
  const i = args.indexOf("--config")
  if (i >= 0) {
    const path = args[i + 1]
    if (!path || path.startsWith("--")) return yield* invalid()
    args.splice(i, 2)
    return resolve(path)
  }
  return yield* Config.String("RATBOX_CONFIG").pipe(Config.withDefault(defaultFile))
})
const invoked = () => (/^[a-z][a-z-]{0,31}$/u.test(args[0] ?? "") ? (args[0] ?? "") : "")
const attempt = <A>(fn: () => A) => Effect.try({ try: fn, catch: asFailure })
const optional = (name: string) => Flag.String(name).pipe(Flag.optional)
const readCommand = DomainCli.toCli(AgentApi, { name: "ratbox", expose: exposed })

const readCommands = readCommand.subcommands.flatMap((group) =>
  group.commands.map((c) => Command.make(c.name).pipe(Command.withDescription(c.description ?? c.name))),
)
const program = Effect.gen(function* () {
  const file = yield* config
  const print = printResult(invoked())
  const credentials = attempt(() => loadFile(ClientConfig, file))
  const client = credentials.pipe(Effect.flatMap((value) => makeClient(value)))
  const server = attempt(() => loadServer(file))
  const init = Command.make(
    "init",
    { name: Flag.String("name"), endpoint: Flag.String("endpoint"), identity: optional("identity") },
    (input) =>
      attempt(() =>
        createClient(file, input.endpoint, input.name, Option.getOrUndefined(input.identity)),
      ).pipe(Effect.flatMap(print)),
  ).pipe(
    Command.withDescription("Create a private local identity once. Outputs only its public grant document."),
  )
  const who = Command.make("whoami", {}, () =>
    credentials.pipe(Effect.flatMap((value) => print(publicGrant(value)))),
  ).pipe(Command.withDescription("Print the current public identity for enrollment."))
  const status = Command.make("status", {}, () =>
    client.pipe(
      Effect.flatMap((agent) => agent.status()),
      Effect.flatMap(print),
    ),
  ).pipe(Command.withDescription("Check the current identity, object storage and indexing backlog."))
  const put = Command.make(
    "put",
    {
      path: Argument.String("file"),
      requestId: optional("request-id"),
      name: optional("name"),
      mediaType: optional("type"),
      replace: optional("replace"),
      space: Flag.String("space").pipe(Flag.withDefault("shared")),
      from: Flag.String("from").pipe(Flag.atMost(64)),
    },
    Effect.fn("Cli.put")(function* (input) {
      const { path, requestId, name, mediaType, from, space, replace } = input
      const values = yield* attempt(() =>
        decode(PutInput, {
          path,
          space,
          from,
          ...(Option.isSome(requestId) ? { requestId: requestId.value } : {}),
          ...(Option.isSome(name) ? { name: name.value } : {}),
          ...(Option.isSome(mediaType) ? { mediaType: mediaType.value } : {}),
          ...(Option.isSome(replace) ? { replace: replace.value } : {}),
        }),
      )
      const agent = yield* client
      yield* print(yield* agent.put(values))
    }),
  ).pipe(
    Command.withDescription(
      "Store a file. Use --from for source refs and --replace for an expected base revision.",
    ),
  )
  const get = Command.make(
    "get",
    {
      ref: Flag.String("ref"),
      to: Flag.String("to"),
      overwrite: Flag.Boolean("overwrite").pipe(Flag.withDefault(false)),
    },
    Effect.fn("Cli.get")(function* (input) {
      const values = yield* attempt(() => decode(GetInput, input))
      const agent = yield* client
      yield* print(yield* agent.get(values, input.overwrite))
    }),
  ).pipe(
    Command.withDescription(
      "Fetch and verify the exact revision. Preserves existing destinations unless --overwrite is set.",
    ),
  )
  const mcp = Command.make(
    "mcp",
    { root: Flag.String("root").pipe(Flag.withDefault(process.cwd())) },
    Effect.fn("Cli.mcp")(function* (input) {
      const root = yield* attempt(() => {
        let path: string
        try {
          path = realpathSync(input.root)
          if (!statSync(path).isDirectory()) throw invalid()
        } catch {
          throw fail("FileUnavailable", "Select an existing workspace directory for MCP.")
        }
        return path
      })
      const agent = yield* makeClient(yield* credentials, root)
      return yield* Layer.launch(mcpLayer(agent))
    }),
  ).pipe(
    Command.withDescription("Serve four agent tools on stdio, confined to --root for local file operations."),
  )
  const start = Command.make("serve", {}, () => server.pipe(Effect.flatMap(serve))).pipe(
    Command.withDescription("Serve Ratbox on loopback using a private server configuration."),
  )
  const operator = Effect.fn("Cli.operator")(function* (
    run: (config: ServerConfig, store: Objects) => Promise<unknown>,
  ) {
    const config = yield* server
    const store = yield* Effect.acquireRelease(
      attempt(() => makeObjects(config.store)),
      (store) => Effect.sync(store.close),
    )
    yield* print(yield* Effect.tryPromise({ try: () => run(config, store), catch: asFailure }))
  })
  const bucket = Command.make("init-store", {}, () =>
    operator(async (_, store) => {
      await store.initialize()
      return { ready: true }
    }),
  ).pipe(Command.withDescription("Initialize a dedicated S3 bucket using server configuration."))
  const reconcile = Command.make(
    "audit",
    { verify: Flag.Boolean("verify").pipe(Flag.withDefault(false)) },
    ({ verify }) => operator((config, store) => audit(config, store, verify)),
  ).pipe(
    Command.withDescription(
      "Report missing, unpublished and unknown objects. --verify reads all committed bytes.",
    ),
  )
  const save = Command.make("snapshot", { to: Flag.String("to") }, ({ to }) =>
    operator((config, store) => snapshot(config, store, resolve(to))),
  ).pipe(
    Command.withDescription(
      "Save verified originals and a consistent database snapshot into a new private directory.",
    ),
  )
  const recover = Command.make(
    "restore",
    { from: Flag.String("from"), manifest: Flag.String("manifest") },
    ({ from, manifest }) =>
      operator((config, store) => restore(config, store, resolve(from), decode(Hash, manifest))),
  ).pipe(
    Command.withDescription(
      "Restore a trusted snapshot to a new database and empty store. Requires the manifest SHA-256.",
    ),
  )
  const reindex = Command.make(
    "reindex",
    {},
    Effect.fn("Cli.reindex")(function* () {
      const database = (yield* server).database
      const count = yield* attempt(() => {
        const db = openDatabase(realpathSync(database))
        try {
          rebuild(db)
          return db.prepare("SELECT count(*) AS n FROM deliveries").get()?.n
        } finally {
          db.close()
        }
      })
      yield* print({ queued: count })
    }),
  ).pipe(Command.withDescription("Rebuild search on next start. Run only with the service stopped."))
  const enroll = Command.make(
    "grant",
    {
      public: Flag.String("public"),
      actor: Flag.String("actor"),
      access: Flag.Literals("access", ["read", "write"]).pipe(Flag.withDefault("read")),
    },
    (input) =>
      server.pipe(
        Effect.flatMap((s) => attempt(() => grant(s.grants, input.public, input.actor, input.access))),
        Effect.flatMap(print),
      ),
  ).pipe(
    Command.withDescription(
      "Enroll an independently verified agent from its public whoami JSON. Defaults to read.",
    ),
  )
  const remove = Command.make("revoke", { actor: Flag.String("actor") }, (input) =>
    server.pipe(
      Effect.flatMap((s) => attempt(() => revoke(s.grants, input.actor))),
      Effect.flatMap(print),
    ),
  ).pipe(Command.withDescription("Remove an agent's grant. Takes effect on its next request."))
  const commands = [
    put,
    ...readCommands,
    get,
    status,
    mcp,
    init,
    who,
    start,
    bucket,
    reindex,
    reconcile,
    save,
    recover,
    enroll,
    remove,
  ] as const
  const root = Command.make("ratbox", {}, () =>
    print({
      description: "Private, immutable file revisions for agents.",
      version,
      commands: commands.map(({ name, description }) => ({ name, description })),
    }),
  ).pipe(
    Command.withDescription("Private file handoffs for agents. Set RATBOX_CONFIG or use --config PATH."),
    Command.withSubcommands(commands),
  )
  if (readCommands.some((c) => c.name === args[0])) {
    if (args.includes("--help") || args.includes("-h") || args.includes("--version"))
      return yield* Command.runWith(
        readCommand,
        versionInfo,
      )(args).pipe(
        Effect.provide(Domain.protocolHttp("http://127.0.0.1/v1/rpc")),
        Effect.provide(FetchHttpClient.layer),
      )
    const agent = yield* client
    const base = yield* Console.Console
    return yield* Command.runWith(
      readCommand,
      versionInfo,
    )(args).pipe(
      Effect.provideService(Console.Console, domainOutput(invoked(), base)),
      Effect.provide(Domain.protocolHttp(agent.rpcUrl)),
      Effect.provide(agent.http),
    )
  }
  return yield* Command.runWith(root, versionInfo)(args)
})
program.pipe(
  Effect.provide(NodeServices.layer),
  Effect.provideService(Logger.LogToStderr, true),
  Effect.provideService(CliOutput.Presenter, presenter),
  Effect.scoped,
  Effect.catchCause((cause) =>
    Effect.sync(() => {
      if (Cause.hasInterruptsOnly(cause)) return
      const error = Option.getOrUndefined(Cause.findErrorOption(cause))
      console.error(JSON.stringify(errorOutput(invoked(), error)))
      process.exitCode = 1
    }),
  ),
  NodeRuntime.runMain,
)
