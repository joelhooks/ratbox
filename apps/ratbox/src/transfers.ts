import type { DatabaseSync } from "node:sqlite"
import {
  DriveFile,
  Hash,
  type Intent,
  partCount,
  partLength,
  Publish,
  Receipt,
  Reservation,
  Reserve,
  splitRef,
  StartMultipart,
  Upload,
} from "@ratbox/domain"
import { Clock, Effect, RcMap, Schema, Semaphore } from "effect"
import { revision } from "./database.ts"
import { asFailure, fail, invalid, unavailable } from "./errors.ts"
import { digest, type Objects } from "./objects.ts"

export const Ticket = Schema.Struct({
  ticket: Hash,
  parts: Schema.Array(Schema.Int),
  complete: Schema.Boolean,
  saved: Schema.NullOr(Receipt),
})
const io = <A>(tryRun: () => Promise<A>) => Effect.tryPromise({ try: tryRun, catch: asFailure })
const stale = (head: number) =>
  fail("StaleRevision", "File head is revision " + head + ". Inspect it before choosing to replace it.")
const conflict = () => fail("RequestConflict", "This request ID already belongs to a different upload.")
const fingerprint = (...values: readonly unknown[]) => digest(JSON.stringify(values))

export const makeTransfers = Effect.fn("Ratbox.transfers")(function* (
  db: DatabaseSync,
  objects: Objects,
  requireWrite: (actor: string) => void,
) {
  const uploads = yield* Upload
  const files = yield* DriveFile
  const locks = yield* RcMap.make({ lookup: (_id: string) => Semaphore.make(1) })
  const withUpload = <A, E>(id: string, effect: Effect.Effect<A, E>) =>
    Effect.scoped(RcMap.get(locks, id).pipe(Effect.flatMap((lock) => lock.withPermits(1)(effect))))
  const owned = Effect.fn("Ratbox.ownedUpload")(function* (actor: string, id: string) {
    const { reservation, uploadId } = yield* uploads.get(id)
    if (!reservation || reservation.actor !== actor) return yield* unavailable()
    return { reservation, uploadId }
  })
  const published = Effect.fn("Ratbox.published")(function* (r: Reservation) {
    const saved = revision(db, r.fileId + "@" + (r.base + 1))
    if (saved?.key === r.key) return saved.receipt
    const { head } = yield* files.get(r.fileId)
    if (head !== r.base) return yield* stale(head)
    return null
  })
  const parts = (id: string) =>
    db.prepare("SELECT part,sha,etag FROM parts WHERE upload=? ORDER BY part LIMIT 10000").all(id)
  const reserve = Effect.fn("Ratbox.reserve")(function* (actor: string, intent: Intent) {
    const ticket = fingerprint("upload", actor, intent.requestId)
    const target = intent.replace
      ? splitRef(intent.replace)
      : { id: "rb_" + fingerprint("new", ticket).slice(0, 32), rev: 0 }
    const hash = fingerprint(
      intent.space,
      intent.name,
      intent.mediaType,
      intent.bytes,
      intent.sha256,
      intent.replace,
      intent.from,
    )
    const proposed: Reservation = {
      actor,
      intent,
      fingerprint: hash,
      fileId: target.id,
      base: target.rev,
      key: ticket,
    }
    return yield* withUpload(
      ticket,
      Effect.gen(function* () {
        for (const source of new Set([...intent.from, ...(intent.replace ? [intent.replace] : [])])) {
          if (!revision(db, source)) return yield* unavailable()
        }
        const accepted = yield* uploads
          .send(ticket, new Reserve({ reservation: proposed }), {
            commandId: fingerprint("reserve", ticket, hash),
          })
          .pipe(Effect.mapError(conflict))
        const r = accepted.reply.reservation
        if (r.fingerprint !== hash) return yield* conflict()
        const saved = yield* published(r)
        if (saved) return { ticket, parts: [], complete: true, saved }
        const complete = yield* io(() => objects.exists(ticket))
        if (!complete) {
          const multipart = partCount(intent.bytes) > 1
          const previous = (yield* uploads.get(ticket)).uploadId
          if (!multipart || previous === null || !(yield* io(() => objects.active(ticket, previous)))) {
            db.prepare("DELETE FROM parts WHERE upload=?").run(ticket)
            if (multipart) {
              const uploadId = yield* io(() => objects.begin(ticket))
              yield* uploads
                .send(ticket, new StartMultipart({ uploadId, previous }), {
                  commandId: fingerprint("start", ticket, uploadId),
                })
                .pipe(Effect.mapError(conflict))
            }
          }
        }
        return { ticket, complete, parts: parts(ticket).map((row) => Number(row.part)), saved }
      }),
    )
  })
  const part = Effect.fn("Ratbox.part")(function* (actor: string, ticket: string, n: number, body: Buffer) {
    return yield* withUpload(
      ticket,
      Effect.gen(function* () {
        const { reservation: r, uploadId } = yield* owned(actor, ticket)
        if (n < 1 || n > partCount(r.intent.bytes) || partLength(r.intent.bytes, n) !== body.length)
          return yield* invalid()
        if (yield* published(r)) return { part: n }
        const sha = digest(body)
        const previous = db.prepare("SELECT sha FROM parts WHERE upload=? AND part=?").get(ticket, n)
        if (previous) {
          if (previous.sha !== sha) return yield* conflict()
          return { part: n }
        }
        if (partCount(r.intent.bytes) > 1 && !uploadId)
          return yield* fail("Incomplete", "Resume the reservation first.")
        if (!uploadId && sha !== r.intent.sha256)
          return yield* fail("Integrity", "The body did not match the reserved SHA-256.")
        const etag = yield* io(() => objects.part(ticket, uploadId, n, body))
        db.prepare("INSERT INTO parts VALUES(?,?,?,?)").run(ticket, n, sha, etag)
        return { part: n }
      }),
    )
  })
  const finish = Effect.fn("Ratbox.finish")(function* (actor: string, ticket: string) {
    return yield* withUpload(
      ticket,
      Effect.gen(function* () {
        const { reservation: r, uploadId } = yield* owned(actor, ticket)
        const existing = yield* published(r)
        if (existing) return existing
        if (!(yield* io(() => objects.exists(ticket)))) {
          const rows = parts(ticket)
          if (!uploadId || rows.length !== partCount(r.intent.bytes))
            return yield* fail("Incomplete", "Resume the upload with its original request ID.")
          yield* io(() =>
            objects.complete(
              ticket,
              uploadId,
              rows.map((row) => String(row.etag)),
            ),
          )
        }
        yield* io(() => objects.verify(r))
        const { name, mediaType, bytes, sha256, space, from } = r.intent
        const receipt: Receipt = {
          ref: r.fileId + "@" + (r.base + 1),
          createdAt: yield* Clock.currentTimeMillis,
          name,
          actor,
          mediaType,
          bytes,
          sha256,
          space,
          from,
        }
        yield* Effect.try({ try: () => requireWrite(actor), catch: asFailure })
        const result = yield* files
          .send(r.fileId, new Publish({ base: r.base, key: r.key, receipt }), {
            commandId: fingerprint("publish", ticket, r.fingerprint),
          })
          .pipe(Effect.mapError((error) => (error._tag === "StaleRevision" ? stale(error.head) : invalid())))
        db.prepare("DELETE FROM parts WHERE upload=?").run(ticket)
        return result.reply.receipt
      }),
    )
  })
  return { reserve, part, finish }
})
export type Transfers = Effect.Success<ReturnType<typeof makeTransfers>>
