# Six-job reference alignment

Audit baseline: `76f66a8`, including the merged alignment work; this update adds the opt-in source-signal collector. The table describes the final alignment behavior and synthetic proof, not live-host validation. Code paths in this trace are under `plugin/` unless otherwise stated.

| Job | Reference behavior | Current behavior and evidence | Match / gap |
| --- | --- | --- | --- |
| Memory upkeep | Hourly when new signals arrive; maintain useful memory. | Hourly at minute 15, enabled for enrolled bots unless switched off. Conversation and owner-approved source receipts drive bounded updates to `mind/memory/world.md`, `experience.md` and `opinions.md`. Core memory stays owner-owned. See `precheck.mjs`, `tools/memory.mjs` and `templates/jobs/memory-upkeep.md`. | Schedule, bank and controls match within owner-approved exact read scopes; polling is off by default. Gap: app discovery needs a scheduled bot turn, not an instant wake or headless check. |
| Relationships | Hourly cited person and group pages. | Hourly at minute 30, using digest evidence and cited bank claims. Writes people/group pages and indexes under `mind/relationships/`; identity changes use owner decisions. See `tools/relationships.mjs` and `templates/jobs/relationships.md`. | Pages, identities and schedule match within owner-approved exact read scopes; polling is off by default. Gap: app discovery needs a scheduled bot turn, not an instant wake or headless check. |
| Ideas | Daily useful cards and Feed entries. | Daily at 07:00, processing new chat/approved-source evidence and due opted-in source checks; at most three cards per call, with why-now/value/citations. Durable item questions and Feed support accept, dismiss and snooze. See `ideas.mjs`, `inbox.mjs` and `templates/jobs/ideas.md`. | Cards, schedule, decisions and Feed match within owner-approved exact read scopes; polling is off by default. Gap: app discovery needs a scheduled bot turn, not an instant wake or headless check. |
| Studying | Nightly research briefs and progress notes for active goals; learning bands, review dates, retrieval prompts and inferred goal leads. | Nightly at 04:30 by default. Fair bounded research covers registered active learning, project and habit goals. Learning topics use a separate durable ledger and `goals/STUDYING.md`; leads use `goals/LEADS.md`. Read-only source scopes come from each goal. See detailed trace below. | Match: the instructions now lead with all-goal research. Scoped source reads can continue within a bounded selected batch/session and cannot complete from a remainder alone. |
| Dreaming | Nightly reflection, interactions to repair and collaboration guidance. | Nightly at 04:00, reading recent conversations, cited memory and previous portraits. Structured/Markdown tools maintain `USER.md`, dated alignment files and `latest.md`; repair suggestions enter the decision inbox. | Match: the prompt now describes the configured shared allowance, preserving existing limits. |
| Skill review | Daily new/updated skills from repeated work. | New enrollment defaults to daily at 05:00. Existing weekly/custom schedules remain until explicit migration. Repeated evidence on two days feeds a validated draft and owner-reviewed proposal; background runs never apply it. See `tools/proposals.mjs` and `templates/jobs/skill-review.md`. | Matches the agreed compatibility contract. Existing weekly cadence is a deliberate owner-control exception. Issue 43 remains out of scope. |

Times are host-local defaults and can be changed. Local no-signal prechecks avoid model sessions unless an opted-in connected-source check is due. That check needs a real bot turn, even when the provider has nothing new. A scheduled check does not promise a new artifact or message each time.

## Studying trace

### What triggers it

- The configured nightly automation runs the Study precheck.
- New or unread relevant conversation evidence can trigger learning work or lead discovery, including when no active goal exists.
- New/changed active learning-goal files, due learning topics, unreviewed due open leads and pending recovery can trigger work on a quiet day.
- Read-only research evaluates active registered goals of every kind. Still-valid unchanged briefs and unchanged no-change/blocked outcomes can be reused without a model run. Required source probes must cover every configured scope before reuse.
- A due learning review with nothing actionable is checked once and stays visibly blocked until semantic evidence, topics or schedule changes. Paused/closed/deleted goals do not receive active goal work.

Evidence: `lib/precheck.mjs`, `lib/study-inputs.mjs`, `lib/research.mjs`.

### What it reads

- Its independently receipted conversation digest and relevant work outcomes.
- Owner-written `GOAL.md`, notes, prior research brief and relevant goal deliverables.
- Existing connected/web read tools available to the bot. Exact goal-owned `research_sources` scopes use the bounded adapter. No connection or dependency is installed.
- Active learning-topic state: prerequisites, evidence history, misconceptions, mastery bands, due dates and prompts.
- Existing lead evidence and existing items, read only. Evidence is not an owner approval.

