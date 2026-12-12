import * as Domain from "@alchemy.run/domain"
import { Schema } from "effect"
import { FileId, Hash, Receipt, Reservation } from "./values.ts"

export class Conflict extends Domain.Rejection("RequestConflict", {}) {}
export class Stale extends Domain.Rejection("StaleRevision", { head: Schema.Int }) {}
export class InvalidPublication extends Domain.Rejection("InvalidPublication", {}) {}
export class Reserved extends Domain.Event("Reserved", { reservation: Reservation }) {}
export class MultipartStarted extends Domain.Event("MultipartStarted", { uploadId: Schema.NonEmptyString }) {}
export class Reserve extends Domain.Command("Reserve", {
  target: Hash,
  input: { reservation: Reservation },
  events: [Reserved],
  rejects: [Conflict],
  reply: { reservation: Reservation },
}) {}
export class StartMultipart extends Domain.Command("StartMultipart", {
  target: Hash,
  input: { uploadId: Schema.NonEmptyString, previous: Schema.NullOr(Schema.NonEmptyString) },
  events: [MultipartStarted],
  rejects: [Conflict],
}) {}
export class Upload extends Domain.Aggregate("Upload", {
  id: Hash,
  state: Schema.Struct({ reservation: Schema.NullOr(Reservation), uploadId: Schema.NullOr(Schema.String) }),
  initial: { reservation: null, uploadId: null },
  commands: [Reserve, StartMultipart],
  decide: {
    Reserve: (state, command, { id }) =>
      command.reservation.key !== id
        ? new Conflict()
        : state.reservation === null
          ? [new Reserved({ reservation: command.reservation })]
          : state.reservation.fingerprint === command.reservation.fingerprint
            ? []
            : new Conflict(),
    StartMultipart: (state, command) =>
      state.reservation === null || state.uploadId !== command.previous
        ? new Conflict()
        : [new MultipartStarted({ uploadId: command.uploadId })],
  },
  evolve: {
    Reserved: (_, event) => ({ reservation: event.reservation, uploadId: null }),
    MultipartStarted: (state, event) => ({ ...state, uploadId: event.uploadId }),
  },
  reply: {
    Reserve: (state) => {
      if (!state.reservation) throw new Error("Missing reservation after acceptance")
      return { reservation: state.reservation }
    },
  },
}) {}

export class Published extends Domain.Event("Published", { receipt: Receipt, key: Hash }) {}
export class Publish extends Domain.Command("Publish", {
  target: FileId,
  input: { base: Schema.Int, key: Hash, receipt: Receipt },
  events: [Published],
  rejects: [Stale, InvalidPublication],
  reply: { receipt: Receipt },
}) {}
export class DriveFile extends Domain.Aggregate("DriveFile", {
  id: FileId,
  state: Schema.Struct({ head: Schema.Int, latest: Schema.NullOr(Receipt) }),
  initial: { head: 0, latest: null },
  commands: [Publish],
  decide: {
    Publish: (state, command, { id }) => {
      if (state.head !== command.base) return new Stale({ head: state.head })
      if (command.receipt.ref !== id + "@" + (state.head + 1)) return new InvalidPublication()
      return [new Published({ receipt: command.receipt, key: command.key })]
    },
  },
  evolve: { Published: (state, event) => ({ head: state.head + 1, latest: event.receipt }) },
  reply: {
    Publish: (state) => {
      if (!state.latest) throw new Error("Missing receipt after publication")
      return { receipt: state.latest }
    },
  },
}) {}
