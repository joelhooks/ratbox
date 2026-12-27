import * as DomainCli from "@alchemy.run/domain/Cli"
import { Ref } from "@ratbox/domain"
import { Console, Effect, Predicate, Schema } from "effect"
import { CliError, CliOutput } from "effect/cli"
import { RpcClientError } from "effect/rpc"
import { fail, Failure, invalid, readFailure } from "./errors.ts"

const check = { command: "ratbox status", description: "Check the current grant, storage and indexing." }
const find = {
  command: "ratbox find [--query <phrase>]",
  description: "Find saved revisions by content or name.",
}
const identity = { command: "ratbox whoami", description: "Show the public identity for enrollment." }
const inspect = {
  command: "ratbox inspect --ref <ref>",
  description: "Check a pinned revision before fetching.",
}
const next = (name: string, result: unknown) => {
  if (name === "purge")
    return [
      {
        command: "ratbox --config <server> audit --verify",
        description: "Check originals and unfinished purges.",
      },
    ]
  if (Predicate.hasProperty(result, "ref") && Schema.is(Ref)(result.ref)) {
    const ref = { value: result.ref, description: "Exact revision" }
    if (name === "get")
      return [
        {
          command: "ratbox put <output> --from <ref> --request-id <id>",
          description: "Save a derived result with its source.",
          params: { ref },
        },
      ]
    return [
      {
        command: "ratbox get --ref <ref> --to <file>",
        description: "Verify and download these bytes.",
        params: { ref },
      },
      {
        command: "ratbox find --from <ref>",
        description: "Find results derived from this revision.",
        params: { ref },
      },
    ]
  }
  if (name === "find") {
    const actions = [inspect]
    if (Predicate.hasProperty(result, "next") && typeof result.next === "string") {
      return [
        ...actions,
        {
          command: "ratbox find --cursor <cursor>",
          description: "Keep the same filters for the next page.",
          params: { cursor: { value: result.next, description: "Continuation cursor" } },
        },
      ]
    }
    return actions
  }
  if (name === "adapters")
    return [
      {
        command: "ratbox --config <server> init-store",
        description: "Prepare the chosen storage target using a private server configuration.",
      },
    ]
  if (name === "init-store")
    return [
      {
        command: "ratbox --config <server> serve",
        description: "Start the service with this configuration after setup or restore.",
      },
    ]
  if (name === "init") return [identity, check]
  if (name === "status") return [find, inspect]
  return [check, find]
}
export const success = (name: string, result: unknown) => ({
  ok: true,
  command: name ? "ratbox " + name : "ratbox",
  result,
  next_actions: next(name, result),
})
export const printResult = (name: string) => (value: unknown) =>
  Console.log(JSON.stringify(success(name, value)))
const toFailure = (error: unknown) => {
  if (Schema.is(Failure)(error)) return error
  if (error instanceof DomainCli.CallRejected) return readFailure(error.error)
  if (Schema.is(CliError.UserError)(error) && Schema.is(RpcClientError.RpcClientError)(error.cause))
    return readFailure(error.cause)
  if (CliError.isCliError(error)) return invalid()
  return fail("InternalError", "Ratbox could not complete the operation. Check service health.")
}
export const errorOutput = (name: string, cause: unknown) => {
  const error = toFailure(cause)
  const actions =
    error.code === "Unauthorized" || error.code === "PermissionDenied"
      ? [identity]
      : error.code === "NotFound"
        ? [find]
        : error.retryable
          ? [check]
          : [
              {
                command: "ratbox" + (name ? " " + name : "") + " --help",
                description: "Check the accepted arguments.",
              },
            ]
  const retry =
    error.requestId && error.retryable
      ? " Retry the same file and options with --request-id " + error.requestId + "."
      : ""
  return {
    ok: false,
    command: name ? "ratbox " + name : "ratbox",
    error: {
      code: error.code,
      message: error.detail,
      retryable: error.retryable,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    },
    fix: error.detail + retry,
    next_actions: actions,
  }
}
export const presenter: CliOutput.Presenter = {
  present: (event) =>
    event._tag === "Version" || (event._tag === "Help" && event.reason === "Requested")
      ? CliOutput.defaultPresenter.present(event)
      : Effect.void,
}
export const domainOutput = (name: string, base: Console.Console): Console.Console => ({
  ...base,
  log: (value: unknown) => {
    if (typeof value !== "string") throw invalid()
    base.log(JSON.stringify(success(name, JSON.parse(value))))
  },
  error: () => {},
})
