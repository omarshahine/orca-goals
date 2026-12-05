# Six-job reference alignment

Audit baseline: `04e0180`, including the merged parity implementation. The table describes the final alignment behavior and synthetic proof, not live-host validation. Code paths in this trace are under `plugin/` unless otherwise stated.

| Job | Reference behavior | Current behavior and evidence | Match / gap |
| --- | --- | --- | --- |
| Memory upkeep | Hourly when new signals arrive; maintain useful memory. | Hourly at minute 15, enabled for enrolled bots unless switched off. Conversation digest receipts drive bounded updates to `mind/memory/world.md`, `experience.md` and `opinions.md`. Core memory stays owner-owned. See `precheck.mjs`, `tools/memory.mjs` and `templates/jobs/memory-upkeep.md`. | Schedule, bank and controls match. Gap: connected-app-only changes are not collected as signals. |
| Relationships | Hourly cited person and group pages. | Hourly at minute 30, using digest evidence and cited bank claims. Writes people/group pages and indexes under `mind/relationships/`; identity changes use owner decisions. See `tools/relationships.mjs` and `templates/jobs/relationships.md`. | Pages, identities and schedule match. Gap: connected-app-only changes are not collected as signals. |
| Ideas | Daily useful cards and Feed entries. | Daily at 07:00, new digest evidence only; at most three cards per call, with why-now/value/citations. Durable item questions and Feed support accept, dismiss and snooze. See `ideas.mjs`, `inbox.mjs` and `templates/jobs/ideas.md`. | Cards, schedule, decisions and Feed match. Gap: connected-app-only changes are not collected as signals. |
| Studying | Nightly research briefs and progress notes for active goals; learning bands, review dates, retrieval prompts and inferred goal leads. | Nightly at 04:30 by default. Fair bounded research covers registered active learning, project and habit goals. Learning topics use a separate durable ledger and `goals/STUDYING.md`; leads use `goals/LEADS.md`. Read-only source scopes come from each goal. See detailed trace below. | Match: the instructions now lead with all-goal research. Scoped source reads can continue within a bounded selected batch/session and cannot complete from a remainder alone. |
| Dreaming | Nightly reflection, interactions to repair and collaboration guidance. | Nightly at 04:00, reading recent conversations, cited memory and previous portraits. Structured/Markdown tools maintain `USER.md`, dated alignment files and `latest.md`; repair suggestions enter the decision inbox. | Match: the prompt now describes the configured shared allowance, preserving existing limits. |
| Skill review | Daily new/updated skills from repeated work. | New enrollment defaults to daily at 05:00. Existing weekly/custom schedules remain until explicit migration. Repeated evidence on two days feeds a validated draft and owner-reviewed proposal; background runs never apply it. See `tools/proposals.mjs` and `templates/jobs/skill-review.md`. | Matches the agreed compatibility contract. Existing weekly cadence is a deliberate owner-control exception. Issue 43 remains out of scope. |

Times are host-local defaults and can be changed. No-signal prechecks avoid model sessions. A scheduled check does not promise a new artifact or message each time.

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

## One known gap: connected-source signals

`lib/sources.mjs` has guarded read adapters and `sourceCoverageSession`, but the latter has no production consumer. Only goal-specific research calls `createSourceReader`. Other jobs do not poll owner-selected connected sources or receive a connected-event signal stream.

The next PR will add per-bot read scopes selected by the owner, off by default and approved through an item question. A bounded and resumable collector will retain independent coverage per job. It will not auto-connect accounts or widen goal/action scopes. This approved separation keeps the current PR focused on Study and truthful documentation; the collector starts only after this PR merges.

## Field issue 39

Current-main regressions already cover meaningful no-goal lead discovery versus quiet skips, unread Dream coverage/status/continuation, and no-change hourly upkeep report suppression plus protected retention. The final proof includes those existing regression tests plus an integrated quiet Study run covering all three goal kinds, research briefs/progress notes, learning projection, inferred leads and owner-file/checkpoint preservation. Retained digest duplication remains separately tracked in issue 40; issue 43 and the other follow-up issues are not part of this alignment work.
