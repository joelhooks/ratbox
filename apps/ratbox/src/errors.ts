import { RequestId } from "@ratbox/domain"
import { Predicate, Schema } from "effect"
import { HttpClientError } from "effect/http"
import { RpcClientError } from "effect/rpc"

export const codes = {
  Configuration: 400,
  InvalidInput: 400,
  Unauthorized: 401,
  PermissionDenied: 403,
  NotFound: 404,
  Purged: 410,
  LedgerBusy: 409,
  PurgeIncomplete: 503,
  RequestConflict: 409,
  StaleRevision: 409,
  Incomplete: 409,
  DestinationExists: 409,
  Integrity: 422,
  TooLarge: 413,
  SourceChanged: 409,
  TransferFailed: 503,
  StoreUnavailable: 503,
  IndexUnavailable: 503,
  FileUnavailable: 400,
  InternalError: 500,
  BackupInvalid: 422,
  RestoreConflict: 409,
}
export type Code = keyof typeof codes
export const ErrorCode = Schema.Literals(Object.keys(codes) as Code[])
export class Failure extends Schema.TaggedError<Failure>()("RatboxError", {
  code: ErrorCode,
  detail: Schema.String,
  retryable: Schema.Boolean,
  requestId: Schema.optionalKey(RequestId),
}) {
  override get message() {
    return this.detail
  }
  get status() {
    return codes[this.code]
  }
}
export function fail(code: Code, detail: string) {
  return new Failure({ code, detail, retryable: codes[code] === 503 || code === "Incomplete" })
}
export function asFailure(error: unknown) {
  return Schema.is(Failure)(error) ? error : fail("InternalError", "Ratbox could not complete the operation.")
}
export function purged() {
  return fail("Purged", "This revision was purged. Use a new request ID for a new upload.")
}
export function unavailable() {
  return fail("NotFound", "The requested item is unavailable.")
}
export function networkFailure() {
  return fail("TransferFailed", "Check the private connection to Ratbox and retry the operation.")
}
export function readFailure(error: unknown) {
  if (Schema.is(Failure)(error)) return error
  if (Predicate.isTagged(error, "Purged")) return purged()
  if (Predicate.isTagged(error, "NotFound")) return unavailable()
  if (Predicate.isTagged(error, "IndexUnavailable"))
    return fail("IndexUnavailable", "Search is unavailable. Retry later or use an exact reference.")
  if (Schema.is(RpcClientError.RpcClientError)(error) && error.reason._tag === "HttpError") {
    const cause = error.reason.cause
    if (cause instanceof HttpClientError.StatusCodeError) {
      if (cause.response.status === 401)
        return fail("Unauthorized", "Check the identity, clock and current Ratbox grant.")
      if (cause.response.status === 403)
        return fail("PermissionDenied", "This action requires a current grant.")
    }
  }
  return networkFailure()
}
export function invalid() {
  return fail("InvalidInput", "Check the requested operation and its arguments.")
}
export function decode<A>(schema: Schema.Decoder<A>, value: unknown): A {
  const result = Schema.decodeUnknownOption(schema)(value)
  if (result._tag === "None") throw invalid()
  return result.value
}
