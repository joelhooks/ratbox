import { Context, Effect, Layer, Schema } from "effect"
import type { Receipt } from "@ratbox/domain"
import { Database, isPurged, revision, transaction, workload } from "./database.ts"

interface SavedPart {
  readonly part: number
  readonly sha: string
  readonly tag: string
}

// Only resumption state belongs here. The domain owns publication, replay and conflicts.
export class Journal extends Context.Service<
  Journal,
  {
    readonly revision: (
      ref: string,
    ) => Effect.Effect<{ readonly key: string; readonly receipt: Receipt } | undefined>
    readonly purged: (ref: string) => Effect.Effect<boolean>
    readonly retired: (ticket: string) => Effect.Effect<boolean>
    readonly workload: () => Effect.Effect<{
      readonly revisions: number
      readonly pending: number
      readonly failed: number
    }>
    readonly session: (key: string, id: string) => Effect.Effect<string | undefined>
    readonly start: (key: string, id: string, remote: string) => Effect.Effect<void>
    readonly recorded: (key: string, n: number) => Effect.Effect<string | undefined>
    readonly parts: (key: string) => Effect.Effect<readonly SavedPart[]>
    readonly record: (key: string, part: SavedPart) => Effect.Effect<void>
    readonly clear: (key: string) => Effect.Effect<void>
  }
>()("Ratbox/Journal") {}

const partRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      part: Schema.Int,
      sha: Schema.String,
      tag: Schema.String,
    }),
  ),
)
export const journalLayer = Layer.effect(
  Journal,
  Effect.gen(function* () {
    const db = yield* Database
    const clear = (key: string) => {
      db.prepare("DELETE FROM parts WHERE upload=?").run(key)
      db.prepare("DELETE FROM sessions WHERE upload=?").run(key)
    }
    return Journal.of({
      revision: Effect.fn("Journal.revision")((ref) => Effect.sync(() => revision(db, ref))),
      purged: (ref) => Effect.sync(() => isPurged(db, ref)),
      retired: (ticket) =>
        Effect.sync(() => !!db.prepare("SELECT 1 FROM tombstones WHERE ticket=?").get(ticket)),
      workload: Effect.fn("Journal.workload")(() => Effect.sync(() => workload(db))),
      session: Effect.fn("Journal.session")((key, id) =>
        Effect.sync(() => {
          const row = db.prepare("SELECT remote FROM sessions WHERE upload=? AND session=?").get(key, id)
          return row ? Schema.decodeUnknownSync(Schema.NonEmptyString)(row.remote) : undefined
        }),
      ),
      start: Effect.fn("Journal.start")((key, id, remote) =>
        Effect.sync(() =>
          transaction(db, () => {
            clear(key)
            db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(key, id, remote)
          }),
        ),
      ),
      recorded: Effect.fn("Journal.recorded")((key, n) =>
        Effect.sync(() => {
          const row = db.prepare("SELECT sha FROM parts WHERE upload=? AND part=?").get(key, n)
          return row ? Schema.decodeUnknownSync(Schema.NonEmptyString)(row.sha) : undefined
        }),
      ),
      parts: Effect.fn("Journal.parts")((key) =>
        Effect.sync(() =>
          partRows(
            db
              .prepare("SELECT part,sha,etag AS tag FROM parts WHERE upload=? ORDER BY part LIMIT 10000")
              .all(key),
          ),
        ),
      ),
      record: Effect.fn("Journal.record")((key, { part, sha, tag }) =>
        Effect.sync(() => {
          db.prepare("INSERT INTO parts VALUES(?,?,?,?)").run(key, part, sha, tag)
        }),
      ),
      clear: Effect.fn("Journal.clear")((key) => Effect.sync(() => transaction(db, () => clear(key)))),
    })
  }),
)
