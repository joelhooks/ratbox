import { build } from "esbuild"
import { chmod, readFile } from "node:fs/promises"
const license = new URL("../LICENSE", import.meta.resolve("@rat-stack/capability/code-mode"))
await build({
  entryPoints: ["src/main.ts"],
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: "dist/ratbox.mjs",
  bundle: true,
  treeShaking: true,
  legalComments: "eof",
  footer: { js: "/* @rat-stack/capability\n" + (await readFile(license, "utf8")) + "*/" },
  mainFields: ["module", "main"],
  banner: {
    js: '#!/usr/bin/env node\nimport {createRequire as nodeCreateRequire} from "node:module";const require = nodeCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
})
await chmod("dist/ratbox.mjs", 0o755)
