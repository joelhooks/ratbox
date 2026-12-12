import { expect, it } from "@effect/vitest"
import { DateTime, Schema } from "effect"
import {
  DriveFile,
  Publish,
  Published,
  Upload,
  Reserve,
  Reserved,
  StartMultipart,
  MultipartStarted,
  FileName,
  Ref,
  RequestId,
  Size,
  partCount,
  partLength,
  PartBytes,
  type Receipt,
  type Reservation,
} from "../src/index.ts"

const id = "rb_" + "f".repeat(32)
const key = "a".repeat(64)
const actor = "did:web:writer"
const ctx = (id: string, version = 0) => ({
  id,
  commandId: "test",
  stream: "test/" + id,
  version,
  now: DateTime.makeUnsafe(0),
  at: DateTime.makeUnsafe(0),
  seq: version + 1,
  correlationId: "test",
})
const receipt = (revision: number): Receipt => ({
  name: "example.bin",
  mediaType: "application/octet-stream",
  space: "shared",
  bytes: 0,
  sha256: key,
  actor,
  from: [],
  createdAt: revision,
  ref: id + "@" + revision,
})
const reservation: Reservation = {
  actor,
  base: 0,
  fileId: id,
  key,
  fingerprint: key,
  intent: {
    requestId: "one",
    name: "example.bin",
    mediaType: "application/octet-stream",
    space: "shared",
    bytes: 0,
    sha256: key,
    from: [],
    replace: null,
  },
}

it.prop(
  "only the current head can advance, and each publication pins the next number",
  {
    history: Schema.Array(Schema.Boolean).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  },
  ({ history }) => {
    let state = DriveFile.definition.initial
    let expected = 0
    for (const current of history) {
      const base = current ? expected : expected + 1
      const item = receipt(base + 1)
      const decision = DriveFile.definition.decide.Publish(
        state,
        new Publish({ base, key, receipt: item }),
        ctx(id, expected),
      )
      if (current) {
        expect(decision).toEqual([new Published({ receipt: item, key })])
        if (!Array.isArray(decision) || !Schema.is(Published)(decision[0]))
          throw new Error("Publication missing")
        state = DriveFile.definition.evolve.Published(state, decision[0], ctx(id, expected))
        expected++
      } else expect(decision).toMatchObject({ _tag: "StaleRevision", head: expected })
      expect(state.head).toBe(expected)
      expect(state.latest?.ref ?? null).toBe(expected ? receipt(expected).ref : null)
    }
  },
)
it("rejects an internally inconsistent reference even at a matching head", () => {
  const result = DriveFile.definition.decide.Publish(
    DriveFile.definition.initial,
    new Publish({ base: 0, key, receipt: receipt(2) }),
    ctx(id),
  )
  expect(result).toMatchObject({ _tag: "InvalidPublication" })
})
it("reservations bind intent and multipart restarts compare the previous session", () => {
  const { decide, evolve, initial } = Upload.definition
  const req = new Reserve({ reservation })
  const event = new Reserved({ reservation })
  expect(decide.Reserve(initial, req, ctx(key))).toEqual([event])
  const state = evolve.Reserved(initial, event, ctx(key))
  expect(decide.Reserve(state, req, ctx(key))).toEqual([])
  const changed = new Reserve({ reservation: { ...reservation, fingerprint: "b".repeat(64) } })
  expect(decide.Reserve(state, changed, ctx(key))).toMatchObject({ _tag: "RequestConflict" })
  const open = new StartMultipart({ uploadId: "first", previous: null })
  const started = new MultipartStarted({ uploadId: "first" })
  expect(decide.StartMultipart(state, open, ctx(key))).toEqual([started])
  const active = evolve.MultipartStarted(state, started, ctx(key))
  expect(decide.StartMultipart(active, open, ctx(key))).toMatchObject({ _tag: "RequestConflict" })
  expect(
    decide.StartMultipart(
      active,
      new StartMultipart({ previous: "first", uploadId: "replacement" }),
      ctx(key),
    ),
  ).toEqual([new MultipartStarted({ uploadId: "replacement" })])
})
it.prop("the total transfer size is preserved at every multipart boundary", { bytes: Size }, ({ bytes }) => {
  const n = partCount(bytes)
  expect(n).toBeGreaterThanOrEqual(1)
  expect(n).toBeLessThanOrEqual(10000)
  const last = partLength(bytes, n)
  expect(last).toBeGreaterThanOrEqual(bytes === 0 ? 0 : 1)
  expect(last).toBeLessThanOrEqual(PartBytes)
  expect((n - 1) * PartBytes + last).toBe(bytes)
  if (n > 1) expect(partLength(bytes, n - 1)).toBe(PartBytes)
})
it("keeps names, locators and request keys separate", () => {
  for (const invalid of [".", "..", "a/b", "a\\b", "file\n", "\0bad", ""]) {
    expect(Schema.is(FileName)(invalid)).toBe(false)
  }
  expect(Schema.is(FileName)("照片 page 2.pdf")).toBe(true)
  for (const ref of [id, id + "@0", id + "@latest", id + "@01", "../" + id + "@1"])
    expect(Schema.is(Ref)(ref)).toBe(false)
  for (const request of ["a?b", "a/b", "@1", "", "a".repeat(129)])
    expect(Schema.is(RequestId)(request)).toBe(false)
  expect(Schema.is(Size)(PartBytes * 10000 + 1)).toBe(false)
})
