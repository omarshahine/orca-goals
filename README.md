# orca-goals

A background mind for Orca bots. Six jobs keep cited memory, people and groups, ideas, goal research, reflections and reusable skill proposals in files you can inspect. They use the bot’s existing tools. They do not connect accounts, grant themselves permission or apply a proposed skill.

Schedules below are defaults in the host’s time zone. Cheap prechecks skip model sessions when nothing relevant changed. A scheduled check does not promise a new file or message every time.

## 1. Memory upkeep

**When:** hourly at minute 15, when new chat activity or unread conversation evidence exists.

**Reads:** the bot’s conversation digest and existing cited claims. **Writes:** a separate memory bank under `mind/memory/`: `world.md`, `experience.md` and `opinions.md`, with source dates, speakers, scopes and uncertainty. It preserves omitted claims and compacts older inferred material with its evidence.

This job wakes on **chat activity only today**, not on changes in connected apps. It does not replace Orca’s native memory upkeep or rewrite `MEMORY.md`, `memory/` or core identity files. The owner can correct or exclude a claim, inspect its evidence, or switch this job off through `memory_control`. Explicit corrections win over inference.

## 2. Relationships

**When:** hourly at minute 30, when new chat activity or unread conversation evidence exists.

**Reads:** the digest and cited memory-bank observations. **Writes:** person and group pages, membership evidence and indexes under `mind/relationships/`.

This job also wakes on **chat activity only today**. It does not scan connected apps for new contacts or messages. Same display names from different sources remain distinct; no evidence means no invented person, group or relationship. Owner-controlled merges, corrections, exclusions and restores use item approval questions. Deleted or owner-edited pages are protected. The job never contacts anyone. `relationship_control` includes a per-bot off switch.

## 3. Ideas

**When:** daily at 07:00, skipping when no new relevant chat signal arrived.

**Reads:** the digest and existing Feed/decisions. **Shows:** cited Ideas with why now, expected value and an optional active goal. Full details are in `mind/ideas/`; cards appear in the panel’s Feed and durable owner-decision inbox.

Ideas wake on **chat activity only today**, not connected-app changes. Repeated, rejected and resolved ideas stay quiet. Accept starts a discussion, not an action or a standing goal. Dismiss retains the rejection; Not now snoozes that card for seven days. `ideas_control` changes the per-bot switch and delivery preferences through an owner approval question.

Compatible new Ideas can share one item post, with a separate question and answer for each. Pausing a goal holds its queued Ideas; resume can deliver still-current ones. Closing/completing the goal archives them. Unanswered Ideas expire after 30 days. Full archives are bounded; small identity and posted-answer records preserve deduplication and late-answer verification.

## 4. Studying

**When:** nightly at 04:30. Quiet days still get due goal research or learning review; unchanged valid work can be reused without a model run. No active goals does not disable lead discovery: new/unread chat evidence or a due open lead can still make the job useful. With neither, it skips.

**Reads:** relevant conversation evidence, active goal instructions and notes, prior research, relevant deliverables, learning-topic history and existing leads. For every selected active **learning, project or habit goal**, it can use the connected/web read tools already available to the bot. Exact `research_sources` scopes in `GOAL.md` use guarded, bounded source reads. This is goal-specific research, not an automatic connected-app watcher.

**Writes or records:**

- A cited `goals/<slug>/research.md` brief and next question, a cited progress note in `notes.md`, or an explicit no-change, blocked or deferred outcome.
- Learning-topic records and `goals/STUDYING.md`: mastery bands, next-review dates, retrieval prompts, prerequisites and misconceptions. Research reading cannot prove the owner mastered a topic. The owner’s `quiz: on` flag is required before quizzing in chat.
- `goals/LEADS.md`: inferred standing-goal leads with confidence, cited evidence and confirm/reject conditions. A lead never creates or runs a goal by itself.

Research is on by default. The owner can switch only this phase off through `research_control` and its item question; learning review and check-ins keep their own controls. Research uses fair batches and leaves deferred goals due. Partial source reads can continue with `research_source_read` and `next: true` within the selected batch/session. Earlier citations remain available; a remainder alone cannot masquerade as complete. Source work is bounded to 32 calls, 256,000 characters and 1,000 returned records per session. Over-budget, omitted, changed, unknown-completeness or unavailable input stays blocked/deferred; a new session starts that selected source again.

Study does not execute action adapters or advance a goal’s action/check-in checkpoint. Paused, closed and deleted goals are excluded. Owner notes and instructions remain protected. A due review with nothing actionable stays visibly blocked until its evidence, topics or schedule changes, rather than producing an empty nightly update.

## 5. Dreaming

**When:** nightly at 04:00, when relevant conversation evidence exists.

**Reads:** recent chats, relevant cited memory, the current owner portrait and previous reflection. **Writes:** `USER.md`, dated files under `dreams/alignment/` and `latest.md`. Reflection covers the owner portrait, collaboration guidance, current frictions, relationship guidance and interactions to repair.

Claims keep citations, source dates and uncertainty. Stable claims need no nightly rewrite; owner corrections and deletions win. Proposed instruction changes, memory removals and repairs go to the decision inbox. Dream does not edit core memory or identity files itself.

