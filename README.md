# orca-goals

A background mind for Orca bots. Six jobs keep cited memory, people and groups, ideas, goal research, reflections and reusable skill proposals in files you can inspect. They use the bot’s existing tools. They do not connect accounts, grant themselves permission or apply a proposed skill.

Schedules below are defaults in the host’s time zone. Cheap prechecks skip model sessions when local inputs are quiet and no approved source check is due. Connected-source checks need a real bot turn, even when the app ultimately has no new records. A scheduled check does not promise a new file or message every time.

## 1. Memory upkeep

**When:** hourly at minute 15, when local activity, unread evidence or an opted-in source check is due.

**Reads:** the bot’s conversation digest, any owner-approved source observations, and existing cited claims. **Writes:** a separate memory bank under `mind/memory/`: `world.md`, `experience.md` and `opinions.md`, with source dates, speakers, scopes and uncertainty. It preserves omitted claims and compacts older inferred material with its evidence.

Connected-source polling is **off by default**. After the owner approves exact read scopes, a due check starts a scheduled bot turn to read them, without needing a new chat. It may find nothing new. It does not replace Orca’s native memory upkeep or rewrite `MEMORY.md`, `memory/` or core identity files. The owner can correct or exclude a claim, inspect its evidence, or switch this job off through `memory_control`. Explicit corrections win over inference.

## 2. Relationships

**When:** hourly at minute 30, when local activity, unread evidence or an opted-in source check is due.

**Reads:** the digest (including any approved connected-source observations) and cited memory-bank observations. **Writes:** person and group pages, membership evidence and indexes under `mind/relationships/`.

With owner-approved read scopes, this job checks them in its next due scheduled bot turn. Without them, it uses chat activity. It does not search unselected accounts or crawl beyond an approved scope. Same display names from different sources remain distinct; no evidence means no invented person, group or relationship. Owner-controlled merges, corrections, exclusions and restores use item approval questions. Deleted or owner-edited pages are protected. The job never contacts anyone. `relationship_control` includes a per-bot off switch.

## 3. Ideas

**When:** daily at 07:00, skipping when local inputs are quiet and no opted-in source check is due.

**Reads:** the digest and existing Feed/decisions. **Shows:** cited Ideas with why now, expected value and an optional active goal. Full details are in `mind/ideas/`; cards appear in the panel’s Feed and durable owner-decision inbox.

Ideas can read approved connected sources during its daily bot turn; polling is otherwise off. New app records cannot wake it instantly. Repeated, rejected and resolved ideas stay quiet. Accept starts a discussion, not an action or a standing goal. Dismiss retains the rejection; Not now snoozes that card for seven days. `ideas_control` changes the per-bot switch and delivery preferences through an owner approval question.

Compatible new Ideas can share one item post, with a separate question and answer for each. Pausing a goal holds its queued Ideas; resume can deliver still-current ones. Closing/completing the goal archives them. Unanswered Ideas expire after 30 days. Full archives are bounded; small identity and posted-answer records preserve deduplication and late-answer verification.

## 4. Studying

**When:** nightly at 04:30. Quiet days still get due goal research or learning review; unchanged valid work can be reused without a model run. No active goals does not disable lead discovery: new/unread chat evidence or a due open lead can still make the job useful. With neither, it skips.

**Reads:** relevant conversation evidence, active goal instructions and notes, prior research, relevant deliverables, learning-topic history and existing leads. For every selected active **learning, project or habit goal**, it can use the connected/web read tools already available to the bot. Exact `research_sources` scopes in `GOAL.md` use guarded, bounded source reads. This is goal-specific research, not an automatic connected-app watcher.

**Writes or records:**

- A cited `goals/<slug>/research.md` brief and next question, a cited progress note in `notes.md`, or an explicit no-change, blocked or deferred outcome.
- Learning-topic records and `goals/STUDYING.md`: mastery bands, next-review dates, retrieval prompts, prerequisites and misconceptions. Research reading cannot prove the owner mastered a topic. The owner’s `quiz: on` flag is required before quizzing in chat.
- `goals/LEADS.md`: inferred standing-goal leads with confidence, cited evidence and confirm/reject conditions. A lead never creates or runs a goal by itself.

