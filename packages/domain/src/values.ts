import { Schema } from "effect"

export const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))
export const FileId = Schema.String.check(Schema.isPattern(/^rb_[a-z0-9]{32}$/u))
export const Ref = Schema.String.check(Schema.isPattern(/^rb_[a-z0-9]{32}@[1-9][0-9]{0,12}$/u))
const isPinned = (value: unknown): boolean => Schema.is(Ref)(value)
export const Locator = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.makeFilter(
    (value) =>
      isPinned(value) ||
      (URL.canParse(value) && Schema.is(Ref)(value.split("/").at(-1))) ||
      "Use a pinned ref or a Ratbox link",
  ),
)
export const InspectInput = Schema.Struct({ ref: Locator })
export function pinnedRef(endpoint: string | undefined, value: string) {
  if (isPinned(value)) return value
  if (!endpoint) return undefined
  const prefix = endpoint + "/v1/files/"
  const ref = value.slice(prefix.length)
  return value.startsWith(prefix) && Schema.is(Ref)(ref) ? ref : undefined
}
export const FileName = Schema.String.check(
  Schema.isPattern(/^[^/\\\p{Cc}]{1,255}$/u),
  Schema.makeFilter((name) => (name !== "." && name !== "..") || "Expected a file name"),
)
export const RequestId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u))
export const Actor = Schema.String.check(Schema.isPattern(/^did:web:[a-zA-Z0-9.:_%~-]{1,300}$/u))
export const MediaType = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][-a-z0-9.+_]{0,80}\/[a-z0-9][-a-z0-9.+_]{0,80}$/u),
)
export const PartBytes = 8 * 1024 * 1024
export const Size = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10000 * PartBytes }))
export const Sources = Schema.Array(Ref).check(Schema.isMaxLength(64))
export const Intent = Schema.Struct({
  requestId: RequestId,
  name: FileName,
  bytes: Size,
  sha256: Hash,
  mediaType: MediaType,
  space: Schema.Literal("shared"),
  from: Sources,
  replace: Schema.NullOr(Ref),
})
export type Intent = typeof Intent.Type
export const Reservation = Schema.Struct({
  actor: Actor,
  intent: Intent,
  fingerprint: Hash,
  fileId: FileId,
  base: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  key: Hash,
})
export type Reservation = typeof Reservation.Type
export const Receipt = Schema.Struct({
  ref: Ref,
  actor: Actor,
  name: FileName,
  mediaType: MediaType,
  bytes: Size,
  sha256: Hash,
  space: Schema.Literal("shared"),
  from: Sources,
  createdAt: Schema.Int,
})
export type Receipt = typeof Receipt.Type
export const IndexState = Schema.Literals(["pending", "metadata", "indexed", "partial", "failed"])
export type IndexState = typeof IndexState.Type
export const Inspection = Schema.Struct({ ...Receipt.fields, index: IndexState })
export type Inspection = typeof Inspection.Type
export const Hit = Schema.Struct({
  ...Inspection.fields,
  snippet: Schema.String,
  page: Schema.NullOr(Schema.Int),
})
export const Results = Schema.Struct({
  hits: Schema.Array(Hit),
  next: Schema.NullOr(Schema.String),
  pending: Schema.Int,
})
export type Results = typeof Results.Type
export const Search = Schema.Struct({
  query: Schema.optionalKey(
    Schema.NonEmptyString.check(
      Schema.isMaxLength(256),
      Schema.makeFilter(
        (value) => (!value.includes("\0") && value.trim() !== "") || "Use non-empty search text",
      ),
    ),
  ),
  type: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._+/-]{0,160}$/u))),
  actor: Schema.optionalKey(Actor),
  from: Schema.optionalKey(Ref),
  before: Schema.optionalKey(Schema.Int),
  since: Schema.optionalKey(Schema.Int),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,14}$/u))),
})
export type Search = typeof Search.Type
export const splitRef = (ref: string) => {
  const at = ref.lastIndexOf("@")
  return { id: ref.slice(0, at), rev: Number(ref.slice(at + 1)) }
}
export const partCount = (bytes: number) => Math.max(1, Math.ceil(bytes / PartBytes))
export const partLength = (bytes: number, part: number) => Math.min(PartBytes, bytes - (part - 1) * PartBytes)
