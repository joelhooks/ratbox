#!/usr/bin/env bash
# Rebuild the unpublished package from a clean copy of the pinned public tree.
set -euo pipefail
[[ $# == 1 || ( $# == 2 && $2 == --check ) ]] || {
  echo "Usage: $0 /path/to/rat-stack [--check]" >&2
  exit 2
}
rev=214f8350c2ed627fc6d7dba2e2dc7d5e830a76ca
out=$(cd "$(dirname "$0")" && pwd)/capability-${rev:0:8}.tgz
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -C "${1:?path to rat-stack}" archive "$rev" LICENSE tsconfig.base.json packages/capability |
  tar -x -C "$work"
cd "$work/packages/capability"
pnpm install --ignore-scripts
pnpm exec tsc -p tsconfig.build.json --declaration false --declarationMap false --sourceMap false
pnpm exec vitest run test/sandbox-conformance.test.ts
cp ../../LICENSE .
# The package's exports point to src for types and dist for Node.
LC_ALL=C tar --sort=name --mtime=@0 --owner=0 --group=0 --mode='u+rwX,go+rX,go-w' \
  --transform='s,^,package/,' -cf - LICENSE package.json src dist vectors |
  gzip -n > "$work/package.tgz"
if [[ ${2:-} == --check ]]; then
  cmp "$work/package.tgz" "$out"
  echo "Verified Rat Stack archive against $rev"
else
  cp "$work/package.tgz" "$out"
fi
