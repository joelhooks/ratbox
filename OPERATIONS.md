# Operating Ratbox

## Install and enroll

The agent host must be able to reach the private service URL over HTTPS. Do not expose a bucket, copy a client’s private identity to another agent, or open the service to the public internet.

1. Build once with `pnpm install --frozen-lockfile && pnpm verify:all`. Record `sha256sum apps/ratbox/dist/ratbox.mjs`. Transfer the bundle and [installer](infra/install.sh) to the new host over a trusted channel. Have the recipient verify the digest independently.
2. Install under the recipient’s account on Linux or macOS. The installer checks Node, refuses an unrelated executable, verifies the new file and switches the installed bundle atomically. On macOS, use `shasum -a 256` to check a file manually.

   ```sh
   bash infra/install.sh ./ratbox.mjs "$EXPECTED_SHA256"
   export PATH="$HOME/.local/bin:$PATH"
   ratbox --version
   ```

3. Select an identity. The default client file is `~/.config/ratbox/client.json`. Use `RATBOX_CONFIG` or `--config PATH` for a dedicated agent configuration. Keep that file outside any MCP root with mode 0600. Set `RATBOX_ENDPOINT` to the private canonical service origin, optionally followed by `/ratbox` without a trailing slash.

   ```sh
   umask 077
   ratbox init --name research --endpoint "$RATBOX_ENDPOINT" > research-public.json
   jq -r '.result.document.id' research-public.json
   ```

   This generates an independent local signing identity. If this agent already has an approved Rat King identity file in mailbox-client format, supply `--identity "$IDENTITY_FILE"` to `init` instead. That imports the private material into the client configuration. Do not import an operator identity. Running `ratbox whoami > research-public.json` later re-exports the public enrollment document. Its default requested access is read. It does not report the live grant.

4. Pass **only the public JSON** to the service operator. Verify its DID and public key through an independent trusted channel. On the service host, set `server="$HOME/.config/ratbox/server.json"` and `actor` to the verified DID. Run one of the following.

   ```sh
   ratbox --config "$server" grant --actor "$actor" --public research-public.json
   ratbox --config "$server" grant --actor "$actor" --public research-public.json --access write
   ratbox --config "$server" revoke --actor "$actor"
   ```

   Write includes read and applies to the whole shared space. Regrant as read to downgrade. A changed key under an active DID is rejected. Verify rotation separately, then revoke the previous document before granting its replacement. A revoked agent cannot start another request. Bytes already downloaded cannot be recalled. Each request checks current grants and fresh action-specific ES256 claims. The server retains nonce records across restarts. Keep host clocks synchronized.