Quiet research probes stop at 20 reads or 15 seconds. If they cannot check an entire source chain, the goal stays due and can run every night, even when its observed prefix is unchanged. Unknown completeness survives continuation. Durable probe state across nights is tracked in [issue 64](https://github.com/omarshahine/orca-goals/issues/64). An older fingerprint format gets one verification run before quiet reuse; a prefix is never treated as proof about an unread tail.

Research is on by default. The owner can switch only this phase off through `research_control` and its item question; learning review and check-ins keep their own controls. Research uses fair batches and leaves deferred goals due. Partial source reads can continue with `research_source_read` and `next: true` within the selected batch/session. Earlier citations remain available; a remainder alone cannot masquerade as complete. Source work is bounded to 32 calls, 256,000 characters and 1,000 returned records per session. If less than the normal 64,000-character read allowance remains, collection stops with its cursor and a continue-next-session reason, without marking unread records omitted. Over-budget, omitted, changed, unknown-completeness or unavailable input stays blocked/deferred; a new session starts that selected source again.

Study does not execute action adapters or advance a goal’s action/check-in checkpoint. Paused, closed and deleted goals are excluded. Owner notes and instructions remain protected. A due review with nothing actionable stays visibly blocked until its evidence, topics or schedule changes, rather than producing an empty nightly update.

## 5. Dreaming

**When:** nightly at 04:00, when relevant conversation evidence exists.

**Reads:** recent chats, relevant cited memory, the current owner portrait and previous reflection. **Writes:** `USER.md`, dated files under `dreams/alignment/` and `latest.md`. Reflection covers the owner portrait, collaboration guidance, current frictions, relationship guidance and interactions to repair.

Claims keep citations, source dates and uncertainty. Stable claims need no nightly rewrite; owner corrections and deletions win. Proposed instruction changes, memory removals and repairs go to the decision inbox. Dream does not edit core memory or identity files itself.

Unread digest input is reported as backlog and remains available for continuation. Blocked work, failed reads and publication conflicts stay visible alongside that backlog; writing a portrait is not proof that all input was processed.

## 6. Skill review

**When:** daily at 05:00 for new enrollment. Existing weekly/custom schedules stay intact until the owner explicitly chooses a change. The **Use daily Skill review on existing bots** setting opts an existing weekly job into daily review when reconciling; a time-only edit keeps it weekly.

**Reads:** recent conversation/work evidence, live skills and earlier proposals. **Writes:** proposed skills under `proposals/skills/`, never directly into `skills/`.

Repeated work on at least two different days can justify a draft. An already available skill-creator may help draft; otherwise the bot drafts locally. `skill_validate` supplies static feedback and `skill_draft` queues the validated proposal through the existing owner-decision flow. Background review may introduce three new skill proposals in a rolling seven days. Revisions of a pending draft reuse its slot. Drafts requested in a verified owner chat are outside that background allowance; this grants no application or publishing permission. Static checks are a review aid, not a safety guarantee.

The owner reviews and explicitly requests application of the exact proposed content. Same-name revisions bind the live content hash; owner edits make an older review stale. Existing `proposal_write` and `proposal_decide` interfaces remain available. No skill is installed, published or applied automatically.

## Goals and owner decisions

A goal is a standing objective, such as checking assigned issues each day and deciding what to do next. Discuss it in the bot’s chat. Explicit or implied intent can become a cited candidate; the bot previews the outcome, source scope, cadence and any required access before asking for approval on an Orca item.

Every gated approval is a question with **Approve** and **Not now** buttons. The owner’s answer must bind to that exact ask and its current arguments. The exact typed approval phrase remains a fallback. A model-supplied quote or ordinary chat yes does not authorize an action.

Goal workspaces keep `GOAL.md`, `notes.md`, `files/`, `hidden_files/` and `crons/`. Existing direct goal tools and Markdown interfaces remain supported. Optional check-ins save inputs and checkpoint safely: overlapping/stale runs are rejected, interrupted commits recover, and one scheduled result counts per cadence. Run now remains a separate manual run.

Pause stops scheduled work while retaining cadence. Stop closes the goal. Completion records an outcome; one level of subgoals is supported without inventing child success. Mute holds new goal-owned notifications while work continues, and does not invalidate an already-posted question. Parent and child permissions remain separate. Repeated no-change check-ins may propose retirement; only the owner can approve it.

Goals are read-only by default. Outward actions require a separately approved, expiring grant for each supported kind and exact scope. The current adapters cover GitHub issue comments and allowed labels on exact issues, with account, budget and idempotency checks. A goal, idea, source citation or skill proposal grants none of that authority.

### Owner tool reference

If chat-to-goal setup is interrupted, `goal_setup_status` lists saved candidates and progress. Resume with the same candidate ID; saved approval survives a new owner chat and recovery avoids duplicate items/jobs. An unapproved plan is immutable: use `goal_setup_cancel`, then draft its replacement.

`goal_action_status` shows grants and recent intents. After an uncertain provider write, `goal_action_recover` reads provider evidence to settle the outcome and never repeats the write. If evidence cannot settle it, the owner can approve `goal_action_abandon`; abandonment retains the audit trail and keeps the allowance spent, without repeating or undoing the action. `goal_action_revoke` uses the owner question flow to block future dispatches. Already-sent requests cannot be recalled.

`topic_read` returns stable topic IDs, revisions, history and paged evidence; `include_archived: true` includes retired topics. `topic_upsert` creates or updates a topic at its current revision. `topic_archive` retires a topic with its live revision and a reason, keeping its history. Omitting it from `study_write` does not archive it, and a legacy snapshot cannot reopen it. New cited evidence for an archived topic is retained with a warning.

## Panel and delivery

The **Background mind on this host** panel shows goals, learning state, pending decisions, Feed and job health for selected bots. Task details show the saved schedule/next run, up to 20 real available run-history rows, local contract health, delivery decisions and existing goal grants. Unsupported history stays labeled unavailable. Overview history can be cached for up to five seconds; opening task details always fetches fresh available history. Controls pause/resume the background mind and run supported jobs now.

Feed includes Ideas, research, reflections and outcomes. Opening details or marking helpfulness is feedback, not acceptance. The panel is scoped to this host; it does not infer which bot owns an open chat. Separate installations keep separate data and delivery allowances.

The inbox retains overnight suggestions and delivers them during the waking window (08:00–20:00 by default). New enrollment allows two ordinary posts per bot/day; existing one-per-day limits and custom schedules are preserved. The owner can choose 0–2 and a time zone/window. Zero holds proactive Ideas, lead, proposal, repair and memory-removal cards; owner action approvals remain available. Retirement approvals rank first and do not spend the ordinary allowance.

Delivery spends a slot only after a confirmed item ask. Lost responses recover by the original ask rather than assuming success. Read failures are retried over time before quarantine; quarantined sources can be offered again, with the older post visible in health. Ordinary caps are per bot on this host, not global across installations, and the plugin does not claim a reliable conversation-idle signal.

No-change hourly memory upkeep records local health without another report. Changed/error upkeep reports have protected retention; cleanup failures add a retryable health note rather than undoing completed work or blocking another job. Owner-edited files and older unmarked reports remain protected.

## Install and update

Requirements: Orca **1.4.283+**, its CLI, Node.js **20.6+**, and an Orca bot. Claude, Codex and Copilot bots are supported, with macOS/Windows command handling. Install separately on each host that runs bots.

```sh
orca plugin install omarshahine/orca-goals --ref main
orca plugin update omarshahine.goals
```

Review the plugin’s approval request. It runs trusted code on that host. Nothing in this README authorizes installation, enrollment or connecting an account on another host.

In plugin settings, **Bots** defaults to `@enrolled`, managing existing enrolled homes. Select additional bots explicitly and run **orca-goals: Enroll or reconcile bots**. An empty selection manages none. From a source checkout you can preview before applying:

```sh
node plugin/scripts/enroll.mjs --bot ExampleBot
node plugin/scripts/enroll.mjs --bot ExampleBot --apply
```

Enrollment installs the runtime and job templates, creates the six job automations plus inbox delivery, registers the bot’s `orca-goals` MCP tools and proposes a SOUL line for owner review. Updates refresh enrolled runtimes/templates and reconcile default-on memory, relationships and Ideas, preserving custom schedules and explicit off switches. Use reconcile for setup recovery or after changing job settings. Existing weekly Skill review and ordinary delivery limits do not silently become less restrictive.

Pause/resume and Run now remain in the command palette and panel. Unenroll before removing a bot from the selection; unenrollment removes jobs/runtime while keeping its owner files and work history. Dream/Study/Skill review time, model/effort and Node-path settings remain available; other agents can keep their own model or use explicit overrides.

### Existing development installs

Keep enrolled bot homes intact. Unload the old development folder, preview settings migration, then apply it using the actual Orca user-data directory:

```sh
orca plugin dev unload <old-folder>
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>"
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>" --apply
```

Migration copies saved plugin settings to `omarshahine.goals`, preserves the source and refuses conflicting destination settings, symbolic links in settings paths. Preview is read-only, and an interrupted exclusive copy can be retried. It does not move bot data, approvals, automations or the MCP registration. Then install from Git and review the new plugin identity’s request.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Bots | `@enrolled` | Already enrolled bots; replace with comma-separated names to enroll more, or empty to select none |
| Background model | Empty | Intentional global override when the per-job value is `default` or empty |
| Background effort | Empty | Intentional global override when the per-job effort is `default` or empty |
| Other agent models | Empty | Overrides as `agent=model:effort`; otherwise uses the bot's model |
| Node path | Automatic | Absolute Node executable path if detection needs an override |
| Dream time | `04:00` | Daily, in the host's time zone |
| Study time | `04:30` | Daily, in the host's time zone |
| Use daily Skill review on existing bots | `false` | Explicitly migrate weekly jobs to daily when reconciling, including legacy weekday settings |
| Skill review frequency or weekday | `DAILY` | Daily for new enrollment, or a weekday (`MO`–`SU`); existing schedules stay intact on upgrade |
| Skill review time | `05:00` | In the host's time zone |

Each Claude job has its own model and effort settings. They start as `default`, which resolves to an intentional Background override first, otherwise to the values below:

| Jobs | Model default | Effort default | Reason |
| --- | --- | --- | --- |
| Memory upkeep, Relationships, Inbox delivery | `claude-sonnet-5-5` | `medium` | Frequent reading and delivery jobs use the cheaper model |
| Dream, Study, Ideas, Skill review, Goal check-ins | `claude-opus-5-5` | `high` | Judgment jobs use Opus |

An explicit per-job ID or effort wins over the global override, even when it equals a listed default. The old plain `sonnet` global value and its medium effort are treated as legacy defaults. Clear a per-job value to use the corresponding Background fallback. Clear both model values to run on the bot's own agent, model and effort. Other agents keep their Other agent models behavior; Claude job settings do not apply to them.

On activation or reconcile, a recorded plugin-applied plain `sonnet` default from before per-job requests moves to these per-job defaults. A direct owner pin to plain `sonnet` is preserved when the saved plugin launch was different. Other existing model choices, including versioned Sonnet IDs and direct automation edits, stay intact until the owner changes that job's settings. Existing schedules stay intact. Use the palette's Pause, Resume and Run now commands as needed.

## Optional connected-source signals

Ask the bot to call `source_signal_control` with an Orca item number, `enabled: true`, and up to five exact read scopes. For example, select an existing connected Gmail thread with service `gmail`, resource `gmail:thread:fixture`, and account `reader@example.com`. The tool returns a question with **Approve** and **Not now** buttons. Only the owner's authenticated answer bound to that ask, or the exact typed fallback, can save the selection. `source_signal_status` shows this bot's scopes and collection progress. Changing scopes or switching an active configuration off requires the same approval. Disabling an unconfigured collector returns its disabled status without an ask. Removed or disabled scopes are cleared from job queues; unchanged scopes keep queued input and cursors; existing memory, pages and Ideas remain owner-controlled. Retained blobs and backups follow their retention policy, so this is not secure erasure.

The selection applies to this bot's Memory upkeep, Relationships and Ideas. It grants no permission to connect accounts, send messages, execute actions or widen a goal's research/action scope. Existing adapters read exact Gmail messages/threads, calendar events, Google files, Slack references, Linear issues, GitHub issues and Orca chats/items where supported. Accounts must already be connected, and pinned accounts are checked against live adapter responses. Adapters that cannot verify an account reject account pins and leave that identity unknown. No source is selected automatically on upgrade.

Prechecks use only local source cursors, due times and conversation activity. They never read connected apps for this collector. When a check is due, the existing automation starts a real bot turn. Its first step, `source_signal_collect`, uses the supported bot connector inventory and bounded reads, then refreshes the digest for `digest_read`. It never borrows or fabricates a chat identity. Scheduled completion is bound to the matching live automation session and precheck ID. Both panel Run now and Orca’s automation Run now use a verified manual-trigger run of the same bot-owned automation. A manual turn binds a fresh isolated snapshot of available input and required artifacts without replacing scheduled health or coverage; approved source collection then refreshes its input in that turn; Orca manual run rows need no `precheckResult`. If the MCP process lacks `ORCA_AGENT_SESSION_ID`, or Orca run history cannot be read, only connected-app collection is skipped with no app reads. Local/chat work continues and health records a coverage gap with the missing piece and recovery step. The next run retries. Restart or reconcile the bot MCP launch with its inherited session environment, or restore automation run-history access. The plugin passes its inherited environment to tools; it cannot reconstruct a session ID stripped by the launcher. A mismatched or stale run still cannot complete another run’s collection. No new automation is installed.

Memory upkeep and Relationships become due in a new hourly period; Ideas becomes due on a new host-local calendar day. Pending cursors can continue at the next eligible scheduled turn after a minute. Existing custom schedules stay intact: a due check waits for that job to run. Each turn reads at most five scopes within ten seconds, with at most two provider pages, 50 records and 32,000 source characters per scope. Page-plus-record cursors survive interruption, and a lease rejects overlapping or stale publication. Each job keeps independent consumption receipts. Disabled jobs receive no fresh source records; paused bots do not collect sources. Run now still prepares local inputs and starts the bot, with source reads performed only in that turn.

**Current gap:** Orca has no supported headless bot-scoped connector read. Connected-app changes are discovered during a scheduled bot turn, not as an instant wake or a cheap precheck signal. Opting in can therefore start a model turn for a periodic check even when nothing changed. An upstream headless read capability would let these checks quiet-skip without that turn. Off-by-default behavior is unchanged.

Stable observed records are deduplicated across polls. Source text is stored once in shared coverage blobs, with at most 1,024 source/job references and the existing 2,048-reference/32 MiB shared cache ceiling. Intake stops rather than evicting existing unread input when full. Processed source references can compact after an hour; compact consumed identities survive up to 90 days under existing bounds. Unread sources retain the existing 14-day policy with explicit retention gaps. Provider cursors can shift as data changes, and some adapters cannot attest completeness or resume; fetched observations never prove a snapshot or full history. Failed/blocked jobs keep their input unread. A warning does not claim unseen records were read; local due checks can still require a later scheduled bot turn to retry.

## Configure research sources

The owner can add up to five exact read scopes to a goal's `GOAL.md` frontmatter. For example:

```yaml
research_sources: [{"service":"gmail","resource":"gmail:thread:fixture","account":"owner@example.com"}]
```

`research_source_read` accepts the selected source index, checks the bot's live connection and account, and returns untrusted cited evidence. Follow `next: true` within the selected research batch to continue a partial source. Goal research retains bounded fingerprint reuse where its existing runtime context supports the read. Quiet probes resume across nights within the same 20-read/15-second precheck limits; their unread tails stay due without starting another model turn on each night. Changed goal inputs, scopes or permissions invalidate progress. Explicit manual refresh remains available. Unprobed or unavailable scopes stay due. The separate source-signal collector does no connected reads from its precheck. Sources outside the scopes are not crawled. This setting does not connect an account or grant access. Without a scope, research can use the goal context and the bot's already permitted read/web tools.

## Backfill and troubleshooting

An adapter that cannot attest full source coverage adds an incomplete-coverage warning; a successful read is not labeled a failed source read. Actual unavailable reads and cache failures still show as `source_failure`.

Job health distinguishes quiet skips, unread backlog, `history_gap`, failed source reads, consent failures, timeouts, blocked work and missing reports. Artifact-producing job turns call `run_context` before reading inputs or writing artifacts. It joins the Orca launch session to its actual automation invocation and immutable precheck baseline; an overlapping Run now cannot replace another report’s baseline. Up to 128 invocation records are retained. Missing invocation metadata or unsupported history produces an artifact-unverified report with a warning; consumed coverage, watermarks and local completion still commit against the captured input snapshot. Existing report calls use the latest local precheck; abandoned ledger entries do not block them. A late bound report commits its own consumed input while retaining newer pending work and live health. Check the panel's runtime stamp and reconcile after an incomplete upgrade. Reports and saved receipts help distinguish a failed run from a publication or cleanup warning.

Prechecks catch up within a read budget. For Codex and Copilot bots, the first Dream/Study window is 48 hours; Skill review uses seven days. To prepare older conversation context from a source checkout on the bot's host:

```sh
node plugin/bin/precheck.mjs --bot ExampleBot --job dream --backfill --since 30d
node plugin/bin/precheck.mjs --bot ExampleBot --job study --backfill --since 30d
```

The copied `mind/bin/precheck.mjs` in the bot home supports the same flags. `--since` accepts durations such as `30d`/`48h` or an ISO date. Backfill reads eligible human chats without the scheduled read budget, prints progress to stderr and JSON to stdout, and prepares a digest. It does not run the model job. Use its Run now command afterwards or wait for the schedule. Automation-only chats are excluded. Claude bots use local transcripts and do not support this flag.

On Windows, install Node on the host running the bot. Node path must name the executable, not a directory or shell launcher. Reconcile if its location changes. Commands handle spaces and the host shell; paths containing shell metacharacters may be refused. Symlink tests require Developer Mode or equivalent privileges and otherwise skip.

If a gated tool reports a missing session ID, check that the agent passes `ORCA_AGENT_SESSION_ID` to MCP servers (Claude uses its own session context). Approval stays unavailable until that launch context exists. A Run now session that cannot be matched to real automation history reports a warning rather than claiming a manual result.

For a damaged check-in receipt, move the named file out of `goals/<slug>/hidden_files/checkins/` or trash it, then let a fresh check-in commit and report. Keep valid receipts for replay and audit. A note retained only in its receipt is not automatically restored because its absence may be an owner edit. Restore a damaged source archive before retrying publication; owner corrections and exclusions remain available.

## Privacy and files

The plugin reads enrolled bots' configuration, memory, skills, goal files and recent conversations, plus exact connected-source records only after the owner approves their scopes. Claude conversations are read from local transcripts; other agents use `orca agent read`. Prechecks build local digests and skip jobs when there is no new work. The model running a background job receives the material it reads under that agent's provider and privacy settings. There is no separate plugin analytics service.

In each bot home it writes `USER.md`, `dreams/`, `goals/`, `proposals/`, read-only automation mirrors in `cron.d/`, and runtime, digests, reports, job templates, memory/relationship banks, Ideas, Feed and versioned state in `mind/`. The shared `~/.orca-goals/USER-CORE.md` is created once and then belongs to you. Existing owner files are preserved. The plugin does not write `SOUL.md`, `MEMORY.md`, `memory/`, `skills/`, `AGENTS.md`, `CLAUDE.md` or `bot.json`; it proposes changes for you to approve instead.

Reports can queue an owner decision item, with deduplication, quiet hours and a daily limit. The inbox and receipts live in versioned state; linked decision text is under `mind/inbox/`, and approval context is under `mind/approvals/`. Background jobs cannot approve on their own. They may deliver a saved question and record the owner’s authenticated answer bound to that exact ask, including Yes to confirm a lead for discussion. Goal creation and execution still require their separate interactive approval gates. Keep bot homes and their backups private: digests and generated files may contain personal information from conversations.

## Uninstall

First run **orca-goals: Unenroll bots** while your Bots setting still lists the enrolled bots. This removes their plugin automations, MCP registrations and copied runtime. It keeps portraits, dreams, goals, proposals, mirrors, reports, digests, source archives, coverage state and the shared core.

Find the plugin key with `orca plugin list`, then remove it:

```sh
orca plugin uninstall <plugin-key>
```

For a development load, use `orca plugin dev unload <plugin-key>` instead. Uninstalling without unenrolling leaves the independent bot jobs and MCP registrations behind. Remove retained files yourself if you no longer want them.

## Development

From the repository root:

```sh
node scripts/check-personal-data.mjs
node --test 'plugin/test/*.test.mjs'
node --test plugin/test/ scripts/test/
orca plugin test plugin
orca plugin validate plugin
orca plugin check plugin
```

The Orca suite includes panel tests. The real historical upgrade proof requires full Git history; a shallow checkout reports that single proof as skipped until the history is fetched. CI fetches the full history and runs it. On Windows, use double quotes around the Node test glob. The privacy guard accepts the exact public hosting-service and agent noreply mailboxes used by web merges and co-author trailers, plus GitHub users.noreply identities. Personal and unapproved noreply addresses remain blocked. Tests use synthetic homes and fake source responses; they do not enroll or connect a real bot. See [the design](docs/design.md) for storage and approval contracts. Licensed under [MIT](LICENSE).

## Scope and further detail

Connected-source signals now feed Memory upkeep, Relationships and Ideas only when the owner opts in. Polling reads exact selected resources through existing adapters. It is not a webhook stream, an account-wide search, or a promise of full provider history. Partial, omitted, unsupported, timed-out and unavailable collection remain visible in job health. Discovery happens in scheduled bot turns; the headless-read limitation above remains an explicit gap. Existing follow-up issues remain separate.

See [the job comparison and Studying trace](docs/job-alignment.md) for the verified behavior and planned gap, and [the design and interface reference](docs/design.md) for storage, tool contracts, compatibility and delivery details. Existing follow-up issues remain separate from this alignment work.


### Retained digests and legacy hourly reports

After a job commits all chunk receipts, its unchanged generated daily digest can become a compact source index at the same dated Markdown path. Source links point to the shared content-addressed JSON, with provenance and UTF-16 ranges. Other jobs retain independent receipts. Owner edits and pending backfill copies stay intact. Source links are subject to the existing 14-day and capacity limits; an expired link does not imply complete retained history.

Legacy unmarked hourly reports are never automatically classified as generated. To clean up the active report directory, preview candidates with `node plugin/scripts/legacy-upkeep.mjs --home /path/to/bot-home` and save the JSON outside the repository. Review the reports and keep only the selected rows in that JSON, then run the same command with `--approved /path/to/reviewed.json`. Changed or missing reports invalidate approval. Approved reports move intact to `mind/reports/owner-reviewed/`; this step frees the active report directory, not disk space. After checking that archive, the owner can move selected archived files to the operating system Trash.
