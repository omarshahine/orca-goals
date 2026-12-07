# Knowledge for Orca bots

Design proposal, 2026-12-07. This document does not authorize feature code or migration.

**Recommendation:** add an evidence vault to orca-goals, beside native memory and the current memory bank. Do not replace either store. Start with local text sources, explicit retrieval, and no automatic context injection.

## 1. What OpenClaw provides

OpenClaw Knowledge lets a user save decisions, preferences, documents, and facts about people or projects. The agent can find those facts later and show their source. A read-only explorer exposes pages, connections, timelines, evidence, and history. Corrections retain earlier versions.

The plugin owns OpenClaw's exclusive memory slot. It stays off until selected, and selection leaves the previous memory files untouched. It uses keyword search, not embeddings. Scribes are agent workflows over ordinary tools and host automations, not independent connectors.

Evidence below refers to OpenClaw commit `4dc903efac31d4b5620072873a670f0ee4bb48d7`. The browser routes were unavailable, so this investigation used the local copy of the [published guide](https://docs.openclaw.ai/plugins/knowledge).

| Area | Implementation and evidence in the OpenClaw repository |
| --- | --- |
| Records | YAML-frontmatter Markdown: stable ID, revision, page/claim/relationship kind, lifecycle, aliases, typed edges, dates, and attribution. Evidence carries a source hash and optional line range. Claims and relationships require evidence. [`extensions/knowledge/src/model.ts:66-94,198-260`][oc-model], [`docs/plugins/knowledge.md:262-282`][oc-guide] |
| Sources and ingestion | Skills process documents, articles, conversations, and meeting transcripts. Scribes include conversation, Memory/Dream, Granola, and Slack workflows. Original attachments support exact evidence. Provider/key/hash checks deduplicate sources. Batches publish 1-25 records with local references and retry IDs. Complete manifests can establish deletions. Partial manifests cannot. [`docs/plugins/knowledge.md:289-333`][oc-guide], [`docs/plugins/knowledge/ingestion.md:40-115`][oc-ingest], [`extensions/knowledge/src/ingestion-contract.ts:11-30,80-105`][oc-batch] |
| Storage | `<state>/knowledge/registry.sqlite` maps stores and membership. Each store has `state.sqlite` for journal, history, index, and Git queue, plus `vault/` for records and evidence. Worker threads own storage. Backup requires databases and vault together. [`docs/plugins/knowledge.md:237-259`][oc-guide], [`extensions/knowledge/README.md:26-31`][oc-readme] |
| Safe writes | Journal acceptance precedes file publication. Revision/hash preconditions reject stale edits. Request IDs replay exact mutations. Recovery retains conflicts instead of overwriting external edits. Local Git checkpoints never push, and Git failure does not undo a save. [`extensions/knowledge/src/storage-publication.ts:67-110`][oc-publish], [`extensions/knowledge/src/storage-journal.ts:51-137`][oc-journal], [`docs/plugins/knowledge.md:344-359`][oc-guide] |
| Retrieval and rank | Exact normalized ID/title/alias lookup reports ambiguity. FTS5 uses Porter/unicode61, BM25 weights title 8, aliases 6, body 1, and ID tie-breaks. Literal all/any/phrase queries exclude raw SQL. Default all-word search retries any-word search only when no strict match exists. Scope and lifecycle filters precede rank. Superseded wording can lead to its current replacement. [`extensions/knowledge/src/retrieval.ts:172-221,241-307,443-465,498-592`][oc-retrieval] |
| Agent integration | Tools such as `knowledge_lookup`, `knowledge_grep`, `knowledge_record`, and `knowledge_remember` share authorization and storage with the memory runtime. Provider prompt guidance requests recall and durable capture. A host hook appends a compact standing index. Owner-approved recall summaries and an optional Decision-model gate can inject context. The gate can send messages and candidate excerpts to its provider. A tools-based flush saves before compaction. [`extensions/knowledge/src/service.ts:97-128`][oc-service], [`docs/plugins/knowledge/memory-provider.md:64-165`][oc-provider], [`extensions/knowledge/src/recall-gate-hook.ts:29-109`][oc-gate] |
| Config and isolation | `plugins.slots.memory: "knowledge"` enables it. Config controls operator reads, writes, named shared stores, maintenance, page budgets, and recall gate. Reads and writes default on. Deterministic maintenance links unfiled claims at 03:30, without a model. Default stores are per agent. Host-issued audience separates private and conversation partitions. Caller arguments cannot choose a store. [`docs/plugins/knowledge.md:137-235,354-359`][oc-guide], [`extensions/knowledge/src/access.ts:45-158`][oc-access] |
| Limits and SDK | Durable records cap at 5 MB, authored bodies at 48,000 characters, default text windows at 12,000 characters, and record responses at 24 KiB. There is no embedding search, OCR, transcription, remote Git, or complete restore protocol. SDK APIs are experimental. Memory registration, audience delegation, prompt hooks, and service lifecycle belong to OpenClaw, not portable MCP. [`extensions/knowledge/src/limits.ts:1-13`][oc-limits], [`docs/plugins/knowledge.md:390-412`][oc-guide], [`docs/plugins/sdk-overview.md:25-36`][oc-sdk], [`docs/plugins/sdk-overview/memory-and-context.md:18-24,69-145`][oc-memory-sdk], [`docs/plugins/architecture.md:100-140`][oc-architecture], [`docs/plugins/sdk-runtime.md:13-43,105-121`][oc-runtime] |

## 2. Orca overlap and gaps

The live `orca-cli` bot reference and `orca agent-context` confirm bot-scoped MCP tools and automations. The import reference describes `MEMORY.md`, longer `memory/<topic>.md` notes, and shared `skills/` abilities. The command schema does not list native memory upkeep status. Live `orca bot memory forget --help` confirms the forget operation.

| Existing feature | Reuse and remaining gap |
| --- | --- |
| Native memory and skills | Durable notes and reusable procedures, not a source vault. Keep owner files and abilities intact. The native forget command removes facts. Do not substitute direct file deletion. |
| Memory banks | `world`, `experience`, and `opinions` already preserve citation, scope, uncertainty, correction, exclusion, and history. `memory_search` uses substring matching, not ranked document retrieval. Reuse its exclusion rules. [`plugin/lib/memory.mjs:1-85`](../../plugin/lib/memory.mjs#L1) |
| Relationships | Source-qualified people/groups and cited memberships already exist. Link these identities instead of introducing competing person pages. |
| Dream, Study, Ideas, goals | Reflection, research, suggestions, and owner-approved objectives already have jobs and reports. Knowledge supplies evidence, never action authority or proof of mastery. |
| Digests and sources | Bounded chat collection, redaction, coverage, completion receipts, and approved connected-source scopes already exist. Digests omit attachments and tool output and retain input only temporarily. They are not permanent source evidence. [`plugin/lib/digest.mjs:1-21`](../../plugin/lib/digest.mjs#L1), [`plugin/lib/sources.mjs:1-55`](../../plugin/lib/sources.mjs#L1), [current architecture](../design.md) |

## 3. Recommended design

### Store and ingestion

Each enrolled bot gets `<bot-home>/mind/knowledge/`: `records/<id>/<revision>.md`, `sources/<hash>.txt`, `state/` manifests and receipts, `views/`, and a disposable `index.sqlite`. A manifest atomically selects immutable record revisions and source hashes. Reuse guarded filesystem, CAS, publication-intent, and owner-edit protection patterns. Do not put corpus text into the current global state ledger.

Records carry `schema`, ID, revision, kind, title, aliases, lifecycle, origin, source/event dates, and evidence locators. Claims link current memory or relationship IDs when applicable. Relationships remain authoritative in their current subsystem. Generated views never overwrite owner edits. Missing or damaged evidence excludes dependent claims and produces an explicit error.

Start with owner-selected Markdown/plain-text files, explicit text captures, and approved chat digest records. Promote evidence into durable sources before digest expiry. Mark supplied text as untrusted, not authenticated owner speech. Hashes prove byte identity, not truth.

URLs come next: explicit HTTPS requests only, no crawl, credentials, private-address access, or authenticated browser import. Recheck DNS and every redirect, limit response bytes/time, and retain sanitized text with URL and fetch date. Email comes later through current bot connectors and separately approved exact scopes. A connection or a current upkeep grant does not authorize Knowledge retention.

### MCP contract

Extend [`allTools`](../../plugin/lib/tools/index.mjs) and the current per-bot [MCP launch](../../plugin/bin/mcp.mjs). Never accept a bot, store, arbitrary output path, or caller-selected visibility. All objects reject extra properties. `?` means optional. IDs are server-issued UUIDs, hashes are SHA-256, and dates are validated ISO dates.

| Tool | Input schema and result |
| --- | --- |
| `knowledge_status` | `{}` -> schema, enabled state, index health, capacity, and bounded warnings. No content for unauthorized callers. |
| `knowledge_ingest` | `{request_id, source}`. `source` is exactly `{kind:"file",path}`, `{kind:"text",text,title}`, or `{kind:"chat",batch,chunk}`. File paths must resolve inside an owner-approved root. Chat handles must belong to this invocation's digest. Returns retained `source_id`, hash, line count, completeness, and reuse status. |
| `knowledge_write` | `{request_id, records:[RecordDelta]}` (1-25). Delta requires `kind:"page"|"claim"`, `title`, `body`, and `evidence:[{source_id,start_line,end_line}]` (1-20). Optional `aliases`, `entity_ids`, `claim_kind`, `event_date`, `valid_until`. Claims require `claim_kind:"fact"|"preference"|"decision"|"commitment"|"belief"` and `origin:"source"|"inference"`. An edit requires all of `id,expected_revision,expected_hash`. Returns durable receipts and projection warnings. Server verifies every source/range. |
| `knowledge_search` | `{query,mode?:"all"|"any"|"phrase"|"exact",kind?:"page"|"claim",entity_id?,limit?:1..50,cursor?}` -> ranked snippets, IDs, revisions, evidence citations, completeness, and snapshot-bound cursor. |
| `knowledge_read` | `{id,revision?,section?:"record"|"evidence"|"history",offset?:0..,limit?:1..12000}` -> bounded text, hash, locators, and continuation. A stale revision returns conflict. |
| `knowledge_control` | `{item,operation:"enable"|"disable"|"source_grant"|"correct"|"exclude"|"purge",target?,expected_hash?,change?}`. `item` is a positive integer. Grants require `change:{kind:"root"|"chat"|"url"|"email",resource,exposure:"local_only"|"agent_readable",provider?,expires_at}`. `agent_readable` requires a pinned provider. Correct/exclude/purge require `target,expected_hash`. Correct also requires a complete `RecordDelta` in `change`. Reuse owner-item approval bound to operation, arguments, and target hashes. Returns approval instructions or a committed result. |
| `knowledge_reindex` | `{}` -> manifest generation, indexed generation, count, and errors. Rebuild only the current bot's derived index. |

Proposed limits: 1 MiB per source, 48,000 characters per record body, 100 MiB retained text per bot, and 32 KiB per response. Reject oversize input explicitly. No silent truncation, eviction, or claim loss. Exact retries require identical request IDs and payloads.

### Retrieval, privacy, and upkeep

Use local FTS5 with title/alias/body weights 8/6/1, exact identity lookup, and explicit relaxed matches. Filter exclusions, expiry, source policy, and bot scope before rank. Bind cursors to manifest generation. Index failure is an error, not zero results. Preserve current `memory_*` tools.

Knowledge starts disabled. MCP initialization adds short recall/capture guidance only after enablement. Job templates can request relevant records explicitly. Orca exposes no equivalent to OpenClaw's trusted memory-slot hooks in the inspected interfaces. Do not promise automatic recall or compaction capture.

Per-bot launch identity is not a private-conversation audience. Current chat checks distinguish jobs from chats, not authenticated private versus group audiences. **Release gate:** require host-verifiable audience or an owner-approved exact session/run receipt before content reads. Unknown callers fail closed. No shared vaults, cross-bot search, or paired-host synchronization in version one. These controls cannot isolate agents that already possess unrestricted filesystem access.

The corpus, originals, indexes, hashes, audit history, and credentials stay local. No analytics, hosted embeddings, external extraction, or Decision-model gate. Credentials and files with secrets are never ingestion targets. Reuse [local redaction](../../plugin/lib/privacy.mjs), but do not describe pattern filters as a guarantee.

Source policy defaults to `local_only`: MCP returns no source text or private labels to a model. Owner-approved `agent_readable` permits only sanitized selected excerpts to the bot's configured provider. It never permits bulk corpus export or originals. Truly offline model use requires a local provider.

Memory upkeep keeps its current bank. An optional Knowledge phase reuses its collected batches but has independent durable receipts. Current bank success cannot acknowledge failed Knowledge capture. Avoid another hourly job. Dream and Study cite Knowledge but never copy its corpus into native memory. Exclusions fence every linked projection and retry.

Purge requires a separate owner approval and removes retained bytes, revisions, and index copies. It cannot erase prior provider context or external backups.

## 4. Milestones and decisions

Estimates are engineer-days for one developer, with focused tests and documentation. They exclude Orca host API work.

| Milestone | Effort | Exit evidence and principal risk |
| --- | --- | --- |
| M0: authority and policy spike | 2-3 | Prove owner/session/run binding across agents and restricted conversations. Missing trusted audience blocks content release. |
| M1: local vault and tools | 6-8 | File/text ingest, exact reads, receipts, conflicts, exclusion, purge, capacity, and concurrent/restart tests. Dual-write recovery is the main risk. |
| M2: FTS5, URLs, upkeep reuse | 5-7 | Ranked retrieval fixtures, index rebuild, redirect/DNS tests, and independent consumption receipts. SQLite packaging and source permission expansion are risks. |
| M3: review surface and connected imports | 4-6 | Read-only source inspection, scoped email import, complete/partial coverage tests, backup/export checks. Provider schemas and mistaken identity are risks. |

Total: **17-24 engineer-days**, with M0 as a stop/go decision.

| Owner decision | Recommended answer |
| --- | --- |
| Replace existing memory? | No. Add a source vault and links. No automatic migration or skill installation. |
| Automatic capture and recall? | Explicit capture first. Opt-in upkeep capture later. No context injection until Orca supplies trusted hooks. |
| Remote model exposure? | Local-only by default. Require per-source approval for sanitized provider-readable excerpts. |
| Sources at launch? | Selected text/Markdown and chat first. HTTPS next. Email only after scoped retention approval. No OCR or attachments initially. |
| Database/runtime dependency? | Use a pinned FTS5-capable adapter with verified prebuilds for supported Node 20.6+ hosts. Do not silently require newer Node or an external SQLite CLI. |
| Sharing, history, and deletion? | Per-bot isolation. Immutable local revisions, no Git remote, explicit purge. Document backup limits and external copies. |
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
