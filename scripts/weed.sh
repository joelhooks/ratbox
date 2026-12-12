#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(uname -sm)" = 'Linux x86_64' || { echo "Set RATBOX_WEED to a local SeaweedFS 4.48 binary for this platform." >&2; exit 1; }
umask 077
mkdir -p .state
archive=4a7d108384d044d95212d1342cdda9533fa55842c1c9b41f606ca3c8a9561124
binary=8c07a1ccc4ec058cd90989ac0533c30436832e41c63de2b26f37253d9f744c4d
if test -x .state/weed && echo "$binary  .state/weed" | sha256sum --check --status; then exit 0; fi
work=$(mktemp -d .state/get-weed.XXXXXXXX)
trap 'rm -f "$work/weed" "$work/archive"; rmdir "$work"' EXIT
curl --fail --silent --show-error --location --proto '=https' --retry 2 --output "$work/archive" https://github.com/seaweedfs/seaweedfs/releases/download/4.48/linux_amd64.tar.gz
echo "$archive  $work/archive" | sha256sum --check
tar -xOzf "$work/archive" weed > "$work/weed"
echo "$binary  $work/weed" | sha256sum --check
chmod 700 "$work/weed"
mv "$work/weed" .state/weed
