# Ratbox storage

The service keeps every committed file in one active object store. SQLite holds the domain ledger, upload journal and search projection. A pinned reference identifies a revision in the ledger. Agents sign requests to Ratbox and never receive storage credentials or provider URLs.

Run `ratbox adapters` for example `store` objects without loading any private settings. Run `ratbox status` with an enrolled agent to see the active adapter and readiness.

## Filesystem quickstart

From a built checkout, run this in a POSIX shell with Node 24.18 or later plus `curl` and `jq`. Choose a free loopback port. The commands create a private directory, a local test agent and a grant. Keep the shell open to retain the variables.

```sh
set -eu
umask 077
bin="$PWD/apps/ratbox/dist/ratbox.mjs"
work=$(mktemp -d)
server="$work/server.json"
client="$work/client.json"
url=http://127.0.0.1:18871
cat > "$server" <<JSON
{
  "endpoint": "$url",
  "port": 18871,
  "database": "domain.sqlite",
  "grants": "grants.json",
  "store": { "adapter": "filesystem", "root": "objects" }
}
JSON
printf '[]\n' > "$work/grants.json"
"$bin" --config "$server" init-store
"$bin" --config "$client" init --name capture --endpoint "$url" > "$work/public.json"
actor=$(jq -r '.result.document.id' "$work/public.json")
"$bin" --config "$server" grant --actor "$actor" --public "$work/public.json" --access write
"$bin" --config "$server" serve &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
curl -fs --retry 8 --retry-connrefused --retry-delay 1 --max-time 2 "$url/healthz" > /dev/null || { echo "Ratbox failed to start" >&2; exit 1; }
kill -0 "$pid"
```

After the health check succeeds, use the same shell to send and retrieve a file.

```sh
"$bin" --config "$client" status
printf 'A reversible planetary gearbox.\n' > "$work/notes.md"
"$bin" --config "$client" put "$work/notes.md" --request-id example-1 > "$work/receipt.json"
ref=$(jq -r '.result.ref' "$work/receipt.json")
"$bin" --config "$client" find --query "planetary gearbox"
"$bin" --config "$client" get --ref "$ref" --to "$work/copy.md"
cmp "$work/notes.md" "$work/copy.md"
"$bin" --config "$server" audit --verify
kill "$pid"
wait "$pid" || true
trap - EXIT
printf 'Private demo directory: %s\n' "$work"
```

