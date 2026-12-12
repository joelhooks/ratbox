import * as Domain from "@alchemy.run/domain"
import { Story } from "@alchemy.run/domain/Story"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import {
  Catalog,
  Conflict,
  DriveFile,
  handlers,
  Inspect,
  InvalidPublication,
  MultipartStarted,
  NotFound,
  Published,
  Publish,
  Ratbox,
  Reserve,
  Reserved,
  Stale,
  StartMultipart,
  Upload,
  type Inspection,
  type Receipt,
  type Reservation,
} from "../src/index.ts"

// Run the production model and projection with no Node, SQLite or provider dependencies.
const memoryCatalog = Layer.sync(Catalog, () => {
  const rows = new Map<string, Inspection>()
  return Catalog.of({
    index: ({ receipt }) =>
      Effect.sync(() => {
        rows.set(receipt.ref, { ...receipt, index: "metadata" })
      }),
    inspect: (ref) => {
      const row = rows.get(ref)
      return row ? Effect.succeed(row) : Effect.fail(new NotFound())
    },
    find: () => Effect.die("Unexpected search"),
  })
})
const story = Story.make(Ratbox, { layer: handlers.pipe(Layer.provide(memoryCatalog)) })
const key = "a".repeat(64)
const fileId = "rb_" + "1".repeat(32)
const upload = Upload.ref(key)
const file = DriveFile.ref(fileId)
const actor = "did:web:writer"
const receipt: Receipt = {
  ref: fileId + "@1",
  actor,
  name: "notes.md",
  mediaType: "text/markdown",
  bytes: 0,
  sha256: key,
  space: "shared",
  from: [],
  createdAt: 1,
}
const reservation: Reservation = {
  actor,
  intent: {
    requestId: "notes",
    name: receipt.name,
    bytes: 0,
    sha256: key,
    mediaType: receipt.mediaType,
    space: "shared",
    from: [],
    replace: null,
  },
  fingerprint: "c".repeat(64),
  fileId,
  base: 0,
  key,
}

it("has no Alchemy Domain definition errors", () => expect(Domain.verify(Ratbox)).toEqual([]))
it.effect("one intent can renew its multipart session, and a stale session cannot take it back", () =>
  story(
    Story.when(upload, new StartMultipart({ uploadId: "first", previous: null })),
    Story.rejected(new Conflict()),
    Story.when(upload, new Reserve({ reservation })),
    Story.then(upload, new Reserved({ reservation })),
    Story.replied({ reservation }),
    Story.when(upload, new Reserve({ reservation })),
    Story.then(upload),
    Story.replied({ reservation }),
    Story.when(upload, new Reserve({ reservation: { ...reservation, fingerprint: "b".repeat(64) } })),
    Story.rejected(new Conflict()),
    Story.when(upload, new StartMultipart({ uploadId: "first", previous: null })),
    Story.then(upload, new MultipartStarted({ uploadId: "first" })),
    Story.when(upload, new StartMultipart({ uploadId: "second", previous: "first" })),
    Story.then(upload, new MultipartStarted({ uploadId: "second" })),
    Story.when(upload, new StartMultipart({ uploadId: "late", previous: "first" })),
    Story.rejected(new Conflict()),
    Story.state(upload, { uploadId: "second" }),
  ),
)
it.effect("the projection exposes a published file and rejects invalid or stale publication", () =>
  story(
    Story.query(Inspect, { ref: receipt.ref }),
    Story.rejected(new NotFound()),
    Story.when(file, new Publish({ key, base: 0, receipt: { ...receipt, ref: fileId + "@2" } })),
    Story.rejected(new InvalidPublication()),
    Story.when(file, new Publish({ key, base: 0, receipt })),
    Story.then(file, new Published({ key, receipt })),
    Story.replied({ receipt }),
    Story.query(Inspect, { ref: receipt.ref }, { ...receipt, index: "metadata" }),
    Story.when(file, new Publish({ key, base: 0, receipt })),
    Story.rejected(new Stale({ head: 1 })),
    Story.state(file, { head: 1, latest: receipt }),
  ),
)