Unread digest input is reported as backlog and remains available for continuation. Blocked work, failed reads and publication conflicts stay visible alongside that backlog; writing a portrait is not proof that all input was processed.

## 6. Skill review

**When:** daily at 05:00 for new enrollment. Existing weekly/custom schedules stay intact until the owner explicitly chooses a change. The **Use daily Skill review on existing bots** setting opts an existing weekly job into daily review when reconciling; a time-only edit keeps it weekly.

**Reads:** recent conversation/work evidence, live skills and earlier proposals. **Writes:** proposed skills under `proposals/skills/`, never directly into `skills/`.

Repeated work on at least two different days can justify a draft. An already available skill-creator may help draft; otherwise the bot drafts locally. `skill_validate` supplies static feedback and `skill_draft` queues the validated proposal through the existing owner-decision flow. The rolling allowance is three new/changed proposals in seven days. Static checks are a review aid, not a safety guarantee.

The owner reviews and explicitly requests application of the exact proposed content. Same-name revisions bind the live content hash; owner edits make an older review stale. Existing `proposal_write` and `proposal_decide` interfaces remain available. No skill is installed, published or applied automatically.

## Goals and owner decisions

A goal is a standing objective, such as checking assigned issues each day and deciding what to do next. Discuss it in the bot’s chat. Explicit or implied intent can become a cited candidate; the bot previews the outcome, source scope, cadence and any required access before asking for approval on an Orca item.

Every gated approval is a question with **Approve** and **Not now** buttons. The owner’s answer must bind to that exact ask and its current arguments. The exact typed approval phrase remains a fallback. A model-supplied quote or ordinary chat yes does not authorize an action.

Goal workspaces keep `GOAL.md`, `notes.md`, `files/`, `hidden_files/` and `crons/`. Existing direct goal tools and Markdown interfaces remain supported. Optional check-ins save inputs and checkpoint safely: overlapping/stale runs are rejected, interrupted commits recover, and one scheduled result counts per cadence. Run now remains a separate manual run.

Pause stops scheduled work while retaining cadence. Stop closes the goal. Completion records an outcome; one level of subgoals is supported without inventing child success. Mute holds new goal-owned notifications while work continues, and does not invalidate an already-posted question. Parent and child permissions remain separate. Repeated no-change check-ins may propose retirement; only the owner can approve it.

Goals are read-only by default. Outward actions require a separately approved, expiring grant for each supported kind and exact scope. The current adapters cover GitHub issue comments and allowed labels on exact issues, with account, budget and idempotency checks. A goal, idea, source citation or skill proposal grants none of that authority.

## Panel and delivery

The **Background mind on this host** panel shows goals, learning state, pending decisions, Feed and job health for selected bots. Task details show the saved schedule/next run, up to 20 real available run-history rows, local contract health, delivery decisions and existing goal grants. Unsupported history stays labeled unavailable. Controls pause/resume the background mind and run supported jobs now.

Feed includes Ideas, research, reflections and outcomes. Opening details or marking helpfulness is feedback, not acceptance. The panel is scoped to this host; it does not infer which bot owns an open chat. Separate installations keep separate data and delivery allowances.

The inbox retains overnight suggestions and delivers them during the waking window (08:00–20:00 by default). New enrollment allows two ordinary posts per bot/day; existing one-per-day limits and custom schedules are preserved. The owner can choose 0–2 and a time zone/window. Zero holds proactive Ideas, lead, proposal, repair and memory-removal cards; owner action approvals remain available. Retirement approvals rank first and do not spend the ordinary allowance.

Delivery spends a slot only after a confirmed item ask. Lost responses recover by the original ask rather than assuming success. Read failures are retried over time before quarantine; quarantined sources can be offered again, with the older post visible in health. Ordinary caps are per bot on this host, not global across installations, and the plugin does not claim a reliable conversation-idle signal.

No-change hourly memory upkeep records local health without another report. Changed/error upkeep reports have protected retention; cleanup failures add a retryable health note rather than undoing completed work or blocking another job. Owner-edited files and older unmarked reports remain protected.

## Install and update

Requirements: Orca **1.4.283+**, its CLI, Node.js **20.6+**, and an Orca bot. Claude, Codex and Copilot bots are supported, with macOS/Windows command handling. Install separately on each host that runs bots.

```sh
orca plugin install omarshahine/orca-goals --ref main
orca plugin update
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

Migration copies saved plugin settings to `omarshahine.goals`, preserves the source and refuses conflicting destination settings. It does not move bot data, approvals, automations or the MCP registration. Then install from Git and review the new plugin identity’s request.

## Scope and further detail

The one known Muse input gap is connected-app-only signals for memory, relationships and Ideas. The next PR will add owner-selected per-bot read scopes, off by default and approved through item questions, with bounded resumable collection and independent job coverage. It will not auto-connect accounts or widen action permissions. There is no such collector today.

See [the job comparison and Studying trace](docs/job-alignment.md) for the verified behavior and planned gap, and [the design and interface reference](docs/design.md) for storage, tool contracts, compatibility and delivery details. Existing follow-up issues remain separate from this alignment work.
