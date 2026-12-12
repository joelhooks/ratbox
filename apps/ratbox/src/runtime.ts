import type { DatabaseSync } from "node:sqlite"
import { model } from "@ratbox/domain"
import { Layer } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { catalogLayer } from "./catalog.ts"
import type { Extractors } from "./extract.ts"
import type { Objects } from "./objects.ts"
import { makeHost } from "./platform.ts"

export const runtime = (db: DatabaseSync, store: Objects, extractors: Extractors) => {
  const host = makeHost(db)
  const layer = model.pipe(
    Layer.provide([host.layer, catalogLayer(db, store, extractors), SecureRandom.layerWebCrypto]),
  )
  return { layer, processOne: host.processOne }
}
