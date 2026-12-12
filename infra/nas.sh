#!/usr/bin/env bash
set -euo pipefail
umask 077
root="${RATBOX_HOME:-$HOME/.local/share/ratbox}"
mkdir -p "$root"
cd "$root"
base=$(pwd -P)
test "$(id -u)" != 0 || { echo "Run as the dedicated unprivileged data owner" >&2; exit 1; }
owner="$(id -u):$(id -g)"
run_docker() {
  if test -n "${RATBOX_DOCKER:-}"; then
    "$RATBOX_DOCKER" "$@"
  else
    sudo /usr/local/bin/docker "$@"
  fi
}
check_listener() {
  : "${RATBOX_LISTEN:?Set the private NAS IPv4 address}" "${RATBOX_PEER:?Set the service host private IPv4 address}"
  ip -o -4 addr show | grep -F " $RATBOX_LISTEN/" >/dev/null
  test "$RATBOX_LISTEN" != "$RATBOX_PEER"
  for addr in "$RATBOX_LISTEN" "$RATBOX_PEER"; do
    [[ "$addr" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)[0-9.]+$ ]] || { echo "Expected private LAN peers" >&2; exit 1; }
  done
}
case "${1:-}" in
  prepare)
    check_listener
    mkdir -p data settings run tls
    test ! -e tls/edge.key && test ! -e tls/edge.crt || { echo "Preserving existing TLS configuration" >&2; exit 1; }
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 395 \
      -keyout tls/edge.key -out tls/edge.crt -subj /CN=ratbox-storage \
      -addext "subjectAltName=IP:$RATBOX_LISTEN" -addext "extendedKeyUsage=serverAuth"
    ;;
  build)
    sha256sum --check SHA256SUMS
    run_docker build --network=none -t ratbox-weed:4.48-1 build
    run_docker build --network=none -t ratbox-store-edge:0.1.2 edge
    ;;
  start-store)
    test -s settings/s3.json && test -d data && test -d run
    run_docker network inspect ratbox-objects >/dev/null 2>&1 || run_docker network create ratbox-objects >/dev/null
    run_docker run --detach --name ratbox-objects --label io.ratbox.owner=ratbox --restart unless-stopped \
      --stop-timeout=90 --network ratbox-objects --publish 127.0.0.1:19233:8333/tcp \
      --user "$owner" --cap-drop=ALL --security-opt no-new-privileges=true --read-only \
      --mount "type=bind,src=$base/run,dst=/tmp" --memory=1024m --cpus=1.5 --pids-limit=160 \
      --env HOME=/tmp --env GOMAXPROCS=2 --log-driver=json-file --log-opt max-size=8m --log-opt max-file=3 \
      --mount "type=bind,src=$base/data,dst=/data" --mount "type=bind,src=$base/settings,dst=/etc/ratbox,readonly" \
      ratbox-weed:4.48-1
    ;;
  start-edge)
    check_listener
    test -s tls/edge.crt && test -s tls/edge.key
    run_docker run --detach --name ratbox-store-edge --label io.ratbox.owner=ratbox --restart unless-stopped \
      --network host --user "$owner" --mount "type=bind,src=$base/tls,dst=/tls,readonly" \
      --cap-drop=ALL --security-opt no-new-privileges=true --read-only --pids-limit=48 \
      --env RATBOX_LISTEN="$RATBOX_LISTEN" --env RATBOX_PEER="$RATBOX_PEER" --env GOMAXPROCS=1 \
      --cpus=0.5 --memory=96m --log-driver=json-file --log-opt max-size=4m --log-opt max-file=2 ratbox-store-edge:0.1.2
    ;;
  restart-store)
    test -s settings/s3.json
    run_docker restart -t 90 ratbox-objects
    ;;
  *) echo "Use prepare, build, start-store, start-edge or restart-store" >&2; exit 2 ;;
esac
