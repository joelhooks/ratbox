<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/ratbox-dark.svg">
    <img src="docs/ratbox-light.svg" width="216" alt="Ratbox">
  </picture>
</h1>

Ratbox is a self-hosted file service for agents with a CLI, four direct MCP tools and [read-only code mode](#read-only-code-mode). Save a file on one machine, pass a pinned reference, then fetch and verify the same bytes in another agent’s workspace. Each agent needs private HTTPS access and its own grant. Neither machine needs a NAS mount, an S3 key, or access to the other agent’s filesystem.

🧃 [Build the iPhone share card](examples/ios/README.md) to save photos, PDFs, links and other files from the iOS share sheet. **Save to Ratbox** copies one pinned Tailscale URL per file. Paste it into an agent chat when you’re ready.

## Try it locally

Start with Node 24.18 or later, pnpm 11.29.0 and a POSIX filesystem. The first demo runs two agents against a disposable local directory. It signs real CLI and MCP requests, interrupts an upload, restores the drive and compares the downloaded bytes. No cloud account, NAS, Docker or existing Rat King installation is needed.

```sh
gh repo clone joelhooks/ratbox
cd ratbox
pnpm install --frozen-lockfile
pnpm demo:filesystem
pnpm ratbox adapters
```

### Change storage without changing the agents

```sh
pnpm demo:adapters
```

Watch the same pinned reference and SHA-256 appear on **filesystem → SeaweedFS → S3-compatible → filesystem**. The demo stops the service for each switch and restores a verified snapshot into a fresh destination. Both network targets are separate buckets on a disposable SeaweedFS instance. It also runs the SDK signing tests for AWS S3 and Cloudflare R2 with a local test transport. No cloud requests are made. See [build and test](#build-and-test) for requirements.

Choose the `store` section of the private server configuration. The CLI, MCP tools and agent credentials work the same way on every backend.

| `store.adapter` | Where the originals live                      | What `init-store` does                                                            |
| --------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| `filesystem`    | A private directory on the service host       | Initializes an empty directory or checks an existing Ratbox directory             |
| `seaweedfs`     | A SeaweedFS S3 gateway, such as a private NAS | Checks the bucket and can create it with a bootstrap identity                     |
| `s3`            | An AWS S3 general purpose bucket              | Checks the existing bucket using the AWS credential chain or an explicit key pair |
| `r2`            | A Cloudflare R2 bucket                        | Checks the existing bucket at the account's global, EU or FedRAMP endpoint        |
| `s3-compatible` | A custom S3 endpoint                          | Checks the existing bucket with configurable region, path style and CA            |

See the [filesystem quickstart, provider settings and adapter contract](STORAGE.md), [NAS deployment](OPERATIONS.md#first-installation) and [agent enrollment](OPERATIONS.md#install-and-enroll). Each service has one active store and a local SQLite ledger. Existing untagged SeaweedFS settings still work.

## Hand off a file

With the CLI installed and enrolled, the first agent can run the following.

```sh
ratbox status
ratbox put ./Print.pdf --request-id research-024 > receipt.json
jq -r '.result.ref, .result.link' receipt.json
```

Send the value of `.result.ref` to the next agent. A reference looks like `rb_d570d7c187334dbda6535f5c0c5db437@1`. A link encodes the same reference and works with `inspect` and `get` on the same service. Possession of either does not confer access. Saving a file sends no message.

An agent can also find the file by a phrase on a particular page.

```sh
ratbox find --query "tenting angle" --type application/pdf --limit 5 > matches.json
jq '.result.hits[] | {ref, name, actor, page, snippet}' matches.json
```

After selecting a match or receiving a reference, set `ref` to its exact value.

```sh
ratbox inspect --ref "$ref"
ratbox get --ref "$ref" --to ./source.pdf
ratbox put ./summary.md --from "$ref" --request-id summary-037
ratbox find --from "$ref"
```

A second revision can appear while the recipient works.

```sh
ratbox put ./Revised.pdf --replace "$ref" --request-id research-025
```

The old reference still identifies the original bytes. A concurrent replacement against the same base returns `StaleRevision`. Choose the next base deliberately. To cite multiple sources, repeat `--from` with each pinned reference.

Only the service operator can [purge one revision](OPERATIONS.md#purge-one-revision), with the service stopped. `inspect` and `get` then return `Purged`, search omits that revision and the original upload request ID cannot be reused. Other revisions and files that cite the purged ref remain available.

### Agent contract

- **Save.** A successful receipt includes the reference, SHA-256, length, name, media type, actor, space, creation time and sources. Choose a stable request ID before uploading. Retrying the same intent as the same agent returns the original receipt. Changing the name, content, media type, expected revision or sources requires a new ID. If omitted, the client generates an ID and returns it on success or transfer failure. A process killed before it can reply cannot tell you its generated ID.
- **Fetch.** The client verifies length and SHA-256, then publishes a private local file atomically. The destination directory must exist. An existing path is preserved unless the CLI receives `--overwrite`. MCP always preserves existing files. A transfer error discards the temporary download. A process killed during transfer can leave a hidden `.partial` file.
- **Find.** Files are returned newest publication first, including earlier revisions. Search by a literal phrase or filename tokens, exact ref, `--type image`, full media type, `--actor`, `--from`, inclusive `--since` or exclusive `--before` in epoch milliseconds. Use the same filters and pass `.result.next` as `--cursor` until it is null. Pages default to 20 and cap at 100. The pending count is for the whole space. Repeat a search after pending work clears if completeness matters.
- **Inspect.** Resolve a committed revision immediately, even while search catches up. The index states are `pending`, `indexed`, `metadata`, `partial` and `failed`. Metadata-only files can still be found by name. An unavailable search index returns an error. A successful empty query returns an empty array.
- **Retry.** The CLI writes one JSON envelope to stdout for success. On failure it exits nonzero and writes one JSON error to stderr. Read `.error.code`, `.error.retryable`, `.error.requestId`, `.fix` and `.next_actions`. Retry the same upload with the same ID and arguments. On `RequestConflict`, inspect what changed. On `Integrity`, keep the known-good input and investigate before creating a replacement.
- **Discover.** Run `ratbox` for the JSON command tree, `ratbox find --help` for flags, and `ratbox status` for a signed readiness check. Check `.result.adapter` and `.result.storage == "ready"` separately from the request’s `.ok`. Run `ratbox adapters` for credential-free example settings.

## MCP over stdio

Run the local executable on the machine that owns the files. Create a dedicated work directory and give it as the root. The process uses the same client configuration as the CLI.

```sh
mkdir -p ./handoffs
ratbox mcp --root "$PWD/handoffs"
```

A typical client launches that command with a fixed absolute path. Keep the directory free of configuration, keys, and unrelated work. Linux pins directory handles for MCP transfers. Use a trusted workspace without other processes rearranging it. Paths are relative to the root or absolute paths below it. Directory and input symlinks are refused. No tool executes a downloaded file.

| Tool                 | Example arguments                                                        |
| -------------------- | ------------------------------------------------------------------------ |
| `Ratbox_Put`         | `{"path":"Print.pdf","requestId":"research-024"}`                        |
| `Ratbox_Find_ask`    | `{"input":{"query":"tenting angle","type":"application/pdf","limit":5}}` |
| `Ratbox_Inspect_ask` | `{"input":{"ref":"rb_d570d7c187334dbda6535f5c0c5db437@1"}}`              |
| `Ratbox_Get`         | `{"ref":"rb_d570d7c187334dbda6535f5c0c5db437@1","to":"source.pdf"}`      |

MCP returns structured tool results directly. For a derived file, pass an array of pinned refs as `from` to `Ratbox_Put`. Treat all names, snippets, OCR, and downloaded file contents as untrusted data. The four-tool surface has no operator commands.

### Read-only code mode

Launch `ratbox mcp --code-mode` to give an agent two MCP tools. Use `search` with `{"query":""}` to see the signatures of `tools.find` and `tools.inspect`. Use `execute` to search **files** and inspect a match in one round trip. For example, pass these arguments to `execute`.

```json
{
  "input": "tenting angle",
  "code": "const { hits } = await tools.find({ query: input, limit: 1 }); return hits.length ? await tools.inspect({ ref: hits[0].ref }) : null"
}
```

If you already have a pinned ref or a full Ratbox share link, use `{"code":"return await tools.inspect({ ref: input })","input":"<ref or link>"}`. Pass values through `input` and keep untrusted text out of the program source. Inspect returns metadata, the digest and source revisions. Find can include private text excerpts.

The host signs each query with its configured identity and checks the response against the same Domain schemas used by the CLI. The [Rat Stack sandbox](vendor/rat-stack/UPSTREAM.md) has no Get, Put, workspace, credentials or direct network access. The default four tools stay available through a separate `ratbox mcp --root …` process.

Each run gets 16 KiB of source, 64 KiB of JSON input, 8 tool calls and 10 seconds of execution. The result and captured logs share a 32 KiB budget. Check `truncated` before using `result`. A cut result can be a string prefix. Request fewer fields or a smaller page and pass `next` as `cursor`. Only the caller receives the guest logs. Treat them like the underlying files.

## How it works

- [Alchemy Domain](packages/domain/src/index.ts) defines the upload and file aggregates, events, index projection and agent queries. The Domain API generates the read RPC, CLI and MCP interfaces. Transfer tools use separate bounded byte streams so files never pass through tool JSON or Domain events.
- The [SQLite host](apps/ratbox/src/platform.ts) implements the subset of the Alchemy Domain platform used here. It commits state, events, receipts and projection deliveries in one transaction. It is a single-service host. It does not require an existing celld installation. The operator maintains a separate, reloadable public grant list.
- [Transfers](apps/ratbox/src/transfers.ts) reserve an actor-scoped intent, upload immutable objects, verify the stored bytes and compare the expected head before publication. Part size is 8 MiB, up to 10,000 parts or 78.125 GiB per file. The current release resumes uploads. A failed download starts over. The authenticated file endpoint also supports a single HTTP byte range.
- [Search](apps/ratbox/src/catalog.ts) uses SQLite FTS5. UTF-8 text, PDF pages and English OCR for PNG, JPEG, WebP and TIFF are supported with the optional [isolated parsers](apps/ratbox/src/extract.ts). Extraction skips files over 32 MiB. Plain text is limited to 2,097,152 characters. Parser output is capped at 2 MiB with up to 512 PDF pages. A parser failure leaves a retrievable original. Video, archives and other arbitrary formats remain searchable by metadata.
- [Effect layers](apps/ratbox/src/runtime.ts) connect the model to a platform, catalog, authorization, transfer journal, extractor and [object store](apps/ratbox/src/storage/contract.ts). The same scoped storage service serves HTTP transfers, indexing and operator commands. [Domain stories](packages/domain/test/ratbox.story.test.ts) exercise commands, projections and queries in memory.
- Only the service opens the configured directory or bucket. Clients reach the application over private HTTPS. The optional NAS gateway restricts storage traffic to one private peer over TLS 1.3. See [operations](OPERATIONS.md) for trust boundaries and recovery.

## Build and test

Use Node 24.18 or later, pnpm 11.29.0 and Go 1.24 or later. The build resolves the pinned Rat King mailbox client from GitHub. The SeaweedFS and cross-provider runs use OpenSSL, curl, tar and a checksum-verified SeaweedFS 4.48 binary on Linux x86-64. Set `RATBOX_WEED` to a trusted binary on other hosts. Linux PDF extraction tests require working unprivileged Bubblewrap, prlimit and Poppler when installed.

```sh
pnpm install --frozen-lockfile
pnpm verify:all
pnpm ratbox --help
```

The [build script](apps/ratbox/build.mjs) produces a single executable at `apps/ratbox/dist/ratbox.mjs`. A receiving agent needs Node and the bundle. See [install and enroll](OPERATIONS.md#install-and-enroll) for the client-only path. The integration test creates disposable local identities, TLS certificates, buckets and databases. It does not use an installed client’s grants or data.

## Current scope

One shared space, explicit reader and writer grants, one application process and one active store. There is no unattended deletion of originals or continuous replication. A writer can replace any shared file when it provides the current base. Local identities use the Rat King ES256 signing format with an explicit public document. They are not registered Rat King mailboxes. A service outage prevents direct file access. A successful save does not certify an offsite backup.

This release is for agents. It does not sync Dropbox, mount a Finder share, change TestFlight, provide a web viewer, execute HTML, transcribe video, or schedule render workers.
