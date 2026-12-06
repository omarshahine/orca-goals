# orca-goals plugin

This folder holds the manifest, trusted worker, bot runtime, MCP tools, job templates and review panel.

Job templates live in `templates/jobs/`: Memory upkeep, Relationships, Ideas, Dream, Study, Skill review, Inbox delivery and Goal check-ins. Enrollment copies the runtime and templates into each bot's `mind/` directory.

Headless scripts live in `scripts/`: `enroll.mjs` previews and applies enrollment, `run-now.mjs` starts a job with the panel's guarded Run now (for inbox-delivery with nothing due it exits 0 with `"result": "nothing_to_deliver"`), and `scrub-digests.mjs` removes an exact value from generated digests (see below).

See the [project README](../README.md) for what each job does, install and upgrade steps, settings, privacy and uninstall. See the [design](../docs/design.md) for storage and approval contracts.

From the repository root, run `node --test plugin/test/`, `orca plugin test plugin`, `orca plugin validate plugin` and `orca plugin check plugin`.

## Digest privacy and storage

Collected source text is redacted locally before it enters the coverage cache or a new digest. The filter covers credential-bearing URLs, common API key formats, bearer tokens, labelled credentials and grouped license codes. It is a pattern filter, not a guarantee that arbitrary prose contains no secrets.

For an owner-requested removal, pipe a JSON object with `home` (the bot home) and `values` (an array of exact strings), or `hashes` (SHA-256 strings or `{hash, length}` records), to `node plugin/scripts/scrub-digests.mjs`. Supply the JSON through stdin from a trusted local editor or file, never through command arguments. The default preview lists affected generated files, UTF-16 ranges and fingerprints without echoing values. It leaves source text and scrub rules unchanged, but may initialize the private local key once. Review it, then supply the same request with `apply` set to its returned `preview` fingerprint. A changed preview must be regenerated before applying. The command covers dated and retained backfill digests, preserves source offsets, and records only per-home HMAC-SHA-256 fingerprints and any supplied lengths for future matches. A hash without a length matches whole tokens only, preserving emails, URLs, IDs and words as tokens; the preview labels this mode. Values and length-bearing hashes match embedded text too. Supplying a value or length later upgrades an existing hash-only rule to embedded matching. Normal conversation never creates a scrub request, including messages containing scrub, redact or forget. Credential-pattern masking remains automatic. Original transcripts and owner memory files are untouched. Routine maintenance preserves edited digests; an explicit previewed scrub authorizes targeted masking within generated digest files.

Coverage metadata now lives in immutable, content-addressed parts under `mind/coverage/state/`, shared by the small CAS state records. Existing inline coverage migrates on the next state update. The persisted schema advances to 2 so older runtimes fail closed instead of dropping the coverage reference. Three full state versions remain; older versions become tombstones immediately, retaining the existing one-week protection against version reuse. Unreferenced coverage parts have a one-hour writer grace period. Expired unprocessed source records are reported once per affected job after a successful report, without claiming they were processed.

Each job keeps one report file per day (`mind/reports/YYYY-MM-DD-<job>.md`). Every run and every continuation checkpoint adds its section on top, newest first. A content hash marks generated reports: if the owner edits the day's file, or it predates the marker, it is left as is and the next run starts a new `~<n>` file. Writers take a short per-day lock, and a run's later rewrite replaces only its own section. The Feed shows every Dream run section as its own reflection card. A continuation batch read with `digest_read next: true` keeps the run's verified health once, and only in the session that closed the run.

The key is generated locally at `mind/privacy/scrub.key` with owner-only permissions and is never included in state or previews. Existing SHA-256 rules migrate to domain-separated HMACs of their old fingerprints without requiring the original value. New requests use HMACs of the value directly. A missing key with existing keyed rules fails closed instead of rotating the key. Historical state snapshots follow their existing retention policy; migration protects the current rule ledger.
