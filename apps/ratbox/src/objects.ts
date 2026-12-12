import type { StoreConfig } from "./storage/config.ts"
import { filesystemLayer } from "./storage/filesystem.ts"
import { s3Layer } from "./storage/s3.ts"

export const objectStoreLayer = (config: StoreConfig) =>
  config.adapter === "filesystem" ? filesystemLayer(config.root) : s3Layer(config)
