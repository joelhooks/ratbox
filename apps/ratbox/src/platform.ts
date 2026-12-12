import type { DatabaseSync } from "node:sqlite"
import * as P from "@alchemy.run/domain/Platform"
import { Clock, Context, Effect, Layer, Schema, Semaphore, Stream } from "effect"
import { Database, transaction } from "./database.ts"

const unsupported = () => Effect.die(new Error("Unsupported operation on the Ratbox SQLite host"))
const Json = Schema.fromJsonString(Schema.Unknown)
const readJson = Schema.decodeUnknownSync(Json)
const response = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      _tag: Schema.Literal("Accepted"),
      receipt: Schema.Struct({
        stream: Schema.String,
        version: Schema.Int,
        events: Schema.Array(Schema.Unknown),
        reply: Schema.Unknown,
      }),
    }),
  ),
)

function aggregate(db: DatabaseSync, kit: P.AggregateKit, lock: Semaphore.Semaphore): P.AggregateStore {
  const kind = kit.name
  const read = (id: string) => {
    const row = db.prepare("SELECT version,state FROM heads WHERE kind=? AND id=?").get(kind, id)
    if (!row) return { version: 0, state: null }
    return { version: Schema.decodeUnknownSync(Schema.Int)(row.version), state: readJson(row.state) }
  }
  const send: P.AggregateStore["send"] = Effect.fn("Storage.commit")(function* (id, command, meta) {
    const previous = db
      .prepare("SELECT response FROM receipts WHERE kind=? AND id=? AND command=?")
      .get(kind, id, meta.commandId)
    if (previous) return response(previous.response)
    const current = read(id)
    const result = yield* kit.handle({
      id,
      ...current,
      command,
      ...meta,
      now: yield* Clock.currentTimeMillis,
    })
    if (result._tag === "Rejected") return result
    const accepted: P.SendResult = {
      _tag: "Accepted",
      receipt: {
        stream: kind + "/" + id,
        version: result.version,
        events: result.events.map((e) => e.event),
        reply: result.reply,
      },
    }
    return transaction(db, () => {
      if (read(id).version !== current.version) throw new Error("Unexpected concurrent database writer")
      db.prepare(
        "INSERT INTO heads VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET version=excluded.version,state=excluded.state",
      ).run(kind, id, result.version, JSON.stringify(result.state))
      for (const { envelope, event } of result.events) {
        db.prepare("INSERT INTO events(kind,id,seq,event,envelope) VALUES (?,?,?,?,?)").run(
          kind,
          id,
          envelope.seq,
          JSON.stringify(event),
          JSON.stringify(envelope),
        )
      }
      for (const item of result.deliveries) {
        if (item.target.kind !== "projection" || item.target.name !== "Index")
          throw new Error("Unexpected Ratbox consumer")
        db.prepare("INSERT INTO deliveries(source,seq,payload) VALUES(?,?,?)").run(
          item.source,
          item.seq,
          JSON.stringify(item),
        )
      }
      db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(
        kind,
        id,
        meta.commandId,
        JSON.stringify(accepted),
      )
      return accepted
    })
  }, lock.withPermits(1))
  return {
    send,
    state: (id) => Effect.sync(() => read(id)),
    schedule: unsupported,
    unschedule: unsupported,
    changes: () => Stream.fromEffect(unsupported()),
    tail: () => Stream.fromEffect(unsupported()),
  }
}

const delivery = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      target: Schema.Struct({ kind: Schema.Literal("projection"), name: Schema.Literal("Index") }),
      key: Schema.String,
      source: Schema.String,
      seq: Schema.Int,
      origin: Schema.String,
      tag: Schema.String,
      event: Schema.Unknown,
      envelope: P.EnvelopeJson,
    }),
  ),
)

export class ProjectionQueue extends Context.Service<
  ProjectionQueue,
  {
    readonly processOne: () => Effect.Effect<boolean>
  }
>()("Ratbox/ProjectionQueue") {}

// The registration callbacks and the delivery queue must share this exact host.
export const sqlitePlatformLayer = Layer.effectContext(
  Effect.gen(function* () {
    const db = yield* Database
    const writer = yield* Semaphore.make(1)
    const consumer = yield* Semaphore.make(1)
    let index: P.ProjectionKit | undefined
    const host: P.ModelHost = {
      aggregate: (_def, kit) => Effect.succeed(aggregate(db, kit, writer)),
      projection: (_def, kit) =>
        Effect.sync(() => {
          if (kit.name !== "Index") throw new Error("Unexpected projection")
          index = kit
          return {
            receive: unsupported,
            checkpoints: (key) =>
              Effect.sync(() => {
                const source = "DriveFile/" + key
                const row = db
                  .prepare("SELECT max(seq) AS seq FROM deliveries WHERE source=? AND done=1")
                  .get(source)
                return { [source]: Number(row?.seq ?? 0) }
              }),
          }
        }),
      view: unsupported,
      stream: unsupported,
      policy: unsupported,
    }
    const platform = P.Platform.of({
      model: (def) =>
        def.modelName === "Ratbox" && def.sagas.length === 0 ? Effect.succeed(host) : unsupported(),
    })
    const processOne = Effect.fn("Storage.project")(function* () {
      if (!index) return yield* unsupported()
      const now = yield* Clock.currentTimeMillis
      const row = db
        .prepare(
          "SELECT position,payload,attempts FROM deliveries WHERE done=0 AND retry_at<=? ORDER BY position LIMIT 1",
        )
        .get(now)
      if (!row) return false
      const item = delivery(row.payload)
      const position = Number(row.position)
      yield* index.run(item.key, [{ delivery: item, position: item.seq, at: item.envelope.at }])
      const pending =
        db.prepare("SELECT status FROM indexed WHERE ref=?").get(item.key + "@" + item.seq)?.status ===
        "pending"
      if (pending) {
        const retryAt = now + Math.min(300000, 15000 * 2 ** Number(row.attempts))
        db.prepare("UPDATE deliveries SET attempts=attempts+1,retry_at=? WHERE position=?").run(
          retryAt,
          position,
        )
      } else db.prepare("UPDATE deliveries SET done=1 WHERE position=?").run(position)
      return true
    }, consumer.withPermits(1))
    return Context.make(P.Platform, platform).pipe(Context.add(ProjectionQueue, { processOne }))
  }),
)
