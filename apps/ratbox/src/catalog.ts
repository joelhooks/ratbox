import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import {
  Catalog,
  type IndexState,
  IndexUnavailable,
  Inspection,
  NotFound,
  pinnedRef,
  type Published,
  Purged,
  Ref,
  Results,
  type Search,
} from "@ratbox/domain"
import { Effect, Layer, Schema } from "effect"
import { Database, isPurged, revision, transaction } from "./database.ts"
import { Extractor } from "./extract.ts"

const decodeInspect = Schema.decodeUnknownSync(Inspection)
const decodeResults = Schema.decodeUnknownSync(Results)
const decodeRef = Schema.decodeUnknownSync(Ref)
function inspect(db: DatabaseSync, ref: string) {
  const entry = revision(db, ref)
  if (!entry) return undefined
  const status = db.prepare("SELECT status FROM indexed WHERE position=?").get(entry.position)?.status
  return decodeInspect({ ...entry.receipt, index: status ?? "pending" })
}

function search(db: DatabaseSync, input: Search) {
  const limit = input.limit ?? 20
  const where = ["i.position < ?"]
  const args: SQLInputValue[] = [Number(input.cursor ?? Number.MAX_SAFE_INTEGER)]
  const filter = (predicate: string, value: SQLInputValue) => {
    where.push(predicate)
    args.push(value)
  }
  const literal = input.query?.trim()
  let phrase: string | undefined
  if (literal) {
    if (Schema.decodeUnknownOption(Ref)(literal)._tag === "Some") filter("i.ref=?", literal)
    else {
      phrase = '"' + literal.replaceAll('"', '""') + '"'
      filter("i.position IN (SELECT position FROM docs WHERE docs MATCH ?)", phrase)
    }
  }
  if (input.type)
    filter(
      input.type.includes("/") ? "i.media=?" : "i.media GLOB ?",
      input.type.includes("/") ? input.type : input.type + "/*",
    )
  if (input.actor) filter("i.actor=?", input.actor)
  if (input.from) filter("i.position IN (SELECT position FROM inputs WHERE source=?)", input.from)
  if (input.since !== undefined) filter("i.stamp>=?", input.since)
  if (input.before !== undefined) filter("i.stamp<?", input.before)
  const rows = db
    .prepare(
      "SELECT i.ref,i.position FROM indexed i WHERE " +
        where.join(" AND ") +
        " ORDER BY i.position DESC LIMIT ?",
    )
    .all(...args, limit + 1)
  const passage = db.prepare(`SELECT page,snippet(docs,-1,'[',']','…',24) AS snippet FROM docs
    WHERE docs MATCH ? AND rowid BETWEEN ? AND ? ORDER BY rank LIMIT 1`)
  const hits = rows.slice(0, limit).map((row) => {
    const receipt = inspect(db, decodeRef(row.ref))
    if (!receipt) throw new Error("Missing indexed source")
    const start = Number(row.position) * 1024
    const match = phrase ? passage.get(phrase, start, start + 1023) : undefined
    return { ...receipt, page: match?.page ?? null, snippet: String(match?.snippet ?? "").slice(0, 480) }
  })
  const pending = db.prepare("SELECT count(*) AS n FROM deliveries WHERE done=0").get()?.n
  return decodeResults({
    hits,
    next: rows.length > limit ? String(rows[limit - 1]?.position) : null,
    pending,
  })
}

function indexRows(
  db: DatabaseSync,
  event: Published,
  position: number,
  status: IndexState,
  pages: readonly string[],
) {
  const { ref, actor, mediaType, createdAt, from, name } = event.receipt
  const start = position * 1024
  transaction(db, () => {
    db.prepare("DELETE FROM docs WHERE rowid BETWEEN ? AND ?").run(start, start + 1023)
    db.prepare("DELETE FROM indexed WHERE position=?").run(position)
    db.prepare("INSERT INTO indexed VALUES(?,?,?,?,?,?)").run(
      position,
      ref,
      status,
      actor,
      mediaType,
      createdAt,
    )
    for (const source of new Set(from)) db.prepare("INSERT INTO inputs VALUES(?,?)").run(source, position)
    const add = db.prepare("INSERT INTO docs(rowid,name,body,position,page) VALUES(?,?,?,?,?)")
    add.run(start, name, "", position, null)
    pages.forEach((body, i) =>
      add.run(start + i + 1, "", body, position, mediaType === "application/pdf" ? i + 1 : null),
    )
  })
}

export const catalogLayer = (endpoint?: string) =>
  Layer.effect(
    Catalog,
    Effect.gen(function* () {
      const db = yield* Database
      const extractor = yield* Extractor
      return Catalog.of({
        inspect: Effect.fn("Catalog.inspect")(function* (value) {
          const ref = pinnedRef(endpoint, value)
          if (!ref) return yield* new NotFound()
          const entry = yield* Effect.try({
            try: () => inspect(db, ref),
            catch: () => new IndexUnavailable(),
          })
          if (!entry) return yield* isPurged(db, ref) ? new Purged() : new NotFound()
          return entry
        }),
        find: Effect.fn("Catalog.find")(function* (input) {
          return yield* Effect.try({ try: () => search(db, input), catch: () => new IndexUnavailable() })
        }),
        index: Effect.fn("Catalog.index")(function* (event) {
          const entry = revision(db, event.receipt.ref)
          if (!entry || entry.key !== event.key)
            return yield* Effect.die(new Error("Invalid projection source"))
          const result = yield* extractor.extract(event)
          indexRows(db, event, entry.position, result.status, result.pages)
        }),
      })
    }),
  )
