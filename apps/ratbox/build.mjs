import { build } from "esbuild"
import { chmod } from "node:fs/promises"
await build({
  entryPoints: ["src/main.ts"],
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: "dist/ratbox.mjs",
  bundle: true,
  treeShaking: true,
  legalComments: "eof",
  mainFields: ["module", "main"],
  banner: {
    js: '#!/usr/bin/env node\nimport {createRequire as nodeCreateRequire} from "node:module";const require = nodeCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
})
await chmod("dist/ratbox.mjs", 0o755)
