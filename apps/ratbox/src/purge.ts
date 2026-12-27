import { userInfo } from "node:os"
import type { DatabaseSync } from "node:sqlite"
import { Hash, splitRef } from "@ratbox/domain"
import { Clock, Effect, Schema } from "effect"
import type { ServerConfig } from "./config.ts"
import { Database, databaseLayer, revision, transaction } from "./database.ts"
import { fail, Failure, unavailable } from "./errors.ts"
import { ObjectStore } from "./storage/contract.ts"

export const reasons = ["mistake", "request", "policy"] as const
const Tombstone = Schema.Struct({
  ticket: Hash,
  stamp: Schema.Int,
  operator: Schema.NonEmptyString,
  reason: Schema.NullOr(Schema.Literals(reasons)),
  state: Schema.Literals(["pending", "complete"]),
})
type Reason = typeof Tombstone.Type.reason
const decode = Schema.decodeUnknownSync(Tombstone)
const conflict = () =>
  fail("Integrity", "Cannot establish exclusive ownership of this object. Check the ledger before retrying.")

function retire(db: DatabaseSync, ref: string, stamp: number, reason: Reason) {
  const previous = db.prepare("SELECT * FROM tombstones WHERE ref=?").get(ref)
  if (previous) return decode(previous)
  const entry = revision(db, ref)
  if (!entry) throw unavailable()
  const { key: ticket, position } = entry
  const { id, rev } = splitRef(ref)
  // Tickets identify an actor/request pair, not a content digest. Check both
  // the reservation and the publication before unlinking an immutable key.
  const owner = db
    .prepare(`SELECT 1 FROM heads WHERE kind='Upload' AND id=?
    AND json_extract(state,'$.reservation.key')=? AND json_extract(state,'$.reservation.fileId')=?
    AND json_extract(state,'$.reservation.base')=?`)
    .get(ticket, ticket, id, rev - 1)
  const shared = db
    .prepare(`SELECT 1 FROM events WHERE kind='DriveFile'
    AND position<>? AND json_extract(event,'$.key')=?`)
    .get(position, ticket)
  if (!owner || shared) throw conflict()
  const record = decode({ ticket, stamp, operator: userInfo().username, reason, state: "pending" })
  return transaction(db, () => {
    db.prepare("INSERT INTO tombstones VALUES(?,?,?,?,?,'pending')").run(
      ref,
      ticket,
      stamp,
      record.operator,
      reason,
    )
    db.prepare("DELETE FROM deliveries WHERE source=? AND seq=?").run("DriveFile/" + id, rev)
    db.prepare("DELETE FROM docs WHERE rowid BETWEEN ? AND ?").run(position * 1024, position * 1024 + 1023)
    // FTS5 deletions leave old terms in segments. Rebuild from surviving rows.
    db.exec("INSERT INTO docs(docs) VALUES('rebuild')")
    db.prepare("DELETE FROM indexed WHERE position=?").run(position) // cascades to inputs
    db.prepare("DELETE FROM events WHERE position=?").run(position)
    db.prepare(`DELETE FROM receipts WHERE kind='DriveFile' AND id=?
      AND json_extract(response,'$.receipt.version')=?`).run(id, rev)
    // The Domain host resumes from state + version, not from replay. Preserve
    // the high-water mark even when there is no longer a latest receipt.
    db.prepare(`UPDATE heads SET state=json_set(state,'$.latest',null)
      WHERE kind='DriveFile' AND id=? AND version=?`).run(id, rev)
    db.prepare("DELETE FROM parts WHERE upload=?").run(ticket)
    db.prepare("DELETE FROM sessions WHERE upload=?").run(ticket)
    db.prepare("DELETE FROM receipts WHERE kind='Upload' AND id=?").run(ticket)
    db.prepare("DELETE FROM events WHERE kind='Upload' AND id=?").run(ticket)
    db.prepare("DELETE FROM heads WHERE kind='Upload' AND id=?").run(ticket)
    return record
  })
}

function truncate(db: DatabaseSync) {
  const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()
  if (result?.busy !== 0 || result.log !== 0) throw new Error("Incomplete checkpoint")
}
const ledgerFailure = () =>
  fail(
    "PurgeIncomplete",
    "The ledger copy may still be present. Close all readers, check free space and rerun purge with the same ref.",
  )

export const purge = (config: ServerConfig, ref: string, reason: Reason) =>
  Effect.gen(function* () {
    const db = yield* Database
    const store = yield* ObjectStore
    const now = yield* Clock.currentTimeMillis
    const { ticket, state, ...record } = yield* Effect.try({
      try: () => retire(db, ref, now, reason),
      catch: (cause) => (Schema.is(Failure)(cause) ? cause : ledgerFailure()),
    })
    if (state === "pending") {
      yield* Effect.try({
        try: () => {
          db.exec("VACUUM")
          truncate(db)
        },
        catch: ledgerFailure,
      })
    }
    // A volume restore can bring back bytes without changing the ledger.
    yield* store
      .remove(ticket)
      .pipe(
        Effect.mapError((error) =>
          fail(
            "PurgeIncomplete",
            "Revision blocked. Treat stored bytes and multipart uploads as still present. " +
              error.detail +
              " Rerun purge with the same ref.",
          ),
        ),
      )
    if (state === "pending") {
      yield* Effect.try({
        try: () => db.prepare("UPDATE tombstones SET state='complete' WHERE ref=?").run(ref),
        catch: () =>
          fail("PurgeIncomplete", "Bytes removed. Rerun purge with the same ref to finish the ledger."),
      })
    }
    yield* Effect.try({ try: () => truncate(db), catch: ledgerFailure })
    return {
      ref,
      ...record,
      status: state === "complete" ? "already-purged" : "purged",
      warning:
        "Older snapshots and backups can restore this revision. Retire affected copies. Files already downloaded are not recalled.",
    }
  }).pipe(Effect.provide(databaseLayer(config.database, "exclusive")))
