# Rat Stack capability package

Ratbox uses [`packages/capability` at `214f8350c2ed627fc6d7dba2e2dc7d5e830a76ca`](https://github.com/joelhooks/rat-stack/tree/214f8350c2ed627fc6d7dba2e2dc7d5e830a76ca/packages/capability) for `toCodeMode`, host validation and the Node subprocess sandbox. This package is private to the upstream workspace and has no npm release. The archive carries its original manifest, TypeScript source, vectors, MIT license and compiled JavaScript. The Ratbox bundle includes the license. All Ratbox-specific policy lives in [code-mode.ts](../../apps/ratbox/src/code-mode.ts).

The SHA-256 of `capability-214f8350.tgz` is `d621a3adf0de6d73b26205335332de1182bb6491238e6faa19ac436a15363da9`. The pnpm lockfile also pins the archive by integrity.

## Reproduce or update

Use Node 24, pnpm, GNU tar and gzip. A normal Ratbox build uses the checked-in archive. To reproduce it from the repository root, run the following commands.

```sh
gh repo clone joelhooks/rat-stack ../rat-stack
bash vendor/rat-stack/pack.sh ../rat-stack --check
sha256sum vendor/rat-stack/capability-214f8350.tgz
```

The script extracts the pinned Git tree in a temporary directory, compiles the upstream build without source maps or redundant declarations, runs the upstream sandbox conformance suite, and normalizes archive metadata. It never builds from the upstream working tree. The `--check` flag compares bytes without replacing the archive. Omit it to regenerate the file.

`pnpm verify:all` checks that the archive digest matches this note. Run `RAT_STACK_DIR=../rat-stack pnpm verify:all` to also rebuild and compare the archive against upstream. The explicit path keeps normal builds independent of a sibling checkout.

Before updating, review `git -C ../rat-stack diff 214f8350..NEW_COMMIT -- packages/capability tsconfig.base.json LICENSE`. Check the parser, guest globals, permission flags, subprocess environment, timeout and output handling. Pin the full reviewed commit in [pack.sh](pack.sh), rebuild twice and compare checksums. Update this note and the local dependency in [package.json](../../apps/ratbox/package.json), remove the obsolete archive, run `pnpm install`, then `pnpm verify:all`. Keep the guest inventory limited to the two read-only queries.
