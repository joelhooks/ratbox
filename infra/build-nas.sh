#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
bash scripts/weed.sh
staged=.state/nas-images
mkdir -p "$staged"/{build,edge}
install -m 600 infra/Dockerfile "$staged/build/Dockerfile"
install -m 700 .state/weed "$staged/build/weed"
install -m 600 infra/store-edge/Dockerfile "$staged/edge/Dockerfile"
(
  cd infra/store-edge
  go test ./...
  go vet ./...
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "../../$staged/edge/store-edge" .
)
cd "$staged"
sha256sum build/Dockerfile build/weed edge/Dockerfile edge/store-edge > SHA256SUMS
sha256sum --check SHA256SUMS