5. Check `ratbox status` from the agent host, then run the [handoff](README.md#hand-off-a-file). The service host needs its own client identity if it will act as an agent. The server configuration cannot sign agent calls.

For MCP, configure the installed binary as the stdio command, with arguments `["mcp","--root","/absolute/agent-workspace"]`. For multiple agents on one OS account, set a distinct `RATBOX_CONFIG` per process. The project workspace `handoffs/` is gitignored. Keep client configuration and deployment files out of it.

For [read-only code mode](README.md#read-only-code-mode), register a stdio server named `ratbox_code` with arguments `["mcp","--code-mode"]`. The host needs Node 24.18+ with permission to launch a child process. The host ignores `--root` in this mode. Each server runs at most two sandbox children at once. Programs run in separate Node processes with an empty inherited environment, Node permissions and module loading disabled for guests. Do not expose the stdio process as a shared public evaluator.

Run `search` with an empty query and confirm only `find` and `inspect` appear. Use the README example to verify signed reads. A working tool catalog alone proves no grant. If an agent should have query access only, give it a reader identity and enable only this server. Anyone who can also run the CLI or use the direct server retains the capabilities of that grant. To roll back, remove the code-mode entry. No database change or service restart is needed.

## Storage and trust boundaries

Choose [a storage adapter](STORAGE.md) for the original bytes. All deployments keep the SQLite ledger and search index on persistent local storage. The following table describes the reference SeaweedFS installation. A filesystem or hosted bucket installation can skip the NAS and storage gateway steps.

| Component       | Binding and persistence                                                                                                                                                                                                                 |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client          | Private HTTPS on the tailnet. The configured host and optional `/ratbox` prefix form the signing audience.                                                                                                                              |
| Application     | Linux user service, loopback HTTP port 18871, one writer. Data lives in `~/.local/share/ratbox/domain.sqlite` and its SQLite sidecars. Directory mode 0700 and process umask 0077.                                                      |
| Operator        | `~/.config/ratbox/server.json` contains storage settings and may contain credentials. `grants.json` contains the current trusted public documents. The service rereads them per request.                                                |
| Storage gateway | A distinct private LAN listener on TCP 19234. The Go process requires TLS 1.3 and the application host’s peer address. The client trusts its public certificate. The only allowed paths are the Ratbox bucket and opaque original keys. |
| NAS             | Docker publishes S3 only on NAS loopback port 19233. Master, filer and volume services stay private. NAS-local `data/` holds both object data and filer metadata. `settings/`, `run/` and `tls/` have separate mounts.                  |

The service is the only intended NAS client. The gateway retains S3 signature checking at SeaweedFS. The original name never becomes a filesystem path on the server. Search and metadata are local to the application. TLS protects transfers. At-rest protection depends on the hosts and volumes. Snapshots contain plaintext originals and indexed content. Protect them as strictly as the live data.

## First installation

Use this section only for a new SeaweedFS NAS deployment. For other adapters, use the [storage guide](STORAGE.md). Existing installations use the upgrade steps below. The scripts configure Ratbox components only. They do not create network grants, DNS, accounts or persistent jobs outside the service.

### Prepare the NAS

Build the two Linux x86-64 image contexts on a trusted build host with Go and OpenSSL.

```sh
bash infra/build-nas.sh
```

Transfer only the contents of `.state/nas-images/` and [nas.sh](infra/nas.sh) into the dedicated NAS account’s `~/.local/share/ratbox/`. Compare the generated SHA-256 manifest to the build host. Run the script as the data owner with permission to use Docker. It defaults to `sudo /usr/local/bin/docker`. Set `RATBOX_DOCKER` to the path of a direct Docker CLI where appropriate. Set `RATBOX_LISTEN` to the NAS private IPv4 address and `RATBOX_PEER` to the service host’s LAN source address on that link.

```sh
cd "$HOME/.local/share/ratbox"
bash nas.sh prepare
bash nas.sh build
```

The private key stays on the NAS. Install **only** `tls/edge.crt` in the service host’s private `~/.config/ratbox/` as `edge.crt`. Compare the SHA-256 fingerprint on both sides. The certificate lifetime is 395 days. Record the expiry from `openssl x509 -in edge.crt -noout -enddate`. Rotate by staging a fresh key and certificate on the NAS, installing a trust bundle with both public certificates on the service, restarting the service, switching the gateway, verifying `status` and `audit --verify`, then removing the retired public certificate from the trust bundle. Never disable TLS verification.

### Bootstrap the service

Install the bundle as described above. On an Ubuntu x86-64 service host, [extractors.sh](infra/extractors.sh) downloads the distribution’s Poppler and Tesseract packages to an isolated private directory. It requires apt metadata, dpkg-deb, Bubblewrap with working unprivileged user namespaces and prlimit. Install the extractors before bootstrap to include their paths. Without them PDF and image files remain searchable by metadata.

```sh
umask 077
bash infra/extractors.sh
node infra/bootstrap.mjs "$RATBOX_ENDPOINT" "https://$RATBOX_LISTEN:19234" 18871
config="$HOME/.config/ratbox"
server="$config/server.json"
```

[bootstrap.mjs](infra/bootstrap.mjs) refuses to replace existing state. It writes a private server configuration, an empty grant list, and three temporary files in `$config/bootstrap`. Move the temporary store documents through an authenticated private channel. Never log their contents or place them in the repository.

1. Install `initial-store.json` as NAS `settings/s3.json`, owned by the data owner with mode 0600. On the NAS run `bash nas.sh start-store` and `bash nas.sh start-edge`. The storage service takes time to load its volumes.
2. On the service host, run `ratbox --config "$config/bootstrap/init.json" init-store`. Confirm `.result.ready`.
3. Atomically replace NAS `settings/s3.json` with `service-store.json`, preserving mode 0600. Run `bash nas.sh restart-store`. The remaining account has bucket-scoped Read, Write and List.
4. Once storage is ready, verify that `ratbox --config "$server" init-store` succeeds and the temporary administrator can no longer access the bucket. Remove the temporary bootstrap files and transfer copies. Preserve the active NAS settings, server configuration and public certificate.
5. Install the service with the same account as the database owner. The bundled unit expects Node in `/usr/local/bin` or `/usr/bin`. Enable user-service persistence on the host if needed.

   ```sh
   install -Dm644 infra/ratbox.service "$HOME/.config/systemd/user/ratbox.service"
   systemctl --user daemon-reload
   systemctl --user enable --now ratbox.service
   curl --fail http://127.0.0.1:18871/healthz
   ```

6. For an existing tailnet-only HTTPS listener with an unused `/ratbox/` prefix, verify private access, no Funnel and no path collision before adding a path. The proxy strips the prefix before forwarding. The configured service URL ends in `/ratbox`. Preserve every other handler.

   ```sh
   tailscale serve status
   sudo tailscale serve --bg --https=443 --set-path=/ratbox/ http://127.0.0.1:18871
   curl --fail "$RATBOX_ENDPOINT/healthz"
   ```

   Check the listener again after the change. `healthz` is unauthenticated liveness only. A signed `status` and a two-agent transfer verify readiness. For rollback, remove just this path with `sudo tailscale serve --https=443 --set-path=/ratbox/ off`. Never reset a shared listener.

### Run the service in a container

Each push to `main` publishes `ghcr.io/joelhooks/ratbox` for linux/amd64 and linux/arm64, tagged `edge` and `sha-<commit>`. The image runs `ratbox` as the `node` user (UID 1000). Pass the same arguments as on a host.

```sh
docker run --rm -v ratbox:/home/node/ratbox -p 127.0.0.1:18871:18871 \
  ghcr.io/joelhooks/ratbox:edge --config /home/node/ratbox/server.json serve
```

Set `"host": "0.0.0.0"` in the server configuration so the published port can reach the process. The default is `127.0.0.1`. Keep the configuration at mode 0600 and owned by the `node` user. Run `init-store` with the same configuration before the first `serve`. Keep the database and the filesystem store on persistent volumes, and the private HTTPS proxy in front of the container. The image has no Poppler, Tesseract or Bubblewrap, so PDF and image files are searchable by metadata only.

### Upgrade and rollback

- Take a verified snapshot first. Keep the old executable and unit. Install the new bundle on the service and clients, compare checksums and restart `ratbox.service`. A running MCP session uses its original process until relaunched.
- Schema version 4 adds purge tombstones. Writable opens upgrade versions 1, 2 and 3 automatically. Older executables reject version 4. Do not lower the schema number: an old writer would accept a retired request ID. After a purge, use a version 4 compatible build for recovery. Restoring a pre-upgrade snapshot can bring the revision back.
- Schema version 3 binds the ledger to the configured storage target and stores multipart provider handles separately from new domain events. Keep the original settings and storage reachable for the first start. Untagged settings select SeaweedFS. Version 2 added extraction retry state. The earlier executable rejects a version 3 ledger. Keep a pre-upgrade copy and account for all later writes before rollback.
- The NAS data directory must survive container replacement. Stop only the two Ratbox containers and allow up to 90 seconds for SeaweedFS. Preserve `data/`, `settings/`, `run/` and `tls/` and their owners. Retain the old container image for rollback. Never run two stores against the same data directory. The initial volume plan is 64 volumes of 8 GiB, about 512 GiB nominal capacity before overhead. Monitor capacity independently of NAS free space.

## Check and recover

Use an enrolled client to check `ratbox status`. Use the private server configuration for the following operator-only commands.

```sh
server="$HOME/.config/ratbox/server.json"
ratbox --config "$server" audit
ratbox --config "$server" audit --verify
```

The first command compares the ledger with a streamed inventory of originals and counts unfinished multipart sessions. The second reads all committed objects and checks byte counts and SHA-256 digests. A completed report can contain nonzero findings. Inspect `missing`, `unpublished`, `unknown`, `multipart`, `pending`, `failed` and `unfinishedPurges`. The `purged` count excludes unfinished work. Missing refs and unmatched keys are limited to 20 examples each. For a stable inventory, run when transfers are quiet. Neither operation removes data.

- A disconnected writer can retry with the original request ID. A completed object without an acknowledgement is verified and finalized, or the existing receipt is returned. An abandoned upload or stale writer can leave an unpublished object. Review the reservation and any protected snapshots before considering any removal.
- If the application is healthy and storage is down, `inspect` and previously indexed results remain available. Restore storage connectivity, check the pinned certificate, and retry. A transient outage during extraction leaves metadata and schedules another attempt. Permanent parser failures are marked `failed`. Correct the parser setup before replaying the index.
- If an operator died while editing grants, first confirm no update is active, check the current public grants and preserve a copy. Only then remove an abandoned `grants.json.lock` file. The grant document itself is replaced atomically.
- If the database is missing and the store is populated, or the configured target differs from the ledger binding, startup fails with `RestoreConflict`. Locate the correct ledger or perform a verified restore. Never initialize an unrelated ledger against existing objects.

To rebuild only the derived index, stop the application and replay the durable publication deliveries.

```sh
systemctl --user stop ratbox.service
ratbox --config "$server" reindex
systemctl --user start ratbox.service
ratbox status
```

The queue drains in the service. Check both the pending and failed counts. Reindexing requires storage for text extraction. A query with zero hits and a nonzero pending count may be incomplete.

### Purge one revision

This permanently removes a single published revision from the active store, ledger and search index. Use the service account and a private server configuration. There is no agent, HTTP or MCP delete operation. Confirm the pinned ref before stopping the service. A link, a file ID without a revision and multiple refs are refused.

Keep the database and storage target unchanged. Allow space for SQLite to rebuild the index and vacuum the database. Close other ledger readers, including backup jobs. For a container deployment, stop the service container and run the command with the same volumes and user.

```sh
systemctl --user stop ratbox.service
ratbox --config "$server" purge "$ref" --reason mistake
ratbox --config "$server" audit --verify
```

Omit `--reason` or use `mistake`, `request` or `policy`. The tombstone records the ref, time, OS account, reason, completion state and opaque upload ticket. The ticket prevents reuse of the original actor/request pair. It is not the content digest. No filename, SHA-256 or free-text note is retained for that revision.

Check for `purged` or `already-purged` and the expected audit count. Require zero `unfinishedPurges`, no new missing or unknown objects and `verified` equal to `recorded`. Then start the service and check with an enrolled client.

```sh
systemctl --user start ratbox.service
ratbox status
ratbox inspect --ref "$ref"   # Purged
ratbox get --ref "$ref" --to ./unused-path   # Purged
ratbox find --query "$ref"   # no hits
```

If interrupted, **rerun the same command**. Do not edit SQLite or its sidecars. An exclusive database lock prevents a purge from racing a download or an extraction. `LedgerBusy` means the command could not start: the ledger copy may still exist. Stop the service and close readers. Once the tombstone commits, the revision is unreadable even if storage is down. Ratbox vacuums the ledger and truncates the write-ahead log, removes the original and its multipart sessions, checks absence, then marks the purge complete. `PurgeIncomplete` means to check disk space, storage availability and permissions before retrying. Until success, assume copies remain. A snapshot refuses pending purges.

- **Filesystem.** Check `uploads/` for `.partial-<uuid>` files left by interrupted uploads on older builds. The names contain no object key, so purge cannot tell which upload a standalone file belongs to.
- **SeaweedFS.** The reference bucket-scoped Read, Write and List policy and gateway allow purge. No administrator key is needed. Object deletion removes access immediately. Volume space is reclaimed later by compaction. On the storage host use `volume.list` in `weed shell` to compare deleted-byte counts before and after vacuum and check volume server compaction logs. This is not proof of physical media erasure.
- **S3.** Alongside normal access, allow `s3:GetBucketVersioning`, `s3:ListBucketMultipartUploads`, `s3:AbortMultipartUpload` and `s3:DeleteObject` on the appropriate bucket and original keys. A separate operator configuration can supply these permissions for the same target. Never grant them to agents. Do not change bucket versioning during purge. With versioning enabled or suspended, Ratbox refuses to create a delete marker. Have the storage operator remove all versions and markers of the exact key (`originals/` plus the tombstone's `ticket`), then retry with `s3:ListBucketVersions` to verify absence. A custom endpoint must support the versioning check. R2 has no S3 versioning API.
- **Other copies.** Older Ratbox snapshots, file-level backups of the database folder, volume snapshots under the object store and files clients already fetched are outside this command. Other revisions and derivatives may contain independent copies. Replace backups with a verified post-purge snapshot. Restrict and retire affected copies under your retention rules. If you must restore an older copy, restore in isolation and reapply each purge before allowing readers.

### Make a snapshot

Choose a private destination with enough free space for the database and a full copy of the committed originals. Use a new directory for each snapshot.

```sh
umask 077
ratbox --config "$server" snapshot --to "$NEW_SNAPSHOT"
```

The command uses SQLite’s online backup API, derives the exact list of immutable object keys from that copy, verifies each original, then writes `manifest.json` last. Keep the returned `.result.manifest` SHA-256 in a separate trusted record. An uncompleted directory is not a backup. An in-flight upload may be represented as a reservation but its uncommitted parts are excluded. The operator must preserve current grants and service configuration separately. Private signing keys are not in the snapshot.

Copy the finished directory to protected independent storage for disaster recovery. A local snapshot on the service machine is only a checkpoint. There is no automatic offsite job. Copying live volume files alone misses the application ledger and risks inconsistent filer metadata.

### Restore into isolation

Use a new empty store and an unused database path, separate from the running deployment. The target may use [a different adapter](STORAGE.md#move-a-drive). The restore process needs read, write and list access to that target. Set `restoreServer` to a separate configuration file. Provide a reviewed grant list, initially `[]` if necessary. Keep the restored service private until the permissions and data have been checked. Use another port during a test restore.

```sh
ratbox --config "$restoreServer" init-store
ratbox --config "$restoreServer" restore --from "$SNAPSHOT" --manifest "$EXPECTED_MANIFEST_SHA256"
ratbox --config "$restoreServer" audit --verify
ratbox --config "$restoreServer" serve
```

Restore verifies the manifest digest, ledger integrity, membership and object digests before writing. It verifies the uploaded objects again and installs the recovered database only after the copies succeed. It binds the copied ledger to the new target, clears partial upload receipts and provider sessions, and rebuilds search on startup. Retry unfinished transfers with their original request IDs and exact inputs. If an upload to the new store fails, preserve the incomplete target for review and retry into another empty target.

Before cutover, enroll a test agent, retry a known receipt, fetch an old revision and compare its hash, follow a derived file to its input, confirm a revoked identity is denied and check that the indexing queue drains. Switch the private application route only after these checks pass. Retain the previous store and ledger until the recovery has been accepted.
