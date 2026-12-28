import metadata from "../package.json" with { type: "json" }
import { realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import * as Domain from "@alchemy.run/domain"
import * as DomainCli from "@alchemy.run/domain/Cli"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { AgentApi, exposed, Hash, Ref } from "@ratbox/domain"
import { Cause, Config, Console, Effect, Layer, Logger, Option } from "effect"
import { Argument, CliOutput, Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { AgentClient, clientLayer, GetInput, PutInput } from "./client.ts"
import { ClientConfig, createClient, loadFile, loadServer, publicGrant, type ServerConfig } from "./config.ts"
import { Database, databaseLayer, rebuild } from "./database.ts"
import { grant, revoke } from "./enrollment.ts"
import { asFailure, decode, fail, invalid, type Failure } from "./errors.ts"
import { domainOutput, errorOutput, presenter, printResult } from "./output.ts"
import { mcpLayer } from "./mcp.ts"
import { objectStoreLayer } from "./objects.ts"
import { ObjectStore } from "./storage/contract.ts"
import { adapterNames, examples } from "./storage/config.ts"
import { audit, snapshot, restore } from "./maintenance.ts"
import { serve } from "./server.ts"
import { purge, reasons } from "./purge.ts"

process.umask(0o077)
const { version } = metadata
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
  const client = (root?: string) =>
    Layer.unwrap(Effect.map(credentials, (value) => clientLayer(value, root))).pipe(
      Layer.provide(FetchHttpClient.layer),
    )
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
    AgentClient.use((agent) => agent.status()).pipe(Effect.provide(client()), Effect.flatMap(print)),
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
      yield* AgentClient.use((agent) => agent.put(values)).pipe(
        Effect.provide(client()),
        Effect.flatMap(print),
      )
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
      yield* AgentClient.use((agent) => agent.get(values, input.overwrite)).pipe(
        Effect.provide(client()),
        Effect.flatMap(print),
      )
    }),
  ).pipe(
    Command.withDescription(
      "Fetch and verify the exact revision. Preserves existing destinations unless --overwrite is set.",
    ),
  )
  const mcp = Command.make(
    "mcp",
    {
      root: Flag.String("root").pipe(Flag.withDefault(process.cwd())),
      codeMode: Flag.Boolean("code-mode").pipe(
        Flag.withDefault(false),
        Flag.withDescription(
          "Expose only search and execute for read-only Find and Inspect. Ignores --root.",
        ),
      ),
    },
    Effect.fn("Cli.mcp")(function* (input) {
      if (input.codeMode) {
        const { codeModeLayer } = yield* Effect.promise(() => import("./code-mode.ts"))
        return yield* Layer.launch(codeModeLayer.pipe(Layer.provide(client())))
      }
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
      return yield* Layer.launch(mcpLayer.pipe(Layer.provide(client(root))))
    }),
  ).pipe(
    Command.withDescription(
      "Serve four tools on stdio with transfers under --root, or use --code-mode for read-only queries.",
    ),
  )
  const start = Command.make("serve", {}, () => server.pipe(Effect.flatMap(serve))).pipe(
    Command.withDescription("Serve Ratbox on loopback using a private server configuration."),
  )
  const adapters = Command.make("adapters", {}, () =>
    print({
      adapters: adapterNames,
      examples,
      migration: "Use snapshot and restore with a fresh database and empty store.",
    }),
  ).pipe(
    Command.withDescription(
      "Show supported storage adapters and example store settings. Requires no configuration.",
    ),
  )
  const operator = <A>(run: (config: ServerConfig) => Effect.Effect<A, Failure, ObjectStore>) =>
    server.pipe(
      Effect.flatMap((config) => run(config).pipe(Effect.provide(objectStoreLayer(config.store)))),
      Effect.flatMap(print),
    )
  const initialize = Command.make("init-store", {}, () =>
    operator(() =>
      Effect.gen(function* () {
        const store = yield* ObjectStore
        yield* store.initialize()
        return { ready: true, adapter: store.name }
      }),
    ),
  ).pipe(
    Command.withDescription(
      "Prepare a private directory or SeaweedFS bucket, or check an existing cloud bucket.",
    ),
  )
  const reconcile = Command.make(
    "audit",
    { verify: Flag.Boolean("verify").pipe(Flag.withDefault(false)) },
    ({ verify }) => operator((config) => audit(config, verify)),
  ).pipe(
    Command.withDescription(
      "Report missing, unpublished and unknown objects. --verify reads all committed bytes.",
    ),
  )
  const erase = Command.make(
    "purge",
    { ref: Argument.String("ref"), reason: Flag.Literals("reason", reasons).pipe(Flag.optional) },
    ({ ref, reason }) =>
      operator((config) =>
        attempt(() => decode(Ref, ref)).pipe(
          Effect.flatMap((pinned) => purge(config, pinned, Option.getOrNull(reason))),
        ),
      ),
  ).pipe(Command.withDescription("Permanently remove one pinned revision. Stop the service first."))
  const save = Command.make("snapshot", { to: Flag.String("to") }, ({ to }) =>
    operator((config) => snapshot(config, resolve(to))),
  ).pipe(
    Command.withDescription(
      "Save verified originals and a consistent database snapshot into a new private directory.",
    ),
  )
  const recover = Command.make(
    "restore",
    { from: Flag.String("from"), manifest: Flag.String("manifest") },
    ({ from, manifest }) =>
      operator((config) =>
        attempt(() => decode(Hash, manifest)).pipe(
          Effect.flatMap((expected) => restore(config, resolve(from), expected)),
        ),
      ),
  ).pipe(
    Command.withDescription(
      "Restore a trusted snapshot to a new database and empty store. Requires the manifest SHA-256.",
    ),
  )
  const reindex = Command.make("reindex", {}, () =>
    operator((config) =>
      attempt(() => realpathSync(config.database)).pipe(
        Effect.flatMap((path) =>
          Database.use((db) =>
            attempt(() => {
              rebuild(db)
              return { queued: db.prepare("SELECT count(*) AS n FROM deliveries").get()?.n }
            }),
          ).pipe(Effect.provide(databaseLayer(path))),
        ),
      ),
    ),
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
    adapters,
    initialize,
    reindex,
    erase,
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
        Effect.provide(
          Domain.protocolHttp("http://127.0.0.1/v1/rpc").pipe(Layer.provide(FetchHttpClient.layer)),
        ),
      )
    const protocol = Layer.unwrap(
      Effect.map(AgentClient, (agent) => Domain.protocolHttp(agent.rpcUrl).pipe(Layer.provide(agent.http))),
    ).pipe(Layer.provide(client()))
    const base = yield* Console.Console
    return yield* Command.runWith(
      readCommand,
      versionInfo,
    )(args).pipe(
      Effect.provideService(Console.Console, domainOutput(invoked(), base)),
      Effect.provide(protocol),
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
