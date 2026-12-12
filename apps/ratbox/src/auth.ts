import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { importSigning } from "@rat-king/mailbox-client"
import {
  authenticateClaims,
  ReplayAuthority,
  ServiceAuthFailure,
  serviceToken,
  staticResolver,
} from "@rat-king/mailbox-client/auth"
import { Clock, Context, Effect, Layer } from "effect"
import { type ClientConfig, Grants, loadFile, type ServerConfig } from "./config.ts"
import { Database } from "./database.ts"
import { type Failure, fail, asFailure } from "./errors.ts"

export type Operation = "read" | "reserve" | "part" | "finish" | "download"
const nsid = (operation: Operation) => "app.ratbox." + operation
const audience = (endpoint: string) => {
  const url = new URL(endpoint)
  return "did:web:" + url.host.replaceAll(":", "%3A") + (url.pathname === "/" ? "" : ":ratbox") + "#ratbox"
}

export const signer = Effect.fn("Ratbox.signer")(function* (config: ClientConfig) {
  const key = yield* importSigning(config.identity).pipe(
    Effect.mapError(() => fail("Configuration", "Invalid signing identity.")),
  )
  return Effect.fn("Ratbox.sign")(function* (operation: Operation) {
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000)
    const token = yield* serviceToken(
      {
        iat,
        exp: iat + 55,
        iss: config.identity.did,
        jti: randomUUID(),
        aud: audience(config.endpoint),
        lxm: nsid(operation),
      },
      key,
    ).pipe(Effect.mapError(() => fail("Configuration", "Failed to sign this request.")))
    return { authorization: "Bearer " + token }
  })
})
export type Sign = Effect.Success<ReturnType<typeof signer>>
export function authorizer(db: DatabaseSync, config: Pick<ServerConfig, "grants" | "endpoint">) {
  const load = () => loadFile(Grants, config.grants, false)
  const requireGrant = (actor: string, write: boolean) => {
    const grants = load().filter((g) => g.document.id === actor)
    if (grants.length !== 1 || (write && grants[0]?.access !== "write"))
      throw fail("PermissionDenied", "This identity lacks a current grant for the action.")
  }
  const replay = ReplayAuthority.of({
    consume: (claims, now) =>
      Effect.gen(function* () {
        db.prepare("DELETE FROM seen WHERE until<=?").run(Math.floor(now / 1000))
        const insert = db
          .prepare("INSERT OR IGNORE INTO seen VALUES(?,?,?)")
          .run(claims.iss, claims.jti, claims.exp + 6)
        if (!insert.changes)
          return yield* new ServiceAuthFailure({ status: 401, error: "AuthRequired", response: {} })
      }),
  })
  const authenticate = Effect.fn("Ratbox.authenticate")(function* (
    authorization: string | null,
    operation: Operation,
  ) {
    const docs = yield* Effect.try({ try: () => load().map((grant) => grant.document), catch: asFailure })
    const claims = yield* authenticateClaims({
      audience: audience(config.endpoint),
      nsid: nsid(operation),
      authorization,
      now: yield* Clock.currentTimeMillis,
      skewSeconds: 5,
    }).pipe(
      Effect.provide(staticResolver(docs)),
      Effect.provideService(ReplayAuthority, replay),
      Effect.mapError(() =>
        fail("Unauthorized", "A current Ratbox identity and a fresh signature are required."),
      ),
    )
    yield* Effect.try({
      try: () => requireGrant(claims.iss, operation !== "read" && operation !== "download"),
      catch: () => fail("PermissionDenied", "This action requires an active grant."),
    })
    return claims.iss
  })
  const requireWrite = Effect.fn("Ratbox.requireWrite")((actor: string) =>
    Effect.try({ try: () => requireGrant(actor, true), catch: asFailure }),
  )
  return { authenticate, requireWrite }
}

export class Access extends Context.Service<
  Access,
  {
    readonly authenticate: (
      authorization: string | null,
      operation: Operation,
    ) => Effect.Effect<string, Failure>
    readonly requireWrite: (actor: string) => Effect.Effect<void, Failure>
  }
>()("Ratbox/Access") {}

export const accessLayer = (config: Pick<ServerConfig, "grants" | "endpoint">) =>
  Layer.effect(
    Access,
    Effect.gen(function* () {
      const db = yield* Database
      yield* Effect.try({ try: () => loadFile(Grants, config.grants, false), catch: asFailure })
      return Access.of(authorizer(db, config))
    }),
  )
