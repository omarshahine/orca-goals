# Knowledge for Orca bots

Campaign design, 2026-12-07. The owner supports M0-M3. Implementation requires review and stop/go gates.

**Recommendation:** add an evidence vault to orca-goals, beside native memory and the current memory bank. Do not replace either store. Start with local text sources, explicit retrieval, and no automatic context injection.

## 1. What OpenClaw provides

OpenClaw Knowledge saves decisions, preferences, documents, and facts about people or projects. The agent recalls facts with sources. A read-only explorer exposes pages, connections, timelines, evidence, and history. Corrections retain earlier versions.

The plugin owns OpenClaw's exclusive memory slot. It stays off until selected, and selection leaves the previous memory files untouched. It uses keyword search, not embeddings. Scribes are agent workflows over ordinary tools and host automations, not independent connectors.

Evidence below refers to OpenClaw commit `4dc903efac31d4b5620072873a670f0ee4bb48d7`. The browser routes were unavailable, so this investigation used the local copy of the [published guide](https://docs.openclaw.ai/plugins/knowledge).

| Area | Implementation and evidence in the OpenClaw repository |
| --- | --- |
| Records | YAML-frontmatter Markdown: stable ID, revision, page/claim/relationship kind, lifecycle, aliases, typed edges, dates, and attribution. Evidence carries a source hash and optional line range. Claims and relationships require evidence. [`extensions/knowledge/src/model.ts:66-94,198-260`][oc-model], [`docs/plugins/knowledge.md:262-282`][oc-guide] |
| Sources and ingestion | Skills process documents, articles, conversations, and meeting transcripts. Scribes include conversation, Memory/Dream, Granola, and Slack workflows. Original attachments support exact evidence. Provider/key/hash checks deduplicate sources. Batches publish 1-25 records with local references and retry IDs. Complete manifests can establish deletions. Partial manifests cannot. [`docs/plugins/knowledge.md:289-333`][oc-guide], [`docs/plugins/knowledge/ingestion.md:40-115`][oc-ingest], [`extensions/knowledge/src/ingestion-contract.ts:11-30,80-105`][oc-batch] |
| Storage | `<state>/knowledge/registry.sqlite` maps stores and membership. Each store has `state.sqlite` for journal, history, index, withdrawal safeguards, and Git queue, plus `vault/` for records and evidence. Withdrawal safeguards are non-rebuildable operational state. `state.sqlite` is not disposable. Worker threads own storage. Backup requires databases and vault together. [`docs/plugins/knowledge.md:237-259`][oc-guide], [`extensions/knowledge/src/retrieval.ts:36-58`][oc-retrieval], [`extensions/knowledge/README.md:26-31`][oc-readme] |
| Safe writes | Journal acceptance precedes file publication. Revision/hash preconditions reject stale edits. Request IDs replay exact mutations. Recovery retains conflicts instead of overwriting external edits. Local Git checkpoints never push, and Git failure does not undo a save. [`extensions/knowledge/src/storage-publication.ts:67-110`][oc-publish], [`extensions/knowledge/src/storage-journal.ts:51-137`][oc-journal], [`docs/plugins/knowledge.md:344-359`][oc-guide] |
| Retrieval and rank | Exact normalized ID/title/alias lookup reports ambiguity. FTS5 uses an English stemming tokenizer over unicode61, BM25 weights title 8, aliases 6, body 1, and ID tie-breaks. Literal all/any/phrase queries exclude raw SQL. Default all-word search retries any-word search only when no strict match exists. Scope and lifecycle filters precede rank. Superseded wording can lead to its current replacement. [`extensions/knowledge/src/retrieval.ts:172-221,241-307,443-465,498-592`][oc-retrieval] |
| Agent integration | Tools such as `knowledge_lookup`, `knowledge_grep`, `knowledge_record`, and `knowledge_remember` share authorization and storage with the memory runtime. Provider prompt guidance requests recall and durable capture. A host hook appends a compact standing index. Owner-approved recall summaries and an optional Decision-model gate can inject context. The gate can send messages and candidate excerpts to its provider. A tools-based flush saves before compaction. [`extensions/knowledge/src/service.ts:97-128`][oc-service], [`docs/plugins/knowledge/memory-provider.md:64-165`][oc-provider], [`extensions/knowledge/src/recall-gate-hook.ts:29-109`][oc-gate] |
| Config and isolation | `plugins.slots.memory: "knowledge"` enables it. Config controls operator reads, writes, named shared stores, maintenance, page budgets, and recall gate. Reads and writes default on. Deterministic maintenance links unfiled claims at 03:30, without a model. Default stores are per agent. Host-issued audience separates private and conversation partitions. Caller arguments cannot choose a store. [`docs/plugins/knowledge.md:137-235,354-359`][oc-guide], [`extensions/knowledge/src/access.ts:45-158`][oc-access] |
| Limits and SDK | Durable records cap at 5 MB, authored bodies at 48,000 characters, default text windows at 12,000 characters, and record responses at 24 KiB. There is no embedding search, OCR, transcription, remote Git, or complete restore protocol. SDK APIs are experimental. Memory registration, audience delegation, prompt hooks, and service lifecycle belong to OpenClaw, not portable MCP. [`extensions/knowledge/src/limits.ts:1-13`][oc-limits], [`docs/plugins/knowledge.md:390-412`][oc-guide], [`docs/plugins/sdk-overview.md:25-36`][oc-sdk], [`docs/plugins/sdk-overview/memory-and-context.md:18-24,69-145`][oc-memory-sdk], [`docs/plugins/architecture.md:100-140`][oc-architecture], [`docs/plugins/sdk-runtime.md:13-43,105-121`][oc-runtime] |

## 2. Orca overlap and gaps

The live `orca-cli` reference and `orca agent-context` confirm bot-scoped MCP tools and automations. The import reference describes `MEMORY.md`, `memory/<topic>.md` notes, and shared `skills/` abilities. The command schema omits native memory upkeep status. `orca bot memory forget --help` confirms the forget operation.

| Existing feature | Reuse and remaining gap |
| --- | --- |
| Native memory and skills | Durable notes and reusable procedures, not a source vault. Keep owner files and abilities intact. The native forget command removes facts. Do not substitute direct file deletion. |
| Memory banks | `world`, `experience`, and `opinions` already preserve citation, scope, uncertainty, correction, exclusion, and history. `memory_search` uses substring matching, not ranked document retrieval. Reuse its exclusion rules. [`plugin/lib/memory.mjs:1-85`](../../plugin/lib/memory.mjs#L1) |
| Relationships | Source-qualified people/groups and cited memberships already exist. Link these identities instead of introducing competing person pages. |
| Dream, Study, Ideas, goals | Reflection, research, suggestions, and owner-approved objectives already have jobs and reports. Knowledge supplies evidence, never action authority or proof of mastery. |
| Digests and sources | Bounded chat collection, redaction, coverage, completion receipts, and approved connected-source scopes already exist. Digests omit attachments/tool output, truncate ordinary messages at 2,000 characters, cap the digest at 200 KiB, and keep 14 days. Other bounded coverage paths preserve selected ranges, not complete transcripts. Digests are not durable evidence. [`plugin/lib/digest.mjs:1-29`](../../plugin/lib/digest.mjs#L1), [`plugin/lib/sources.mjs:1-55`](../../plugin/lib/sources.mjs#L1), [current architecture](../design.md) |

## 3. Recommended design

### Module boundary, store, and ingestion

Implement a self-contained `plugin/lib/knowledge/` module with its own tools, schemas, store, policy, and lazy SQLite adapter. Inject host adapters for bot identity, approvals, guarded files, memory/person links, source acquisition, and reports. Only a thin registration adapter joins `allTools` and enrollment. Domain code must not import panel, scheduler, or unrelated job internals. A later plugin can replace host adapters and preserve records and tools.

Each enrolled bot gets `<bot-home>/mind/knowledge/`: `records/<id>/<revision>.md`, `sources/<hash>.txt`, `state.sqlite`, `views/`, and a disposable `index.sqlite`. `state.sqlite` owns the revision manifest, publication journal, retry receipts, history, and permanent withdrawal/exclusion safeguards. The database selects immutable record revisions and source hashes. Reuse guarded filesystem, CAS preconditions, publication-intent, and owner-edit protection patterns. Do not put corpus text into the current global state ledger.

Only `index.sqlite` is rebuildable. Backup must capture `state.sqlite`, any active SQLite journal/WAL, and the vault files as one consistent snapshot through the store's backup operation. A restore must retain exclusions and exact retry receipts. Never reconstruct durable safeguards from Markdown or reset `state.sqlite` to repair search.

Records carry `schema`, ID, revision, kind, title, aliases, lifecycle, origin, source/event dates, and evidence locators. Claims link current memory or relationship IDs when applicable. Relationships remain authoritative in their current subsystem. Generated views never overwrite owner edits. Missing or damaged evidence excludes dependent claims and produces an explicit error.

Start with owner-selected Markdown/plain-text files, explicit text captures, and approved chat digest records. Promote exact available passages into durable sources before digest expiry. Retain truncation and coverage limits. A retained excerpt is not a complete original transcript. Mark supplied text as untrusted, not authenticated owner speech. Hashes prove byte identity, not truth.

URLs come next: explicit HTTPS requests only, no crawl, credentials, private-address access, or authenticated browser import. Recheck DNS and every redirect, limit response bytes/time, and retain sanitized text with URL and fetch date. Email import was dropped (owner, 2026-12-25; see PR-E in the campaign). A connection or a current upkeep grant does not authorize Knowledge retention.

### MCP contract

Extend [`allTools`](../../plugin/lib/tools/index.mjs) and the current per-bot [MCP launch](../../plugin/bin/mcp.mjs). Never accept a bot, store, arbitrary output path, or caller-selected visibility. All objects reject extra properties. `?` means optional. IDs are server-issued UUIDs, hashes are SHA-256, and dates are validated ISO dates.

| Tool | Input schema and result |
| --- | --- |
| `knowledge_status` | `{}` -> schema, enabled state, index health, capacity, and bounded warnings. No content for unauthorized callers. |
| `knowledge_ingest` | `{request_id, source}`. `source` is exactly `{kind:"file",path}`, `{kind:"text",text,title}`, or `{kind:"chat",batch,chunk}`. File paths must resolve inside an owner-approved root. Chat handles must belong to this invocation's digest. Returns retained `source_id`, hash, line count, completeness, and reuse status. |
| `knowledge_write` | `{request_id, records:[RecordDelta]}` (1-25). Delta requires `kind:"page"|"claim"`, `title`, `body`, and `evidence:[{source_id,start_line,end_line}]` (1-20). Optional `aliases`, `entity_ids`, `claim_kind`, `event_date`, `valid_until`. Claims require `claim_kind:"fact"|"preference"|"decision"|"commitment"|"belief"` and `origin:"source"|"inference"`. An edit requires all of `id,expected_revision,expected_hash`. Returns durable receipts and projection warnings. Server verifies every source/range. |
| `knowledge_search` | `{query,mode?:"all"|"any"|"phrase"|"exact",kind?:"page"|"claim",entity_id?,limit?:1..50,cursor?}` -> ranked snippets, IDs, revisions, evidence citations, completeness, and snapshot-bound cursor. |
| `knowledge_read` | `{id,revision?,section?:"record"|"evidence"|"history",offset?:0..,limit?:1..12000}` -> bounded text, hash, locators, and continuation. A stale revision returns conflict. |
| `knowledge_control` | `{item,operation:"enable"|"disable"|"source_grant"|"correct"|"exclude"|"purge",target?,expected_hash?,change?}`. `item` is a positive integer. Grants require `change:{kind:"root"|"chat"|"url"|"email",resource,exposure:"local_only"|"agent_readable",provider?,expires_at}`. `agent_readable` requires a pinned provider. The `email` kind was dropped and cannot be granted. Correct/exclude/purge require `target,expected_hash`. Correct also requires a complete `RecordDelta` in `change`. Reuse owner-item approval bound to operation, arguments, and target hashes. Returns approval instructions or a committed result. |
| `knowledge_reindex` | `{}` -> manifest generation, indexed generation, count, and errors. Rebuild only the current bot's derived index. |

Proposed limits: 1 MiB per source, 48,000 characters per record body, 100 MiB retained text per bot, and 32 KiB per response. Reject oversize input explicitly. No silent truncation, eviction, or claim loss. Exact retries require identical request IDs and payloads.

### Retrieval, privacy, and upkeep

Use local FTS5 with title/alias/body weights 8/6/1, exact identity lookup, and explicit relaxed matches. Filter exclusions, expiry, source policy, and bot scope before rank. Bind cursors to manifest generation. Index failure is an error, not zero results. Preserve current `memory_*` tools.

Knowledge starts disabled. MCP initialization adds short recall/capture guidance only after enablement. Job templates can request relevant records explicitly. Orca exposes no equivalent to OpenClaw's trusted memory-slot hooks in the inspected interfaces. Do not promise automatic recall or compaction capture.

Per-bot launch identity is not a private-conversation audience. Current chat checks distinguish jobs from chats, not authenticated private versus group audiences. **Release gate:** require host-verifiable audience or an owner-approved exact session/run receipt before content reads. Unknown callers fail closed. No shared vaults, cross-bot search, or paired-host synchronization in version one. These controls cannot isolate agents that already possess unrestricted filesystem access.

The corpus, originals, indexes, hashes, audit history, and credentials stay local. No analytics, hosted embeddings, external extraction, or Decision-model gate. Credentials and files with secrets are never ingestion targets. Reuse [local redaction](../../plugin/lib/privacy.mjs), but do not describe pattern filters as a guarantee.

Retrieved excerpts reach the bot's model provider through tool results. Source policy therefore defaults to `local_only`: MCP returns no source text or private labels to a model. Owner-approved `agent_readable` permits only sanitized selected excerpts to the bot's pinned provider. It never permits bulk corpus export or originals.

A changed provider requires renewed approval. Truly offline model use requires a local provider.

Memory upkeep keeps its current bank. An optional Knowledge phase reuses its collected batches but has independent durable receipts. Current bank success cannot acknowledge failed Knowledge capture. Avoid another hourly job. Dream and Study cite Knowledge but never copy its corpus into native memory. Exclusions fence every linked projection and retry.

Purge requires a separate owner approval and removes retained bytes, revisions, and index copies. It cannot erase prior provider context or external backups.

## 4. Milestones and decisions

Estimates are engineer-days for one developer, with focused tests and documentation. They exclude Orca host API work.

| Milestone | Effort | Exit evidence and principal risk |
| --- | --- | --- |
| M0: authority and policy spike | 2-3 | Prove owner/session/run binding across agents and restricted conversations. Missing trusted audience blocks content release. |
| M1: local vault and tools | 6-8 | File/text ingest, exact reads, receipts, conflicts, exclusion, purge, capacity, and concurrent/restart tests. Dual-write recovery is the main risk. |
| M2: FTS5, URLs, upkeep reuse | 5-7 | Ranked retrieval fixtures, index rebuild, redirect/DNS tests, and independent consumption receipts. SQLite packaging and source permission expansion are risks. |
| M3: review surface | 4-6 | Read-only source inspection, complete/partial coverage tests, backup/export checks. The review surface is built (PR-E1). Scoped email import was dropped. |

Total: **17-24 engineer-days**, with M0 as a stop/go decision.

### M0 result (PR-A, 2026-12-08)

PR-A adds `plugin/lib/knowledge/`, the per-bot `knowledgeBots` setting, and only `knowledge_status`. Reconcile records the flag in `mind/knowledge.json`, a small file read once at launch without loading the versioned bot state. An unread settings file keeps the recorded flag. Off means no Knowledge tools, files, SQLite, or jobs. `host.mjs` is the only module file that imports orca-goals code; `policy.mjs`, `authority.mjs`, and `index.mjs` take an injected host adapter. Tests: [`plugin/test/knowledge.test.mjs`](../../plugin/test/knowledge.test.mjs).

What the MCP server can prove at launch, with tests:

| Binding | Source | Result |
| --- | --- | --- |
| Bot | `--bot` launch argument, confirmed against that home's `bot.json` name and ID | Proven. Tools accept no bot, store, or path. A cross-bot request or a mismatched `bot.json` is refused. |
| Provider | `bot.json` agent | Proven as an agent family (claude, codex, copilot). A missing or malformed agent is unknown and refuses content. Not the model: Orca does not expose a session's model to the MCP server. A receipt for another provider is refused. |
| Session | `ORCA_AGENT_SESSION_ID` against this bot's open Orca chats; for Claude bots also the `CLAUDE_CODE_SESSION_ID` transcript | Proven. The bound ID is always the verified Orca chat ID, from a valid chat list where the chat is open, or a recognized orca-goals run. A Claude transcript is an extra check (it must exist and not be a background run), never the identity, because Orca does not map transcripts to chats. Another bot's session, a closed chat, a missing ID, a malformed chat list, or a CLI error leaves it unbound, so content is refused even with a matching run receipt. |
| Run | `ORCA_AGENT_SESSION_ID` matched against the complete, paged run history of every automation this bot owns | Proven. This catches runs that are not orca-goals jobs, including event-woken runs. `bound` needs a valid run row with this session. `none` needs a valid automation list and every history read to its last page. A row without a session field, a malformed list or page, an error, a repeated cursor, more than 64 automations, or the 20-second scan deadline is `unknown`, and `unknown` refuses content. |
| Owner approval | Owner-authored Orca item answers bound to a bot-authored ask (`lib/approval.mjs` `gate`) | Already proven for goals and memory. M0 adds the receipt shape it will issue: bot ID, session or run ID, provider, operations, item, event, and expiry. Each field is checked and extra fields are refused. |

What Orca does not provide yet:

- **Trusted audience.** `orca bot chats --json` gives each chat's ID, title, home flag, closed flag, and activity. It gives no participants, channel, or private/group marker. The server therefore cannot tell a private owner chat from a shared conversation. `audience.verified` is always false, and status says so.
- **Run origin in the session list.** A chat is identified as a run only by matching run history (above) or by the `orca-goals:` title prefix. A run that has dropped out of Orca's retained history would look like a chat.
- **Session model.** Provider pinning is per agent family until Orca reports the model.
- **Filesystem isolation.** A bot with unrestricted file access can read or edit its own home, including the flag in `mind/knowledge.json`. These checks gate the MCP tools, not the disk.

Host responses pass through `validate.mjs`: one validator each for run pages, automation lists, chat lists and settings replies. Each validator returns a fully valid typed value or invalid, and invalid is unknown. Policy in `authority.mjs`, fail closed: status (metadata only) needs a bound launch bot, and a denied status call returns only the refusal, with no store, session or run metadata. Content operations also need a known session. Group audiences are refused even with a receipt, and so are automation runs without a run receipt and unknown run state. A plain owner chat needs either a host-verified private audience (not available) or an unexpired owner receipt. That receipt must match this bot, session (or run), provider, and operation.

**Recommendation: go for PR-B, with conditions.** Node support is unchanged: the module uses only Node built-ins and loads no SQLite. The authority model holds without a trusted audience if PR-B:

1. Issues per-session (or per-run) owner receipts through `knowledge_control` and the existing item-ask gate, stored with the Knowledge state and never accepted from tool arguments.
2. Gates every content read and write on `decide()`, with no content for unknown callers, background runs without run receipts, or unknown run state.
3. Asks Orca for a trusted conversation audience (participants or a private flag on chats and runs) and the session model. Until then, receipts are the only content path. Automatic recall stays out of scope.


### M1 result (PR-B, 2026-12-08)

PR-B adds `store.mjs` and five tools: `knowledge_ingest`, `knowledge_write`, `knowledge_read`, `knowledge_list` and `knowledge_control` (`receipt`, `correct`, `exclude`). It meets the first user test with synthetic data: remember a decision, read it back after a restart citing the original passage, corrections replace, exclusions suppress, retries do not duplicate. Tests: [`plugin/test/knowledge-vault.test.mjs`](../../plugin/test/knowledge-vault.test.mjs). The [architecture section](../design.md) describes the layout and rules.

Differences from section 3, chosen for this milestone:

- **`state.sqlite` arrives in PR-B, not PR-C.** Three review rounds of a hand-rolled JSON manifest and writer lock kept finding lost-update windows, so the storage layer moved forward. The manifest (records, revisions, sources, fences, retry and owner receipts) lives in `state.sqlite` in WAL mode. Every mutation is one `BEGIN IMMEDIATE` transaction that re-reads and re-checks revisions inside it. Record and evidence files are write-once and named by their SHA-256 (`records/<hash>.md`, `sources/<hash>.txt`), so they need no lock. There is no lock file, PID or start-time logic. FTS5 search and the disposable `index.sqlite` stay in PR-C.
- **Adapter and Node floor (decision, 2026-12-08).** `sqlite.mjs` wraps Node's built-in `node:sqlite` behind a small interface (`all`, `get`, `run`, `exec`, `immediate`, `close`). It is imported dynamically, only when a Knowledge-enabled bot opens its store, so a bot without Knowledge never loads it. Knowledge needs **Node.js 22.13 or newer** (where `node:sqlite` is available without a flag) and refuses with a clear message on older Node; the rest of the plugin keeps Node 20.6. This replaces the earlier plan for a pinned native adapter with prebuilds for Node 20.6+; a later PR can swap one in behind the same interface if Knowledge must run on older Node.
- **FTS5 check.** The bundled SQLite in Node 26 (SQLite 3.54.1) creates `fts5` tables (unicode61 tokenizer; its English stemming tokenizer also loads) and ranks with `bm25`. A test asserts this (`hasFts5()`), so PR-C can rely on it on supported Node.
- **Bounded retries.** Write and ingest retries use separate namespaces, ingest retries are bound to the capturing provider, and retry receipts are kept 30 days and at most 5,000 entries. The cutoff applies on every lookup: a retry older than that is a new request, never a replay or a conflict.
- **Publication order and collection.** Record files are staged and published only after the whole batch and the byte quota pass, inside the write transaction. Files no row references are collected under the write lock on open and after a failed mutation.
- **Snapshots and strict schema.** A read or list page is one SQLite read snapshot. An existing database missing a required table or its schema marker is damage and is never recreated empty.
- **Fences on stored content (final review).** Exclusions fence every paragraph and line of each excluded revision and its title; titles, aliases and source titles are checked like bodies; and reads and lists withhold records and passages that already match an excluded fence. Citations are limited to agent-readable sources of the current provider. A missing or empty `state.sqlite` next to vault files is refused and nothing is collected.
- **Storage before approval.** A receipt request checks that the SQLite adapter loads before it asks the owner, so an unsupported Node never consumes an approval.
- **Fences on every write path.** Excluded and corrected answers are fenced by a hash of the normalized body. Record bodies, cited passages and text captures are all checked whole, by paragraph and by line. An owner revision anywhere in a record's history, in the rows or in its file, blocks bot edits; a row that lost its correction evidence is damage, never a bot record.
- **Text capture only.** File roots, chat digests and URLs need `source_grant`, which arrives with PR-D. A captured text is readable back only to the provider that captured it, because it came from that provider's context. `local_only` sources return locators without text.
- **`knowledge_list` instead of search.** A bounded metadata listing lets a bot find a record before PR-C adds `knowledge_search`.
- **Deferred controls.** `enable` and `disable` stay with the owner's **Knowledge bots** setting. `source_grant` and `purge` arrive with the sources and the review surface.
- **Receipts are the only content path.** M0's condition 1 holds: a receipt is issued through the item-ask gate in an owner chat that is verifiably not a run, stored with the Knowledge state, and never read from tool arguments. A run receipt binds one run found by a complete scan of this bot's automation histories.

Still open for Orca: a trusted conversation audience and the session model (M0, condition 3).

### M2 search result (PR-C, 2026-12-08)

PR-C adds `search.mjs`, `knowledge_search` and `knowledge_reindex` (version 1.2.14). It meets the first user test through search with synthetic data: remember a decision, later ask why in different words and get the record with its cited passage; a correction makes the old wording lead to the corrected record and never returns the old text; an exclusion removes the record from search (it is not even counted as withheld); retries do not duplicate; the index survives a restart and rebuilds after deletion. Tests: [`plugin/test/knowledge-search.test.mjs`](../../plugin/test/knowledge-search.test.mjs). The [architecture section](../design.md) describes the retrieval rules.

Differences from section 3, chosen for this milestone:

- **Suffix folding instead of a stemming tokenizer.** The index uses the `unicode61` tokenizer with diacritics removed. Text and queries go through a small built-in English suffix folding first (plurals, -ed, -ing, final e), applied identically on both sides. It keeps matching predictable and leaves the tokenizer name out of stored schema.
- **Superseded wording.** Records have no separate superseded lifecycle yet, so earlier revisions (bot edits and owner-corrected wording) play that role: they are indexed apart from current text and only ever lead to the current revision.
- **Exclusions before rank.** Fences change without changing the excluded-from records' hashes, so any change in fence content rebuilds the whole index. Record bodies, titles, aliases, citations and earlier-revision lines that repeat excluded wording never enter it.
- **Expiry filter.** Records past `valid_until` are left out by default; `include_expired` brings them back marked `expired`.
- **Cursor scope.** A cursor binds the manifest generation and a digest of the query and filters. Any committed change, an owner receipt included, makes it stale. The cutoff must be a valid calendar day from today or yesterday, preserving continuation across midnight while bounding old cutoffs.
- **Index location and lifetime.** `index.sqlite` sits next to `state.sqlite` and is opened only for an enabled bot, after the store. A file replaced or deleted under a running server is detected by inode and reopened. Backups need not include it.

Search sync fingerprints records, full revision rows, sources and fences, including restored history with an unchanged current head. It replaces only changed or pending records unless vault identity, fence content or an existing source changes, which require a full rebuild. Historical revision and source file metadata are also checked before reuse, so lost evidence removes prior wording and leaves the record pending. A manifest change also rechecks current revision file metadata, leaving missing current files pending rather than ranked. Owner evidence in historical manifest rows or verified files blocks bot edits, while missing historical files do not prevent owner exclusion. Publication syncs record and source files before the manifest commits. Reads validate history counts without materializing every revision; history pages read bounded rows and report authors and timestamps from verified files. Cached verification includes device and ctime, and database sidecars pass the same path guard as their database.

Next at that point: PR-D and PR-E1, both built; see the results below.

### M2 acquisition result (PR-D)

PR-D adds `fetch.mjs`, owner source grants (`knowledge_control` `source_grant` and `source_revoke`), `knowledge_ingest` kinds `url` and `chat`, and `knowledge_read` section `source`. It adds no tool and no job: chat capture is one optional step in the existing `memory-upkeep` job. Tests: [`plugin/test/knowledge-sources.test.mjs`](../../plugin/test/knowledge-sources.test.mjs), with made-up sources and a local HTTPS test server.

**Decision: automatic chat capture through upkeep (owner, 2026-12-08).** The owner approves each chat, so a chat grant may let the hourly `memory-upkeep` job save that chat's new messages. Seven conditions apply, and each has a test:

1. **Explicit consent.** Automatic capture is its own field of a chat grant (`upkeep`), off unless set. A chat grant without it is refused in this version. The approval text names the chat (title and ID; a title that looks like it holds a credential is replaced by the ID and "title hidden"), says that messages sent after this approval are saved automatically by the hourly memory-upkeep job and earlier ones are not, says that this job reads the new messages with the bot's model to save them (as it already does for the memory), says who can read the saved copy after that (the pinned provider through Knowledge tools, or no model for local only) and gives the end date. The URL grant text says that no model sees the page while it is fetched, and the same about the saved copy. It also says that the end date stops new fetches and new saves, and that text already saved stays until the owner removes it; the URL grant text says the same. Only messages whose own time is after the approval are saved. A message with no clear time of its own (only a chat activity or archive time) cannot show that, so it is skipped, counted and the result is `partial`; messages from before the approval are counted as `before_grant`. The item approval is bound to every field, `upkeep` included, and the end date is stored in one exact form (`toISOString`), so an end date without milliseconds ends at that second.
2. **No carry-over.** Grants carry a version. Grants from before this version, or without `upkeep`, capture nothing; they need a new approval.
3. **Checked at write time.** Each capture checks, inside the write: a current grant (present, not expired, not revoked) for the exact chat ID and this bot; Knowledge on (the flag is read again, not the launch value); and a live run, found again in Orca, of this bot's own automation named `orca-goals: memory-upkeep`, bound to the calling session. The chunk must have been read with `digest_read` in that session. After a revoke, disable or exclusion the next write saves nothing.
4. **Add only.** The path only retains passages. It cannot correct, replace, exclude, create records or grants, and it returns counts and a status, never text.
5. **Granted ranges only.** A chunk that mixes chats saves only ranges of granted chats. The existing archive stores chunks of many chats together, so the job may load such a chunk; the ranges of every chat without a current upkeep grant are dropped by their metadata before any archive text is opened (so a missing archive file of another chat does not stop the capture, while an unreadable file of a granted chat still fails it), before anything is checked, counted by name, logged or returned. Nothing about other chats is kept: no text, no IDs, no titles, only a count. A failed capture records only Knowledge's own reasons; any other error is recorded by kind, without its text. A chunk that cannot be read at capture time leaves a `failed` receipt. A range that cannot be tied to one exact chat (for example an older digest) is skipped, and the result is marked `partial`.
6. **One copy, independent receipts.** The same chunk twice stores one copy (`reused`). Capture receipts live in their own `captures` table, apart from coverage receipts: a failed capture leaves a `failed` receipt and never marks the memory-bank chunk consumed, and a consumed or finished memory-bank batch never turns a failed capture into a success. `knowledge_status` shows failed and partial chunks with their reasons.
7. **No return of excluded content.** Ranges that repeat excluded or corrected wording are skipped (and the result is `partial`). When the owner excludes a record, the exact source lines it cites (in every revision) are blocked too: source reads withhold them, other records that cite them are withheld, and a new capture that repeats one of them is skipped. The limit, in plain words: the block matches exact wording (after spacing and case are evened out). A changed or longer sentence in a later message is new text and may be saved. A short cited line, such as "ok", blocks every later message with exactly that text; this stays, because a short line can also be a code or a name. The exclusion approval text says this to the owner. A message is checked whole before its ranges are chosen, so wording that a chunk boundary splits is still found. If a cited source or any revision file cannot be read, the exclusion reports `unresolved` and the store is closed: while any exclusion is unfinished, all source text is withheld from reads, evidence and search passages, and every ingest or capture that keeps text (and every record write that cites a source) is refused with one reason, "an exclusion is not finished because a file is missing or damaged". Records and their search still work, and `knowledge_status` shows the count and record IDs so that the owner can restore the file. Every change and every status call tries all unfinished exclusions again; each one whose files are back finishes, and the store opens when none is left. One function makes all fences of an excluded record (every revision's body whole, by paragraph and by line, every title, and each cited passage); the exclusion, the finishing of an unfinished one and the store upgrade all run it, so an unreadable revision file is fenced in full once it is back. On upgrade, each record excluded before this version gets these fences in the same transaction, or stays unfinished, before any source read. Purge does not exist yet; when it arrives it must fence the same way.

Other choices:

- **HTTPS fetch.** One explicit URL per call, under a receipt that allows `write` and a grant for that exact normalized URL; no crawl, no sign-in, no cookies, no credentials in URLs, `https` only. The host is resolved and every answer checked before connecting, again on every redirect, and the connection goes to the checked address (the socket lookup returns it; the connected peer is checked again). Refused: private, loopback, link-local, CGNAT, multicast, documentation, benchmark and reserved IPv4; and in IPv6 loopback, unspecified, unique-local, link-local, multicast, documentation, NAT64, 6to4, Teredo and every IPv4-mapped or IPv4-compatible form. Redirects must stay on the same origin (at most 5); another site needs its own grant. A redirect address that looks like it holds a credential or token, or is longer than the URL budget, is refused, and a fetch error names only the kind of problem, never a value the server sent (header, status text, redirect address, certificate or TLS text); the final address is checked the same way before anything is kept. Budgets: 2 MiB of body, 15 s in total (DNS included), 2,048 URL characters, counted after normalization and encoding, before the grant. Only identity-encoded HTML, plain text and Markdown are kept; HTML is reduced to text without scripts, styles or comments, in one left-to-right pass with no backtracking, so malformed pages near the size limit cost linear time; a quoted attribute value may hold `>`, and an unclosed tag, quote, comment or hidden element drops the rest of the page. HTTP 206 (a partial answer) is refused, because Knowledge never asks for a range. A cut page is kept with `complete: false`; the source keeps its URL, final URL and fetch date. An ingest result and its retry receipt never hold a page title (a receipt an older build stored loses it on replay); only a source read returns the title, after the fence check.
- **Exposure per source.** Each grant is `local_only` or `agent_readable` pinned to this bot's provider, and every source it produces inherits that. `local_only` text and text captured for another provider never reach a model. A provider change needs a new grant. The bytes of one text are stored once, but each different exposure, final URL and completeness gets its own source row, so a row and the ingest result always describe the same acquisition. Earlier rows stay, for the records that cite them.
- **Source reads.** `knowledge_read` section `source` withholds a line that repeats excluded wording on its own or as part of a paragraph (a run of non-blank lines), and returns no text for a source whose whole text was excluded. A line longer than the window or the response comes in pieces: `next_column` says where the next read (`offset`, `column`) continues; each page moves forward by at least one whole character and is measured with these fields. `knowledge_status` counts grants in SQL, reads at most 50 active grants, keeps that list inside the response budget and counts the rest in `more`; a grant not listed is revoked by its exact kind and resource (`source_revoke` with `change {kind, resource}`).
- **Retention.** Retained passages are vault files, so they outlive the 14-day coverage archive. Chat passages are excerpts (`complete: false`) with their chat, batch, chunk and ranges.
- **Revoke and end date.** Revoking a grant, or its end date, stops new fetches and new saves; kept passages stay until the owner removes them (purge, a later PR). There is no automatic deletion.
- **Migration.** An existing store gains `grants` and `captures` and a source origin key in one transaction on open; sources are kept.
- **Not built in PR-D.** File roots, purge and the review surface (built later in PR-E1). Email was dropped. Chat capture runs only in the memory-upkeep job, not on request.

### M3 review result (PR-E1)

PR-E1 adds a read-only Knowledge view to the existing panel, for each enrolled bot on this computer. It lists records (title, kind, claim kind, revision, date, and state: current, corrected by the owner, or excluded), opens one record (body, cited passages with their source, revision history with author and time), and lists sources (kind, exposure, capture date, complete or partial, size) and the owner's grants (kind, address, exposure, end date, active, expired or revoked; an `agent_readable` grant made for another provider says that it needs the owner's approval again, without naming either provider). Every part is paged under the 32 KiB response limit. The view writes nothing: to correct, exclude or revoke, the owner asks the bot in chat, which asks for approval on an item as before. Scoped email import is not part of it and was dropped (owner, 2026-12-25). Tests: [`plugin/test/knowledge-review.test.mjs`](../../plugin/test/knowledge-review.test.mjs) and the Knowledge cases in [`plugin/src/panel.test.tsx`](../../plugin/src/panel.test.tsx), with made-up records and sources only.

**Trust boundary.** The panel is not an owner-only channel, and the view does not check a receipt. `plugin.request` reaches only this plugin's worker (`PanelCaller` in `plugin/.orca/types/orca-worker/index.d.ts`, lines 39-45). `orca plugin dev request` refuses installed plugins and calls panel handlers only of a development plugin loaded with `orca plugin dev load`. `orca plugin shot --act` can still render an installed panel and drive its controls, including its `plugin.request` calls. So a program with a shell can read what the panel shows. `knowledge_read` needs the owner's receipt or an owner chat, and the view does not; the reason is the disk boundary, not the bot's own read rights: any program that can call the panel can also read the same files in the bot home (see Filesystem isolation above). The view still does not widen what a provider sees: source text goes through the store's own read path with the bot's provider, `local_only` text and text captured for another provider are shown by their place only (source ID and line range), an unknown provider withholds all source text, and the sources list never shows text. Excluded records show only their ID and exclusion date. The worker reads the Bots setting strictly for every view: if the settings cannot be read, each view refuses with `settings_unavailable` and no content, with no fallback to the enrolled bots. A test reads every record with `store.read` for the bot's provider and checks that no review response holds any passage text it withholds.

**Read-only open.** `host.mjs` `openStoreReadOnly` opens `state.sqlite` without a checkpoint, migration or copy, and without writing any file content:

- No store file (or an empty one) and no sidecars: the state is `empty`, or `damaged` when vault files exist without a manifest.
- No `-wal` and no `-shm`: an `immutable=1` open, because a plain read-only open would create both sidecars. A later `stillCurrent()` check discards the read if a writer touched the store meanwhile.
- Both sidecars present (a bot session has the store open, or a crash left them): a `readonly_shm=1` open with `query_only`. SQLite reads the current WAL and maps the existing `-shm` without writing to it. `immutable=1` is never used while a WAL may hold content, since it would read old pages.
- Only a `-wal` of 0 bytes, no `-shm`: it holds no content, so the store reads as with no sidecars (`immutable=1`). `stillCurrent()` then also asks that the `-wal` is the same empty file or gone, and that no `-shm` appeared.
- Any other single sidecar (a `-wal` with content, or a `-shm` alone): `busy`, since a read-only open would create the other one.

Both URI opens need Node.js 22.15 or later on the 22 line, or 23.10 or later (24 and newer are fine). Earlier versions of `node:sqlite` take no URI file names (`uriSupported()` tests it with an in-memory URL). A Node without them has no open that leaves the files unchanged (a plain read-only open takes its read locks in the `-shm`), so there the review answers `node_too_old` with `review: true` and the 22.15 floor for every store, before it looks at the files. Knowledge itself still works in chat. A test runs this in a child whose `node:sqlite` refuses URI file names.

One race is left. If the last writer closes between the sidecar check and the open, SQLite removes both sidecars. The `readonly_shm` open then fails (the review answers `busy`), but SQLite has already created one empty `-wal` file. It holds no content, and the next writer uses it as usual. The next review reads past the empty `-wal` (see above), so the panel does not stay `busy` until the bot opens the store again. SQLite has no open mode that avoids this, and the review does not add a lock protocol for it. A test checks that stale empty sidecars left with no writer are read without any file change.

A schema the code does not know is `outdated` (an older store the bot upgrades the next time it opens Knowledge in chat) or `damaged`; the review never upgrades or repairs. SQLite busy, locked and read-only errors are `busy`. The io handed to the store refuses writes, syncs and removals, and the review calls only `store.read` and `store.list`, never the paths that fence, settle or collect garbage. A test lists every file's bytes and hash under the vault before and after each view, with and without an open writer; on a Node that can run the review no byte changes, `-shm` included.

**States.** Each request answers `ready` or one plain state: `off` (also when the flag is unreadable), `node_too_old` (for Knowledge, or with `review: true` for the review's URI floor above), `empty`, `busy`, `damaged`, `outdated`, or `error` with a kind only, never host text. A store with an unfinished exclusion is `ready` but `closed`: the view shows that, and withholds all source text until the bot finishes the exclusion. Knowledge off loads no SQLite. Remote bots show a note that their Knowledge review is not available from another computer.

**Consistency.** Each view runs inside one read snapshot and reports the store generation, and the record views also report the record revision and hash. `store.list` and `store.read` open their own snapshot inside it; the SQLite adapter counts nesting per connection, so the inner one joins the outer transaction on every Node (`DatabaseSync.isTransaction` exists only from Node 22.16; a test runs the views with it hidden). Each page is measured as the final response, with `state`, `view`, `basis` and every continuation offset, and ends one row earlier when that is over 32 KiB.

Every `ready` answer carries one opaque `basis`, computed in the same snapshot as the content. It hashes every input of the reads behind a view (`store.verified`, `list`, `read`, the exclusion fences, `closed`, `originView`, `grantView` and the link check), listed above `reviewBasis` in `lib/knowledge/review.mjs`:

- the vault identity (device and inode of `state.sqlite`), so a restored or copied vault is another vault even at the same generation;
- the committed manifest through search's `stateFingerprint`: the generation and every record, revision, source and fence row, so also each exclusion, the closed state and its unfinished exclusions, and each source's exposure, provider and origin;
- the grants rows and how many have passed their end at this moment;
- the UTC day (`valid_until` and `expired`);
- the record and source files: each folder and each file's size, times and inode, without reading any file;
- the bot's effective provider (hashed, never named; an unknown provider is a value of its own);
- a stamp of the bot's memory bank, relationships, retained archive claim files and local day. The link checks of `memory_ids` and `entity_ids` and this stamp come from one read of the bot's state, so they cannot differ. That read takes only the newest state version and leaves the coverage ledger unread (`readCurrentStateFields`); the `knowledge_*` tools use the same read. If the newest version is unreadable, an older version is not used (it may predate an exclusion): every link is `unknown`, every linked record is withheld, and the stamp is one of its own.

If the provider, the Knowledge flag, the files or the bot's state change between the start and the end of one read, the answer is `busy`.

The panel keeps all Knowledge text for a bot in one state object (`plugin/src/knowledge-state.ts`: basis, epoch, filter, wanted record, the list, the three record sections, the sources, and one error per part), and every answer and owner action goes through one pure function, `applyKnowledge`. One rule decides what is shown:

- An answer from an earlier epoch is dropped.
- A `ready` answer with the state's basis joins it: a first page replaces its part, a next page or window joins the one on screen only when it continues it, and withheld counts add up over the pages.
- A `ready` answer with another basis, or an answer that is not ready while any part shows text, clears every part, starts a new epoch and reads again what is open (the list and sources while Knowledge is open, and the wanted record). A not-ready answer stays in its own part. After three such restarts in a row the panel shows `busy` and reads nothing until the owner refreshes. The count starts again when every open part has a ready answer on one basis, so writes with settled reads between them never add up to `busy`.
- Some inputs change with no Knowledge write and no owner action (a memory claim excluded, a grant that ends, a new day). While text is open, the panel checks every 30 seconds while it is visible and on each overview, only while this computer is the shown host: it reads the first records page only to compare the basis. The same basis changes nothing; another basis, a state that is not ready or a failed check clears the text as above.
- A failed request clears only its own part and sets only its own error; a success elsewhere never clears it, and a part with an error shows the error, not a spinner.
- Collapse, close, a filter change, refresh, a change of the shown host, and a bot that is removed, not enrolled or has Knowledge off (seen in the next overview) clear the text through the same function.

A record shows only when its three sections are ready under one basis; an unfinished exclusion that stays the same does not stop paging. A shown record also shows its warnings (a linked claim superseded, a linked person merged), its origin, aliases and links, how much of a long body or history is shown, and for each passage its capture facts: the address and any redirect, the chat, the capture time, a partial or size-cut capture, damaged origin details and a withheld source title. An empty list says which case it is, and only what its own answer shows: no records saved, nothing of the chosen kind, every match withheld, or nothing shown on the pages read so far (with the withheld count read so far); the excluded list says there are no excluded records.

### Campaign

Copilot CLI workers implement these PRs in order. Each PR covers one review session and preserves prior interfaces. Exit tests use synthetic sources, then one enabled pilot bot. The campaign retains M0-M3.

1. **PR-A: authority, policy, and module skeleton (M0).** Depends on owner review. Add the per-bot default-off flag, host adapters, strict policy schemas, and pinned SQLite adapter qualification. Exit tests prove private/session/run authority, deny unknown/group/cross-bot callers, reject provider changes, and prove disabled bots load no SQLite, tools, files, or jobs. Record a stop/go result. Authority or Node support failures block PR-B.

2. **PR-B: local evidence vault (M1).** Depends on PR-A's go result. Add ingest/write/read/status/control tools, lazy durable storage, receipts, revisions, correction/exclusion fences, and links to memory-bank claim and person IDs. Exit tests cover retries, stale revisions, concurrent writers, interrupted publication, backup/restore, and exclusions across linked views. First user test: remember a decision, later ask why, and cite the original passage. Corrections replace the answer, exclusions suppress it, retries never duplicate it, and evidence survives restart.

3. **PR-C: ranked local search (M2, first part).** Done in 1.2.14; see the M2 search result above. Depends on PR-B. Add `knowledge_search`, FTS5 rank, exact lookup, snapshot cursors, and `knowledge_reindex` through the pinned adapter. Use the `sqlite.mjs` adapter from PR-B (Node 22.13+ for Knowledge) and add the disposable `index.sqlite`. Load SQLite only when Knowledge is on. Exit tests cover rank, Unicode, exclusions before rank, stale cursors, index rebuild without durable-state loss, and default-off startup without native-library load.

4. **PR-D: HTTPS and upkeep acquisition (M2, remaining part).** Built; see the M2 acquisition result above. Depends on PR-C. Add HTTPS inputs and approved acquisition through upkeep adapters, without another hourly collector. Exit tests cover DNS/redirect/private-address denial, response budgets, source-specific provider exposure, passage retention beyond 14 days, and independent receipts. Partial/truncated inputs stay explicit. A successful memory-bank phase never acknowledges failed Knowledge capture.

5. **PR-E: review surface (M3).** Built as PR-E1; see the M3 review result above. The owner dropped scoped email import on 2026-12-25, because the planned connector route does not fit. Depends on PR-D. Add read-only records/source/history inspection. Exit tests cover provider exposure denial, complete versus partial coverage, correction/exclusion display, backup/restore, and no permission expansion. Repeat the first user test through the review surface. Preserve native memory, skills, and prior tools.

### Later stage: tailnet-hosted shared store

After PR-E, extract the module into its own plugin if useful. Host an opt-in shared store on the always-on Mac Studio through an authenticated remote MCP server over the tailnet. Bots on other machines receive distinct identities and explicit per-bot read/write rights. Default policy excludes work bots. Tailnet membership alone grants no corpus access.

The Studio service is the sole database/file writer and serializes mutations. Remote callers submit operations with retry IDs and revision preconditions, never database files. Enforce source/provider exposure on every read, deny unknown bots, and retain per-bot authorship. Exit tests cover revocation, lost-response retries, concurrent clients, offline failures, and consistent backup/restore. This stage is separate from the 17-24 day estimate.

Never sync SQLite files across machines with cloud drives or file replication. `state.sqlite` contains non-rebuildable safeguards and history, not just a search cache. Independent writers and copied WAL/lock files cannot preserve one transaction order or consistent database/vault publication. Stale replicas can resurrect exclusions or lose receipts. One remote service owns transactions and backups instead.

| Owner decision | Recommended answer |
| --- | --- |
| Replace existing memory? | No. Add a source vault and links. No automatic migration or skill installation. |
| Automatic capture and recall? | Explicit capture first. Opt-in upkeep capture later. No context injection until Orca supplies trusted hooks. |
| Remote model exposure? | Local-only by default. Require per-source approval for sanitized provider-readable excerpts. |
| Sources at launch? | Selected text/Markdown and chat first. HTTPS next. Email was dropped. No OCR or attachments initially. |
| Database/runtime dependency? | Use a pinned FTS5-capable adapter with verified prebuilds for supported Node 20.6+ hosts. Do not silently require newer Node or an external SQLite CLI. |
| Sharing, history, and deletion? | Per-bot isolation for PR-A through PR-E. Later, opt-in Studio remote MCP with one writer and work bots excluded. No SQLite file sync. Immutable local revisions, no Git remote, explicit purge, and databases-plus-vault backups. |
| Pilot size and schedule? | One explicitly enabled bot, 100 MiB cap, existing upkeep cadence. Expand only after M1 recovery and authority evidence. |

[oc-model]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/model.ts#L66

[oc-guide]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/knowledge.md#L13

[oc-ingest]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/knowledge/ingestion.md#L40

[oc-batch]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/ingestion-contract.ts#L11

[oc-readme]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/README.md#L26

[oc-publish]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/storage-publication.ts#L67

[oc-journal]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/storage-journal.ts#L51

[oc-retrieval]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/retrieval.ts#L172

[oc-service]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/service.ts#L97

[oc-provider]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/knowledge/memory-provider.md#L64

[oc-gate]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/recall-gate-hook.ts#L29

[oc-access]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/access.ts#L45

[oc-limits]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/extensions/knowledge/src/limits.ts#L1

[oc-sdk]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/sdk-overview.md#L25

[oc-memory-sdk]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/sdk-overview/memory-and-context.md#L18

[oc-architecture]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/architecture.md#L100

[oc-runtime]: https://github.com/openclaw/openclaw/blob/4dc903efac31d4b5620072873a670f0ee4bb48d7/docs/plugins/sdk-runtime.md#L13