Source continuation: call research_source_read with next:true only after can_continue. The tool follows its own held cursor, retains earlier citations and verifies the chain from the beginning. Aggregate limits are 32 calls, 256,000 characters and 1,000 returned records per MCP session, including concurrent reads. Denied access clears prior source authorization; changed or omitted records keep the collection incomplete. These are observations across reads, not an atomic provider snapshot. A new session starts that selected source again; oversized scopes stay explicitly blocked/deferred rather than being claimed complete.

### What it writes

- A cited `goals/<slug>/research.md` brief and next question, a cited progress note in `notes.md`, or an explicit no-change/blocked/deferred outcome with a receipt. It never advances action/check-in checkpoints.
- Durable topic deltas plus `goals/STUDYING.md` for active learning goals. Research reading cannot establish owner mastery. Quiz delivery remains controlled by the owner's goal file.
- Inferred leads in `goals/LEADS.md`, including confidence, source evidence and confirm/reject conditions. A lead is not an approved standing goal.
- Run health, coverage receipts and reports. Unread input stays backlog; blocked/unverified contracts and source warnings retain priority. Cleanup failures are retryable health notes.

Owner edits are retained or archived before generated replacement; conflicts produce proposed output or receipt-only notes. No empty learning write is required merely because a lead-only run happened.

### What the owner sees

- Goals and the learning projection in the panel, research/outcome cards in Feed, files/notes in each goal workspace, and linked item questions for worthwhile leads.
- Task details expose real available run history, schedule/next run, local contract health and delivery state. Missing history stays labeled unavailable.
- Suggestions use the configured shared ordinary allowance and waking window. Existing one-per-day limits remain until changed; new enrollment defaults to two. Owner action approvals remain separate.

## Connected-source signals

`lib/source-signals.mjs` polls owner-selected exact read scopes for Memory upkeep, Relationships and Ideas. `source_signal_control` is off by default and uses the existing owner-bound item question and typed fallback. The bot identity and configuration revision fence each page and cache publication. Scopes never connect an account or expand goal/action permissions. Goal-specific research remains separately scoped.

Prechecks inspect only local configuration, cursors, due periods and stored conversation activity for this collector. A due check starts the existing job's real bot turn. `source_signal_collect` uses that supported bot context for inventory and reads, then replaces the prepared digest batch before processing. Positive reports for a source-due precheck require the collection phase or its explicit local-only deferred result. Missing MCP session identity or unavailable Orca run history skips app reads and records an actionable health gap; local work continues, polling stays due and the next run retries. Hourly jobs become due in a new hourly period; Ideas uses a host-local calendar day. Custom schedules remain unchanged, and resumable cursors wait for an eligible job turn.

The agent step has a ten-second/five-scope budget, two pages/50 records/32,000 characters per scope, an overlap lease and durable page-plus-record cursors. Publication precedes cursor advancement; replay deduplicates stable records. Every job retains separate consumption receipts, and failed reports leave input unread.

**Known upstream gap:** Orca exposes bot-scoped connector reads only through a real bot chat, not a supported headless caller. There is no instant connected-record wake and no cheap determination that apps are unchanged before starting a bot turn. Opted-in periodic checks can use a model turn even when nothing changed. A supported headless bot-scoped connector inventory/read would close this gap without impersonating a chat. No such capability is invented here.

Source cache admission has a 1,024 source/job-reference cap and refuses to evict existing input at the shared 2,048-reference/32 MiB limit. Processed metadata can compact after an hour, retaining bounded consumed identities for 90 days. The existing 14-day text-retention horizon reports unprocessed losses. Revoking scopes clears their unread entries and prepared source batches; unchanged scopes keep their queues and cursors while preserving unrelated chat receipts and owner artifacts. Partial, unknown, unsupported and unavailable provider results remain explicit warnings; reaching a cursor's end describes observed records, not an atomic snapshot or unavailable history.

Synthetic tests cover item-button approval, source-due bot turns for all three jobs, independent consumption, unchanged-record deduplication, local-only prechecks, bot-turn collection, continuation across restarts, overlap/lease recovery, in-flight revocation, account/scope failures, cache backpressure, bot identity fencing, failed-run retry and bounded repeated polling. No live account or host enrollment is used.

## Field issue 39

Current-main regressions already cover meaningful no-goal lead discovery versus quiet skips, unread Dream coverage/status/continuation, and no-change hourly upkeep report suppression plus protected retention. The final proof includes those existing regression tests plus an integrated quiet Study run covering all three goal kinds, research briefs/progress notes, learning projection, inferred leads and owner-file/checkpoint preservation. Retained digest duplication remains separately tracked in issue 40; issue 43 and the other follow-up issues are not part of this alignment work.

Quiet research probes read at most 20 calls within 15 seconds. Larger source chains retain bounded cursor and observation-hash state across nights; an unchanged prefix never attests to its unread tail. Quiet scheduled prechecks can wait for these probes instead of starting a model turn each night. State binds to the goal, notes, exact scopes and reviewed receipt, and is invalidated by changed inputs or permissions. Explicit manual refresh remains available.