This retains the files for inspection. `pnpm demo:filesystem` runs the larger two-agent example and removes its own temporary directory. For long-term use, choose a persistent private directory, a private HTTPS endpoint and [independent agent identities](OPERATIONS.md#install-and-enroll).

The filesystem adapter needs a service-owned directory with mode 0700, regular files, hard links, atomic renames, directory sync and no competing writers. Initialize an absent or empty directory. Keep the database, grants and snapshots outside it. Names supplied by agents never become paths. Completed objects are under `originals/` with opaque keys. Multipart transfers stage in `uploads/` and need temporary room for both the parts and the assembled file. A killed write can leave a hidden `.partial-*` file. Preserve the directory for review before removing any interrupted work. Avoid filesystems that cannot enforce these semantics.

## Network stores

Replace just the `store` value in a **new** service configuration. For a populated drive, [move the drive](#move-a-drive) instead. Keep the JSON file private with mode 0600. All relative paths, including `root` and `ca`, resolve against that file's directory. The placeholders below are literal examples. Ratbox does not expand environment variables inside JSON.

### SeaweedFS

```json
{
  "adapter": "seaweedfs",
  "endpoint": "https://storage.example.invalid",
  "bucket": "ratbox-originals",
  "ca": "edge.crt",
  "accessKeyId": "<key-id>",
  "secretAccessKey": "<secret>"
}
```

Uses path-style requests signed for `us-east-1`. An omitted adapter with the original SeaweedFS fields still selects this option. The optional CA file pins trust to that private certificate authority. HTTP is accepted only on loopback. `init-store` can create a missing bucket with a provisioning identity. Use a restricted identity afterwards. See the [NAS setup](OPERATIONS.md#first-installation).

### Amazon S3

```json
{ "adapter": "s3", "region": "us-west-2", "bucket": "example-ratbox-originals" }
```

Use an existing private general purpose bucket in the specified region. The SDK uses its default AWS credential chain, including an attached workload role. An explicit `accessKeyId` and `secretAccessKey` pair with optional `sessionToken` is also supported. Use `s3-compatible` for endpoint overrides. Ratbox ignores ambient AWS endpoint overrides.

### Cloudflare R2

```json
{
  "adapter": "r2",
  "accountId": "0123456789abcdef0123456789abcdef",
  "bucket": "ratbox-originals",
  "accessKeyId": "<key-id>",
  "secretAccessKey": "<secret>"
}
```

Use R2 S3 credentials scoped to the selected private bucket. The region is `auto`. The endpoint is `https://<accountId>.r2.cloudflarestorage.com`. For a [jurisdiction-restricted bucket](https://developers.cloudflare.com/r2/reference/data-location/#using-jurisdictions-with-the-s3-api), set `"jurisdiction": "eu"` or `"jurisdiction": "fedramp"` to select the matching endpoint. Check [R2 S3 compatibility](https://developers.cloudflare.com/r2/api/s3/api/) before enabling new features.

### Other S3-compatible stores

```json
{
  "adapter": "s3-compatible",
  "endpoint": "https://storage.example.invalid",
  "bucket": "ratbox-originals",
  "region": "us-east-1",
  "forcePathStyle": true,
  "accessKeyId": "<key-id>",
  "secretAccessKey": "<secret>"
}
```

Set an HTTPS origin without a path or trailing slash. The example shows the default region and addressing style. Set `forcePathStyle` to `false` for virtual-host addressing. Supply an optional `ca` file for private TLS.

### Required behavior and permissions

AWS S3, R2 and generic S3 targets must already exist. `init-store` performs a bucket check. It cannot certify write privileges or the provider's consistency model. Use a dedicated private bucket, limit credentials to that bucket and keep public access disabled. Explicit credentials can include a session token. Rotate them through the service configuration and restart. Keep credentials out of shell history, git and agent workspaces.

- The service needs bucket head/list, object head/get including byte ranges, put, multipart create/upload/list-parts/complete, and listing unfinished multipart uploads. Support multipart abort for cleanup. For AWS, the relevant actions include `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:ListBucketMultipartUploads`, `s3:ListMultipartUploadParts` and `s3:AbortMultipartUpload`. Customer-managed encryption may require additional KMS grants.
- Require read-after-write consistency and atomic `If-None-Match: *` for both single-part PUT and multipart completion. Validate a new provider with test objects before trusting it. Avoid policies that expire live originals. Normal transfers do not need object deletion rights. For [offline purge](OPERATIONS.md#purge-one-revision), the operator needs object deletion, multipart abort and a bucket versioning check. The dedicated R2 adapter uses the fixed R2 endpoint without the unsupported versioning API.
- Only the service sees `originals/<opaque-key>`. The server rereads each completed object and verifies its byte count and SHA-256 before publishing. A client repeats verification on download. Multipart ETags are opaque receipts. Uploads, indexing, audits, snapshots and restores can incur provider operation, storage and transfer charges.

## Move a drive

A ledger records a fingerprint of the adapter, directory or effective endpoint and bucket. AWS uses the region and bucket. Credentials and certificate paths are excluded so they can rotate. The service refuses an unexpected target with `RestoreConflict`. Keep each target dedicated. Replacing the contents of a directory or bucket at the same address cannot be detected by a configuration fingerprint.

1. Pause writes and [take a verified snapshot](OPERATIONS.md#make-a-snapshot). Keep the original service, ledger and store available for rollback. Preserve the manifest digest separately.
2. Create a second private configuration with an unused database path, an empty destination and reviewed grants. Keep the same service URL at cutover to preserve links. A different test URL requires its own matching client configuration. Pinned references survive either way.
3. Run [init-store, restore and audit](OPERATIONS.md#restore-into-isolation). Only committed originals move. Unfinished uploads restart with the same request ID and original inputs. The new ledger has its own target binding.
4. Start the replacement, wait for indexing to finish, verify a previous receipt, inspect and fetch an old reference, and check its source links. Switch the private route once the checks pass. Keep the original read-only until rollback is no longer needed.

`pnpm demo:adapters` runs this procedure on disposable data and prints the original reference and digest at each destination. Its two S3-compatible targets use a real local SeaweedFS process. `pnpm demo:signing` exercises signed AWS, R2, SeaweedFS and custom requests entirely in process with synthetic credentials.

## Implement another adapter

[The domain](packages/domain/src/index.ts) declares commands, events, the projection, and queries. The model accepts an Alchemy platform and a catalog. [Application layers](apps/ratbox/src/runtime.ts) supply those services plus the access checks, journal and object store used by transfers. SQLite is the current durable host. No provider SDK is required by the domain package.

Implement [ObjectAdapter](apps/ratbox/src/storage/contract.ts) with your provider's native I/O, or supply the typed `ObjectStore` Effect service directly. [The filesystem layer](apps/ratbox/src/storage/filesystem.ts) demonstrates local I/O. [The S3 layer](apps/ratbox/src/storage/s3.ts) acquires a client once and disposes it with the layer scope.

```ts
const customStore = Layer.effect(
  ObjectStore,
  Effect.gen(function* () {
    const driver = yield* Effect.acquireRelease(openDriver, closeDriver)
    return ObjectStore.of(fromAdapter("custom", [stableTargetId], driver))
  }),
)
const live = sqliteApplication(settings).pipe(Layer.provideMerge(customStore))
const server = httpLayer(settings).pipe(Layer.provide(live))
```

Here `openDriver` and `closeDriver` belong to the provider. Use a stable, nonsecret target identifier and give the same store layer to operator commands. `fromAdapter` validates keys and part bounds, scopes reads, verifies integrity, maps failures to typed errors and exposes inventory as Effect streams.

- Implement atomic create-only publication. A null session means one part, including a zero-byte file. Stage numbered parts independently and support resumption across a process restart. Return receipts in part order for completion.
- Stream reads, honor inclusive byte ranges and cancellation, and enumerate all committed keys and pending multipart uploads. A missing session is different from an unavailable store. An outage must be retryable.
- To include a provider in the stock CLI, extend the [settings union and examples](apps/ratbox/src/storage/config.ts), wire its layer in [the selector](apps/ratbox/src/objects.ts) and run [the adapter demo](scripts/adapter-demo.mjs) against a disposable target. The [application tests](apps/ratbox/test/catalog.test.ts) show how to substitute a test layer without changing the model.
