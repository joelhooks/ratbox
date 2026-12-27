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
import { Clock, Context, Effect, Layer, RcMap, Schema, Semaphore } from "effect"
import { SecureRandom } from "effect/crypto/SecureRandom"
import { Journal } from "./journal.ts"
import { Access } from "./auth.ts"
import { fail, invalid, purged, unavailable } from "./errors.ts"
import { digest, ObjectStore } from "./storage/contract.ts"

export const Ticket = Schema.Struct({
  ticket: Hash,
  parts: Schema.Array(Schema.Int),
  complete: Schema.Boolean,
  saved: Schema.NullOr(Receipt),
})
const stale = (head: number) =>
  fail("StaleRevision", "File head is revision " + head + ". Inspect it before choosing to replace it.")
const conflict = () => fail("RequestConflict", "This request ID already belongs to a different upload.")
const fingerprint = (...values: readonly unknown[]) => digest(JSON.stringify(values))

const makeTransfers = Effect.gen(function* () {
  const objects = yield* ObjectStore
  const journal = yield* Journal
  const access = yield* Access
  const random = yield* SecureRandom
  const uploads = yield* Upload
  const files = yield* DriveFile
  const locks = yield* RcMap.make({ lookup: (_id: string) => Semaphore.make(1) })
  const withUpload = <A, E>(id: string, effect: Effect.Effect<A, E>) =>
    Effect.scoped(RcMap.get(locks, id).pipe(Effect.flatMap((lock) => lock.withPermits(1)(effect))))
  const owned = Effect.fn("Ratbox.ownedUpload")(function* (actor: string, id: string) {
    const { reservation, uploadId } = yield* uploads.get(id)
    if (!reservation || reservation.actor !== actor) return yield* unavailable()
    return { reservation, session: uploadId }
  })
  const published = Effect.fn("Ratbox.published")(function* (r: Reservation) {
    const saved = yield* journal.revision(r.fileId + "@" + (r.base + 1))
    if (saved?.key === r.key) return saved.receipt
    const { head } = yield* files.get(r.fileId)
    if (head !== r.base) return yield* stale(head)
    return null
  })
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
        // Block the actor/request pair before Reserve can persist even a changed intent.
        if (yield* journal.retired(ticket)) return yield* purged()
        for (const source of new Set([...intent.from, ...(intent.replace ? [intent.replace] : [])])) {
          if (!(yield* journal.revision(source)) && !(yield* journal.purged(source)))
            return yield* unavailable()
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
        const complete = yield* objects.exists(ticket)
        if (!complete) {
          if (partCount(intent.bytes) === 1) {
            yield* journal.clear(ticket)
          } else {
            const previous = (yield* uploads.get(ticket)).uploadId
            const remote = previous === null ? undefined : yield* journal.session(ticket, previous)
            if (!remote || !(yield* objects.active(ticket, remote))) {
              const handle = yield* objects.begin(ticket)
              const uploadId = yield* random.uuidV4()
              yield* uploads
                .send(ticket, new StartMultipart({ uploadId, previous }), {
                  commandId: fingerprint("start", ticket, uploadId),
                })
                .pipe(Effect.mapError(conflict))
              yield* journal.start(ticket, uploadId, handle)
            }
          }
        }
        return { ticket, complete, parts: (yield* journal.parts(ticket)).map((row) => row.part), saved }
      }),
    )
  })
  const part = Effect.fn("Ratbox.part")(function* (actor: string, ticket: string, n: number, body: Buffer) {
    return yield* withUpload(
      ticket,
      Effect.gen(function* () {
        const { reservation: r, session } = yield* owned(actor, ticket)
        if (n < 1 || n > partCount(r.intent.bytes) || partLength(r.intent.bytes, n) !== body.length)
          return yield* invalid()
        if (yield* published(r)) return { part: n }
        const sha = digest(body)
        const previous = yield* journal.recorded(ticket, n)
        if (previous) {
          if (previous !== sha) return yield* conflict()
          return { part: n }
        }
        const uploadId = session ? ((yield* journal.session(ticket, session)) ?? null) : null
        if (partCount(r.intent.bytes) > 1 && !uploadId)
          return yield* fail("Incomplete", "Resume the reservation first.")
        if (!uploadId && sha !== r.intent.sha256)
          return yield* fail("Integrity", "The body did not match the reserved SHA-256.")
        const tag = yield* objects.part(ticket, uploadId, n, body)
        yield* journal.record(ticket, { part: n, sha, tag })
        return { part: n }
      }),
    )
  })
  const finish = Effect.fn("Ratbox.finish")(function* (actor: string, ticket: string) {
    return yield* withUpload(
      ticket,
      Effect.gen(function* () {
        const { reservation: r, session } = yield* owned(actor, ticket)
        const existing = yield* published(r)
        if (existing) return existing
        if (!(yield* objects.exists(ticket))) {
          const uploadId = session ? yield* journal.session(ticket, session) : undefined
          const rows = yield* journal.parts(ticket)
          if (!uploadId || rows.length !== partCount(r.intent.bytes))
            return yield* fail("Incomplete", "Resume the upload with its original request ID.")
          yield* objects.complete(
            ticket,
            uploadId,
            rows.map((row) => row.tag),
          )
        }
        yield* objects.verify(r)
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
        yield* access.requireWrite(actor)
        const result = yield* files
          .send(r.fileId, new Publish({ base: r.base, key: r.key, receipt }), {
            commandId: fingerprint("publish", ticket, r.fingerprint),
          })
          .pipe(Effect.mapError((error) => (error._tag === "StaleRevision" ? stale(error.head) : invalid())))
        yield* journal.clear(ticket)
        return result.reply.receipt
      }),
    )
  })
  return { reserve, part, finish }
})
export class Transfers extends Context.Service<Transfers, Effect.Success<typeof makeTransfers>>()(
  "Ratbox/Transfers",
) {}
export const transfersLayer = Layer.effect(Transfers, makeTransfers)
