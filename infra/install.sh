#!/usr/bin/env bash
set -euo pipefail
umask 077
bundle=${1:?Provide the path to ratbox.mjs}
expected=${2:?Provide the SHA-256 from the build host}
dest="$HOME/.local/lib/ratbox"
bin="$HOME/.local/bin"
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<24||(major===24&&minor<18))process.exit(1)'
mkdir -p "$dest" "$bin"
if [[ -e "$bin/ratbox" || -L "$bin/ratbox" ]]; then
  [[ -L "$bin/ratbox" && $(readlink "$bin/ratbox") == "$dest/ratbox.mjs" ]] || { echo "Existing executable belongs to another installation" >&2; exit 1; }
fi
temp=$(mktemp -d "$dest/update.XXXXXXXX")
trap 'rm -f "$temp/ratbox.mjs"; rmdir "$temp"' EXIT
install -m 700 "$bundle" "$temp/ratbox.mjs"
[[ "$expected" =~ ^[0-9a-f]{64}$ ]]
# macOS ships a different sha256sum. Check the staged bytes with the same
# runtime required by the client, before executing any of the new bundle.
actual=$(node -p 'require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex")' "$temp/ratbox.mjs")
[[ "$actual" == "$expected" ]] || { echo "Ratbox bundle checksum mismatch" >&2; exit 1; }
"$temp/ratbox.mjs" --version
mv "$temp/ratbox.mjs" "$dest/ratbox.mjs"
test -L "$bin/ratbox" || ln -s "$dest/ratbox.mjs" "$bin/ratbox"
