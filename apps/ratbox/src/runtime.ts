import { model } from "@ratbox/domain"
import { Layer } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { accessLayer } from "./auth.ts"
import { catalogLayer } from "./catalog.ts"
import type { ServerConfig } from "./config.ts"
import { databaseLayer } from "./database.ts"
import { extractorLayer } from "./extract.ts"
import { journalLayer } from "./journal.ts"
import { objectStoreLayer } from "./objects.ts"
import { sqlitePlatformLayer } from "./platform.ts"
import { transfersLayer } from "./transfers.ts"

// No storage, SQL, signing or parser implementations in this graph.
// The transport uses both the Domain API and the bounded transfer service.
export const applicationLayer = transfersLayer.pipe(
  Layer.provideMerge(model),
  Layer.provide(SecureRandom.layerWebCrypto),
)

// One SQLite connection backs the domain host, transfer journal and search projection.
export const sqliteServices = (endpoint?: string) =>
  Layer.mergeAll(sqlitePlatformLayer, journalLayer, catalogLayer(endpoint))

export const sqliteApplication = (config: Omit<ServerConfig, "store">) =>
  applicationLayer.pipe(
    Layer.provideMerge(Layer.merge(sqliteServices(config.endpoint), accessLayer(config))),
    Layer.provide(Layer.merge(databaseLayer(config.database), extractorLayer(config))),
  )

export const runtime = (config: ServerConfig) =>
  sqliteApplication(config).pipe(Layer.provideMerge(objectStoreLayer(config.store)))
