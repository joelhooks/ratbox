import { createHash } from "node:crypto"
import type { Readable } from "node:stream"
import { Hash, PartBytes, type Reservation } from "@ratbox/domain"
import { Context, Effect, Schema, Stream } from "effect"
import { fail, Failure, invalid } from "../errors.ts"

export const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex")
export const storageFailure = (cause: unknown) =>
  Schema.is(Failure)(cause)
    ? cause
    : fail("StoreUnavailable", "The object store is unavailable. Retry when storage is ready.")

export interface ByteRange {
  readonly start: number
  readonly end: number
  readonly total: number
}
export interface Session {
  readonly key: string
  readonly uploadId: string
}
type Expected = Pick<Reservation, "key"> & {
  readonly intent: Pick<Reservation["intent"], "bytes" | "sha256">
}

// Native I/O ends here. Drivers receive only opaque keys and bounded parts.
// A null uploadId is an atomic, create-only single-part write.
export interface ObjectAdapter {
  readonly initialize: () => Promise<void>
  readonly check: () => Promise<void>
  readonly empty: () => Promise<boolean>
  readonly exists: (key: string) => Promise<boolean>
  readonly remove: (key: string) => Promise<void>
  readonly begin: (key: string) => Promise<string>
  readonly active: (key: string, uploadId: string) => Promise<boolean>
  readonly abort: (key: string, uploadId: string) => Promise<void>
  readonly part: (key: string, uploadId: string | null, n: number, body: Buffer) => Promise<string>
  readonly complete: (key: string, uploadId: string, tags: readonly string[]) => Promise<void>
  readonly read: (key: string, range?: ByteRange, signal?: AbortSignal) => Promise<Readable>
  readonly keys: () => AsyncIterable<string>
  readonly multipart: () => AsyncIterable<Session>
}

const validKey = Schema.is(Hash)
const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: storageFailure })
const forKey = <A>(key: string, run: () => Promise<A>) => (validKey(key) ? io(run) : Effect.fail(invalid()))
const inventory = <A>(open: () => AsyncIterable<A>) =>
  Stream.suspend(() => Stream.fromAsyncIterable(open(), storageFailure))

// The same service owns verification, stream lifetimes and error mapping for every driver.
export function fromAdapter(name: string, target: readonly string[], adapter: ObjectAdapter) {
  const read = Effect.fn("ObjectStore.read")(function* (
    key: string,
    range?: ByteRange,
    signal?: AbortSignal,
  ) {
    if (
      range &&
      (!Number.isSafeInteger(range.start) ||
        !Number.isSafeInteger(range.end) ||
        !Number.isSafeInteger(range.total) ||
        range.start < 0 ||
        range.end < range.start ||
        range.end >= range.total)
    )
      return yield* invalid()
    return yield* Effect.acquireRelease(
      forKey(key, () => adapter.read(key, range, signal)),
      (body) =>
        Effect.sync(() => {
          body.destroy()
        }),
    )
  })
  const verify = Effect.fn("ObjectStore.verify")(function* ({ key, intent }: Expected) {
    const source = yield* read(key)
    const hash = createHash("sha256")
    let bytes = 0
    const mismatch = () => fail("Integrity", "Stored bytes did not match the expected length and SHA-256.")
    yield* io(async () => {
      for await (const chunk of source) {
        bytes += chunk.length
        if (bytes > intent.bytes) throw mismatch()
        hash.update(chunk)
      }
    })
    if (bytes !== intent.bytes || hash.digest("hex") !== intent.sha256) return yield* mismatch()
  }, Effect.scoped)
  return {
    name,
    binding: digest(JSON.stringify([name, ...target])),
    initialize: Effect.fn("ObjectStore.initialize")(() => io(adapter.initialize)),
    check: Effect.fn("ObjectStore.check")(() => io(adapter.check)),
    empty: Effect.fn("ObjectStore.empty")(() => io(adapter.empty)),
    remove: Effect.fn("ObjectStore.remove")((key: string) =>
      forKey(key, async () => {
        await adapter.remove(key)
        // Finish listing before mutation so pagination cannot skip a session.
        const sessions: string[] = []
        for await (const item of adapter.multipart()) if (item.key === key) sessions.push(item.uploadId)
        for (const id of sessions) await adapter.abort(key, id)
        if (await adapter.exists(key)) throw fail("StoreUnavailable", "The original still exists.")
        for await (const item of adapter.multipart())
          if (item.key === key) throw fail("StoreUnavailable", "An unfinished upload still exists.")
      }),
    ),
    exists: Effect.fn("ObjectStore.exists")((key: string) => forKey(key, () => adapter.exists(key))),
    begin: Effect.fn("ObjectStore.begin")((key: string) => forKey(key, () => adapter.begin(key))),
    active: Effect.fn("ObjectStore.active")((key: string, id: string) =>
      forKey(key, () => adapter.active(key, id)),
    ),
    abort: Effect.fn("ObjectStore.abort")((key: string, id: string) =>
      forKey(key, () => adapter.abort(key, id)),
    ),
    part: Effect.fn("ObjectStore.part")((key: string, id: string | null, n: number, body: Buffer) =>
      !Number.isInteger(n) || n < 1 || n > 10000 || (id === null && n !== 1) || body.length > PartBytes
        ? Effect.fail(invalid())
        : forKey(key, () => adapter.part(key, id, n, body)),
    ),
    complete: Effect.fn("ObjectStore.complete")((key: string, id: string, tags: readonly string[]) =>
      !id || tags.length === 0 || tags.length > 10000 || tags.some((tag) => !tag)
        ? Effect.fail(invalid())
        : forKey(key, () => adapter.complete(key, id, tags)),
    ),
    read,
    verify,
    keys: inventory(adapter.keys),
    multipart: inventory(adapter.multipart),
  }
}

export type Objects = ReturnType<typeof fromAdapter>
export class ObjectStore extends Context.Service<ObjectStore, Objects>()("Ratbox/ObjectStore") {}
