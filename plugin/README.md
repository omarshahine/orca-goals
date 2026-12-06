# orca-goals plugin

This folder holds the manifest, trusted worker, bot runtime, MCP tools, job templates and review panel.

Job templates live in `templates/jobs/`: Memory upkeep, Relationships, Ideas, Dream, Study, Skill review, Inbox delivery and Goal check-ins. Enrollment copies the runtime and templates into each bot's `mind/` directory.

See the [project README](../README.md) for what each job does, install and upgrade steps, settings, privacy and uninstall. See the [design](../docs/design.md) for storage and approval contracts.

From the repository root, run `node --test plugin/test/`, `orca plugin test plugin`, `orca plugin validate plugin` and `orca plugin check plugin`.
## Digest privacy and storage

Collected source text is redacted locally before it enters the coverage cache or a new digest. The filter covers credential-bearing URLs, common API key formats, bearer tokens, labelled credentials and grouped license codes. It is a pattern filter, not a guarantee that arbitrary prose contains no secrets.

For an owner-requested removal, pipe a JSON object with `home` (the bot home) and `values` (an array of exact strings) to `node plugin/scripts/scrub-digests.mjs`. Supply the JSON through stdin from a trusted local editor or file, never through command arguments. The command redacts existing generated digests and cached source text, retains coverage offsets, and stores hashes of removed tokens to prevent their reappearance during collection. Owner chat requests using “scrub”, “redact”, “forget” or “remove” with an explicitly quoted value use the same path. Original transcripts and owner memory files are untouched. Routine maintenance preserves edited digests; explicit scrub requests authorize targeted redaction within generated digest files.

Coverage metadata now lives in immutable, content-addressed parts under `mind/coverage/state/`, shared by the small CAS state records. Existing inline coverage migrates on the next state update. The persisted schema advances to 2 so older runtimes fail closed instead of dropping the coverage reference. Three full state versions remain; older versions become tombstones immediately, retaining the existing one-week protection against version reuse. Unreferenced coverage parts have a one-hour writer grace period. Expired unprocessed source records are reported once per affected job after a successful report, without claiming they were processed.

Continuation checkpoints in one tool session share a report file, newest checkpoint first. If the owner edits that file during the run, a new file preserves the edit. Separate runs retain separate reports.
