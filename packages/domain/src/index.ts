import * as Domain from "@alchemy.run/domain"
import { Context, Effect, Layer } from "effect"
import { DriveFile, Published, Upload } from "./aggregates.ts"
import { Inspection, InspectInput, Results, Search } from "./values.ts"

export * from "./aggregates.ts"
export * from "./values.ts"

export class NotFound extends Domain.Rejection("NotFound", {}) {}
export class Purged extends Domain.Rejection("Purged", {}) {}
export class IndexUnavailable extends Domain.Rejection("IndexUnavailable", {}) {}

export class Catalog extends Context.Service<
  Catalog,
  {
    readonly inspect: (ref: string) => Effect.Effect<Inspection, NotFound | Purged | IndexUnavailable>
    readonly find: (search: Search) => Effect.Effect<Results, IndexUnavailable>
    readonly index: (event: Published) => Effect.Effect<void>
  }
>()("Ratbox/Catalog") {}

export class Index extends Domain.Projection("Index", {
  from: [DriveFile],
  key: DriveFile,
  on: [Published],
}) {}
export class Find extends Domain.Query(
  "Find",
  {
    input: Search.fields,
    success: Results,
    rejects: [IndexUnavailable],
  },
  {
    description:
      "Find pinned file revisions by literal phrase, media type, producer, source reference, or epoch milliseconds. Omit query for newest files. Use next as cursor.",
  },
) {}
export class Inspect extends Domain.Query(
  "Inspect",
  {
    input: InspectInput.fields,
    success: Inspection,
    rejects: [NotFound, Purged, IndexUnavailable],
  },
  {
    description:
      "Inspect a pinned revision or this service's Ratbox link. Returns its digest, creator and sources without downloading the file.",
  },
) {}

export class Ratbox extends Domain.Model("Ratbox", {
  aggregates: [DriveFile, Upload],
  projections: [Index],
  queries: [Find, Inspect],
}) {}
export const exposed = ["Find", "Inspect"] as const
export class AgentApi extends Domain.Api(
  "Ratbox",
  {
    model: Ratbox,
    commands: [],
    views: [],
    streams: [],
    queries: exposed,
  },
  { description: "Private files for agents. Use a pinned reference to identify exact bytes." },
) {}

export const handlers = Layer.mergeAll(
  Find.toLayer(Effect.map(Catalog, (catalog) => catalog.find)),
  Inspect.toLayer(
    Effect.map(
      Catalog,
      (catalog) =>
        ({ ref }) =>
          catalog.inspect(ref),
    ),
  ),
  Index.toLayer(
    Effect.map(Catalog, (catalog) =>
      Effect.fn("Ratbox.project")(function* (batch) {
        yield* Effect.forEach(batch, ({ event }) => catalog.index(event), { discard: true })
      }),
    ),
  ),
)
export const model = Ratbox.layer(handlers)
