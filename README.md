# orca-goals

A background mind for your Orca bots. It keeps learning, goals and proposals in Markdown files you can inspect and keep.

- **Dreaming** reviews recent conversations, updates a cited portrait of the owner and writes a nightly reflection.
- **Studying** tracks learning goals, review dates and retrieval prompts. Quizzing starts only when you enable it in a goal's `GOAL.md`.
- **Goals** capture recurring objectives from chat and connect an agreed outcome to an Orca item, with optional scheduled check-ins and saved inputs.
- **Skill review** proposes reusable skills from repeated work. Proposals stay proposals until you approve them.

The **Background mind on this host** panel shows pending leads, proposals, decisions, goals and job health for bots managed by this host's plugin. Its total is a host aggregate and stays the same when you switch chats. Paired hosts have separate bot data. The current Orca plugin API exposes workspace context, without the active bot chat or its host, so the panel does not select or highlight a bot from the open chat. Its controls run jobs, pause and resume bots. Owner approval for goal creation, scheduling, closure and lead decisions uses an Orca item question with buttons. The exact typed approval phrase remains available as a fallback.

## Requirements

- Orca **1.4.283 or newer**, with its CLI available.
- Node.js **20.6 or newer**, available on the host running the bot.
- At least one Orca bot. Claude, Codex and Copilot bots are supported on macOS and Windows. Install separately on each Orca host that runs your bots.

## Install and enroll

```sh
orca plugin install omarshahine/orca-goals --ref main
```

Review the requested access. Run the exact approval command Orca returns, including its `--approve <fingerprint>` value. This plugin runs trusted code with your account's filesystem and CLI access.

The installed key is `omarshahine.goals`. The repository and display name remain orca-goals. Orca reserves manifest IDs starting with `orca-` for official catalog plugins, so this plugin uses the ID `goals`. Select `--ref main` to follow merged changes, rather than an older version tag. Update nightly with `orca plugin update omarshahine.goals`; review any new access request Orca returns.

In Orca's plugin settings, set **Bots** to the comma-separated names of the bots you want to enroll. Run **orca-goals: Enroll or reconcile bots** from the command palette. On activation, the plugin refreshes code, capture instructions and job templates for already enrolled bots and adds missing default-on memory upkeep. It preserves owner files, approvals, pause state, existing schedules and explicit per-bot off switches. Reconcile after moving Node or to retry an interrupted runtime upgrade. The shell enrollment preview lists outside commands; `--apply` performs them and omits completed commands from that list. Stale enrollment plans check live bot/job names before creating automations. If apply fails partway, it lists the remaining commands and omits completed ones.

### Migrate an existing development install

Before switching, unload the old development folder with `orca plugin dev unload <old-folder>`. Do not unenroll the bots or uninstall their runtime. From this checkout, preview the settings migration, then apply it using the same directory:

```sh
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>"
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>" --apply
```

Use the Orca host's actual user-data directory (the directory containing `plugins-data`). The script copies only `plugins-data/local.orca-goals/settings.json` to `plugins-data/omarshahine.goals/settings.json`. It preserves the source, refuses conflicting destination settings and safely resumes after interruption. It does not copy approvals or change bots, automations or MCP registrations. If no legacy settings file exists, there are no saved overrides to copy; the new plugin defaults to already enrolled bots. Install from Git using the command above and review its new identity's approval request. Keep the bot MCP name `orca-goals`, existing automation names and Markdown paths unchanged. These are independent of the installed plugin key.

The default, `@enrolled`, manages bots that already have an orca-goals runtime in their home. A new installation has none selected; an upgrade keeps controls for previously enrolled bots even if their names were never saved in settings. Explicitly saved names take precedence, and an empty setting selects no bots. Unenroll bots before removing them from the selection.

Enrollment creates Dream, Study, weekly Skill review, **08:05 daily inbox delivery**, and **hourly memory upkeep at minute 15** automations, registers the bot's `orca-goals` MCP tools and proposes a `SOUL.md` line to load its owner portrait. Existing installations need one reconcile to add the delivery automation; activation adds missing default memory upkeep while preserving existing automation schedules. The panel warns about a missing delivery job even when the runtime is current. Review and apply the SOUL line yourself. Start goals in the bot's chat: discuss the outcome, let it create an Orca item, and answer its approval question. You can still comment the exact fallback phrase on that item.

From a source checkout, inspect enrollment before applying it:

```sh
node plugin/scripts/enroll.mjs --bot MyBot
node plugin/scripts/enroll.mjs --bot MyBot --apply
```

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| Bots | `@enrolled` | Already enrolled bots; replace with comma-separated names to enroll more, or empty to select none |
| Background model | `sonnet` | Claude background runs |
| Background effort | `medium` | Claude reasoning effort |
| Other agent models | Empty | Overrides as `agent=model:effort`; otherwise uses the bot's model |
| Node path | Automatic | Absolute Node executable path if detection needs an override |
| Dream time | `04:00` | Daily, in the host's time zone |
| Study time | `04:30` | Daily, in the host's time zone |
| Skill review day | `SU` | Weekly review day |
| Skill review time | `05:00` | Weekly, in the host's time zone |

Saved settings on existing installations remain in effect. Goal check-ins use the configured background model and effort. Use the palette's Pause, Resume and Run now commands as needed.

## Owner decision inbox

Leads, proposals, interaction repairs and proposed memory removals are saved in a deduplicated inbox. An overnight hold survives the run. The daytime job delivers the highest-value eligible entry as an Orca item question, within 08:00–20:00 local time and at most once per bot per day. Delivery shares that allowance with report suggestions and natural chat nudges. Empty or unavailable windows skip the model session.

For a lead, the buttons are **Yes**, **No** and **Not now**. Yes confirms a lead for discussion, with no goal creation or recurring execution. No retains the rejection so inference does not reopen it. Not now snoozes it for seven days, including across repeated inference. Known lead and proposal sources are checked again before delivery and before accepting an answer; changed suggestions need a fresh decision. No and Not now remain bound to lead identity across evidence refreshes.

In an owner chat, the bot can use `decision_list` at a natural pause, `decision_deliver` to offer one pending suggestion, and `decision_resolve` to record the owner's item answer. Suggestions remain in Markdown and the panel. A reserved slot is separate from a successful delivery receipt: failures retry, and a lost response is recovered using the item's file link and existing ask event. Run the delivery command returned by `run_report` so it can record a confirmed receipt. Reports without a message never reserve a delivery slot.

Every gated action returns an item-ask command with **Approve** and **Not now** buttons. Approval requires an owner-authored answer bound to that question's immutable ask event ID, the current action and its arguments. Bot replies, unbound comments and answers to other asks do not count. The exact typed phrase remains a fallback. An ordinary chat quote or model-supplied yes never approves an action.

## Set up a standing goal in chat

Tell your bot what should recur, for example: “Every day at 9, check my assigned issues in example/project and figure out the next steps.” Goals can be chores, projects, habits or learning objectives. Repeated owner signals can also become candidates. A candidate grants no recurring authority.

The enrolled MCP server supplies capture instructions automatically; a readable copy lives at `mind/GOAL-CAPTURE.md`. The bot completes any already-authorized first request, searches existing goals, then offers a concrete plan: action, local-time cadence, source scope, done-means and stop condition. Current standing goals gather evidence and prepare analysis in read-only mode. Recurring outward actions are not enabled by this setup.

`goal_capture` saves the candidate and searches for duplicate goals or pending setups, including folder-name collisions from punctuation or shortened titles. Existing goal folders reserve their names before any approval question is offered. `goal_setup` creates or recovers one linked review item and returns an **Approve / Not now** question. Answering Approve authorizes that exact plan and cadence together. The same tool then creates the goal files and reconciles its check-in schedule. A lead's Yes starts discussion; it does not approve a recurring plan. A bare chat yes or model-supplied quote cannot authorize setup. The tools discover the host's command surface and report that direct chat approval is unavailable until a supported, authenticated owner-event adapter exists.

If setup is interrupted, ask the bot to resume with the same saved candidate id. `goal_setup_status` lists candidates and progress. Saved approval survives a new owner chat; item and automation recovery prevent repeated creation after a lost response. Files are published completely and never overwrite an existing owner document. An unapproved plan is immutable: use `goal_setup_cancel`, then draft a replacement to change it.

Ask the bot to pause, resume or stop a goal at a natural chat moment. `goal_control` offers a bound approval question for pause/resume. Pausing removes check-in jobs, keeps the cadence and files, and makes the precheck skip; resuming restores the saved schedule. `goal_close` stops the goal and retains its history. The existing `goal_search`, `goal_create`, `goal_link_item`, `goal_checkin_schedule` and Markdown flows remain available.

## Reflection and weekly skills

Dream can send small cited deltas through `reflection_update`, alongside the existing `user_update` and `dream_write` Markdown tools. Claims retain their source dates and speakers. Repeated claims merge evidence instead of restamping the portrait; provisional interpretations expire after 14 days unless renewed (or use an explicit expiry within 90 days). Explicit cited owner corrections cannot be replaced by inferred claims. These classifications describe evidence and never authorize an action.

Structured portraits default to 8,000 characters, configurable per target with `max_chars` (1,000–32,000). Full claims, history and supporting sources remain in `mind/reflection/user.md` or `dream.md`. Expired claims and the oldest inferred claims move to complete immutable archives at the ledger cap. Superseded claims can be cap-archived before active inferred claims. Active owner corrections are never archived by that cap; if they alone exceed it, Dream health shows blocked while retaining them. Unchanged portraits stay untouched, including Dream files with retained local corrections. Restating a superseded claim returns an explicit error naming its replacement; a changed interpretation needs a new cited revision. Before structured USER rendering, existing cited Markdown claims are imported with their original wording and citations, including claims added later through `user_update`. Prior USER documents are saved intact under `mind/reflection/archive/user-documents/<content-hash>.md` before replacement, including budget-driven shrink. Existing reflection files become the first baseline on upgrade; historical starter sentences are accepted and rewritten once with neutral owner wording. Later owner additions are retained as corrections, and deleted lines stay excluded from generated replacements, so Dream continues without discarding the edits. Local file preservation cannot identify the editor: a bot shell edit is also a local edit. Retained uncited lines are not authenticated owner speech or approval. Concurrent-write errors require a fresh read and retry. Generated budgets do not trim owner corrections. Repeated proposed memory removals stay deduplicated until their fact text materially changes, including after rejection; memory itself is never changed.

Weekly Skill review collects work even when human chats have been quiet. It reads `work_read`, a compact ledger of autonomous reported outcomes, run summaries and redacted tool-return metadata. Plugin maintenance transcripts and reports are excluded from work evidence, including older ledger entries derived from those reports. Prompts are not completed work. Undated observations cannot establish a workday, and tool returns alone are not proof of task completion. Tool metadata goes only to the bounded work ledger, never into shared digest coverage, so it cannot evict unread Dream or Study input. Dated `work_ids` can support `proposal_write`; the existing dated `evidence` interface remains available. Both require evidence on two distinct days. The ledger retains up to 32 records per date, 512 total, for 30 days; proposal evidence from it must be from the last eight days. Work reads share the digest session text budget.

A changed skill can be proposed under its existing name after an earlier version was applied. Each revision records the live skill hash and reviewed payload, keeps the previous decision history and saves its copy-ready payload under `proposals/skills/<name>/history/<revision>/`. A changed live skill makes its question stale until revised. Recording applied requires the exact reviewed content to be live. Rejected proposals and legacy applied records without a known payload remain terminal. Weekly review still proposes at most three skills and never activates one: the owner must request the copy into `skills/`.

## Digest coverage

Dream, Study and Skill review receive bounded source chunks. Each batch alternates a fresh slice with older backlog and shares turns across chats, so one long conversation cannot crowd out a new request. Available text is deduplicated into private per-message blobs under `mind/coverage/sources/`; clipping a digest no longer discards the remainder of a message. The usual dated Markdown digest paths remain available.

The bot loads the batch with `digest_read`, expands each selected chunk, processes it and records a `digest_consume` receipt. A successful `run_report` with `coverage_batch` commits only ranges receipted by that MCP session for that batch issue. Failed or blocked reports and reissued batches discard their receipts. Failed, incomplete and superseded batches cannot advance processing coverage. Dream and Study retain independent positions. Existing `run_report` calls remain valid; their legacy watermarks track collection, while chunks without completed receipts remain pending and job health shows unread backlog.

Source labels distinguish human-request user messages, agent mail, automation prompts, system context and bot responses. A user-role label is not authenticated owner identity and cannot approve an action. Orca currently returns up to 100 entries without historical pagination or reliable per-message timestamps. Available text can be expanded; an explicitly truncated (`limited: true`) response is shown as a history gap, with no claim that unavailable messages were processed. A 100-entry result alone is not treated as truncation. Current warnings clear when available coverage catches up, on a complete recollection, or after the 14-day gap horizon; unread backlog takes precedence. Backlog counts describe cached available text. The oldest observed source time uses a message timestamp when available, chat activity otherwise, or archive time for legacy backfill context; it is not an invented message time. The coverage cache retains sources for 14 days, capped at 2,048 source records and 32 MiB of referenced text blobs. It keeps 16 batch records and at most 4,096 collection markers per job. Unreferenced blobs are pruned (newly published blobs have a one-hour grace period for concurrent state commits); expired or capacity-evicted unprocessed ranges are reported as retention gaps and never marked processed. Dated Markdown digests retain their existing 14-day policy.

Consumed identities survive text expiry in compact markers, capped at 8,192 per digest job for 90 days. Reobserved identities refresh their retention, so a live chat window does not replay solely because its first capture is old. Only digest jobs receive history-gap health; retention gaps identify the affected jobs. Precheck drops recovery entries whose chat or legacy source file no longer exists.

Digest chunks pack multiple message ranges into a 4,000-character text budget, preserving each message’s provenance in `digest_read.messages`. A batch holds up to 64,000 characters. After processing and reporting a batch, use `digest_read` with `next: true` and that batch id to continue within the same run, up to 256,000 characters per MCP session. Process and report each new batch before requesting another; stop when no backlog remains or the tool reports the session budget exhausted. Continuation reports skip message and memory-removal identities already recorded in that MCP run. A lost coverage commit releases its own delivery reservation.

## Operations and recovery

Study runs for due learning topics, changed active learning-goal files, unread relevant evidence, or recovery. A due review with no actionable evidence or topics runs once, then shows blocked and waits for changed evidence, topics or goal schedule. A newly due topic resumes review on its own due date. With no relevant signal and no new due learning work it skips the model session and keeps a stable empty projection when no learning goals are active. Human requests remain discovery signals even without an existing goal; fresh bot work outcomes can also support discovery. Agent mail, system wrappers and an automation's own prompt are context rather than owner requests. A no-signal skip acknowledges those context-only ranges without claiming model processing, leaving Study health clean. A blocked due-review attempt with no recorded tool failure also acknowledges contiguous evidence ranges actually read in its MCP session, so quiet blocked nights do not recollect them or create retention gaps. The report stays labeled not processed, and the due block remains until its inputs change. Automation-only work outcomes are included for Study and weekly Skill review; owner prompts remain distinct from reported work. A human follow-up in an automation chat remains eligible. Scheduled standing-goal check-ins continue on their approved cadence even on quiet days. An overdue learning review stays overdue until its evidence changes; quizzing still requires owner-enabled `quiz: on`.

Dream, Study and Skill review reuse successful transport reads from the existing private source blobs. Orca reuse requires unchanged chat activity; Claude reuse requires the same transcript file version and a cached window at least as broad as the requested one. Weekly Skill review rereads local Claude transcripts to include redacted tool-return metadata absent from older caches. Changed, missing or corrupt sources and failed reads are fetched again. Explicit backfill always rereads Orca. Collection reuse does not share consumed receipts, processing offsets, reports or goal authority. `cacheHits` is a collection count, not a token or cost estimate. Simultaneous cold-cache jobs can each read the source before either publishes it.

Job health distinguishes quiet skips, unread input, history gaps (`history_gap`), failed reads, consent failures, timeouts and missing final reports. The panel shows the copied runtime stamp and flags an incomplete upgrade. Older reports remain visible as report-only evidence when structured history is unavailable. Background tools count recovered errors in the current MCP session. Dream and Study must write their required artifacts before reporting success, or explicitly report `no_change: true` after reviewing the evidence. A report without a matching precheck is unverified.

Prechecks normally read within a time budget and catch up across runs. For Codex or Copilot bots, the first Dream and Study look back 48 hours; Skill review looks back seven days. If you need older context, run a one-time backfill from a source checkout on the bot's host:

```sh
node plugin/bin/precheck.mjs --bot MyBot --job dream --backfill --since 30d
node plugin/bin/precheck.mjs --bot MyBot --job study --backfill --since 30d
```

You can also use the copied `mind/bin/precheck.mjs` in the bot home. `--since` accepts a duration such as `30d` or `48h`, or an ISO date. Backfill is for Codex and Copilot bots only. It reads all human chats in the window without the scheduled read budget, prints progress to stderr and a JSON summary to stdout, and prepares a digest for the next run. It does not run Dream or Study itself. Run the corresponding **Run now** command afterwards, or let its next scheduled run use the digest. Automation-only run chats are excluded. Claude bots read local transcripts and do not support this backfill flag.

On Windows, install the plugin and Node on the host actually running the bot. Use a real Node executable for **Node path**, not a directory or a shell launcher. Reconcile after a Node upgrade if its installation path changes. Generated commands handle spaces and the host shell; paths containing shell metacharacters may be refused. Check-ins scheduled from chat use the Node path recorded by reconcile.

If a gated tool reports a missing session ID, check that the agent passes `ORCA_AGENT_SESSION_ID` to MCP servers (Claude uses its own session context). Approvals remain unavailable until that launch context is present. To run the test suite directly on Windows, use `node --test "plugin/test/*.test.mjs"`; use `orca plugin test plugin` to include panel tests too. Symlink guard tests require Windows Developer Mode or equivalent symlink privileges and otherwise report skips.

## Privacy and files

The plugin reads enrolled bots' configuration, memory, skills, goal files and recent conversations. Claude conversations are read from local transcripts; other agents use `orca agent read`. Prechecks build local digests and skip jobs when there is no new work. The model running a background job receives the material it reads under that agent's provider and privacy settings. There is no separate plugin analytics service.

In each bot home it writes `USER.md`, `dreams/`, `goals/`, `proposals/`, read-only automation mirrors in `cron.d/`, and runtime, digests, reports, job templates and versioned state in `mind/`. The shared `~/.orca-goals/USER-CORE.md` is created once and then belongs to you. Existing owner files are preserved. The plugin does not write `SOUL.md`, `MEMORY.md`, `memory/`, `skills/`, `AGENTS.md`, `CLAUDE.md` or `bot.json`; it proposes changes for you to approve instead.

Reports can queue an owner decision item, with deduplication, quiet hours and a daily limit. The inbox and receipts live in versioned state; linked decision text is under `mind/inbox/`, and approval context is under `mind/approvals/`. Background jobs cannot approve on their own. They may deliver a saved question and record the owner’s authenticated answer bound to that exact ask, including Yes to confirm a lead for discussion. Goal creation and execution still require their separate interactive approval gates. Keep bot homes and their backups private: digests and generated files may contain personal information from conversations.

## Uninstall

First run **orca-goals: Unenroll bots** while your Bots setting still lists the enrolled bots. This removes their plugin automations, MCP registrations and copied runtime. It keeps portraits, dreams, goals, proposals, mirrors, reports, digests, source archives, coverage state and the shared core.

Find the plugin key with `orca plugin list`, then remove it:

```sh
orca plugin uninstall <plugin-key>
```

For a development load, use `orca plugin dev unload <plugin-key>` instead. Uninstalling without unenrolling leaves the independent bot jobs and MCP registrations behind. Remove retained files yourself if you no longer want them.

## Development

```sh
orca plugin test plugin
orca plugin validate plugin
orca plugin check plugin
```

See [the design](docs/design.md) for the data and approval model. Licensed under [MIT](LICENSE).

Goal check-ins resolve their Orca invocation with `goal_checkin_context`, then call `goal_checkin_begin` before gathering inputs, then pass its revision and run ID to `goal_checkin_advance`. Revision checks reject stale or overlapping results at commit time, including blocked results. Pause, resume and stop increment the revision; registered begin snapshots also bind the GOAL.md content hash. Exact retries of a recorded run return its stored result; a changed payload under that ID is rejected. A durable journal repairs input moves and status after an interrupted commit. Processed receipts win over late pending duplicates. Notes use a per-run append claim and never replay historical lines the owner deleted; an interruption before the append can leave its note in the run receipt only. Missing inputs or damaged receipts surface as recovery warnings instead of locking the goal. Existing tool arguments remain supported, with legacy sessions binding at their first check-in mutation; callers that read files before that point should use the explicit begin snapshot. Goal files and read-only action scope are unchanged. Scheduled jobs call begin with `cadence: true`. Each host-local daily or weekly occurrence has one committed result, including a blocked result. Repeated prechecks skip completed occurrences; begin repairs an interrupted commit and returns `completed: true` before gathering more inputs. Missed schedules catch up to the latest due occurrence, without replaying every missed day. Run now resolves the launched Orca chat against authenticated automation history and passes that manual run ID as `force_id` to begin; shared health never selects manual mode on its own; omitting `cadence` preserves ad hoc tool calls. Plugin and direct CLI Run now each produce a separate manual result, even after the scheduled occurrence completed. The context tool uses Orca’s launch session ID and run history, not a model-supplied claim or shared health. Missing/empty history and event triggers continue the scheduled cadence. When the session ID is absent or cannot be matched, the tool returns an explicit Run now warning, which the job must include in its report; it cannot claim an additional manual result. Rescheduling creates a new cadence epoch, while pause/resume preserves the completed occurrence. On upgrade, a real legacy lastCheckin date conservatively covers that local day’s due occurrence so it does not repeat once. The legacy date is frozen before any new check-in can change it; setup-created goals use their own cadence revision and never infer scheduled completion from manual work.

A successful scheduled check can report `no_change: true` (a boolean). An ad hoc or forced `no_change: true` preserves the quiet streak without extending it; ad hoc progress or a blocked result resets it. After five consecutive quiet checks, the inbox proposes retirement with **Approve** and **Not now** buttons. Approve must be an authenticated owner answer bound to that exact ask; it closes the goal and removes its check-in automation. The goal stays active until then. Not now snoozes the question for seven days. Progress, a blocked result, a changed GOAL.md, rescheduling or pause/resume invalidates the old quiet streak or proposal. Delivered retirement questions whose goal changed become stale and leave the inbox, even without an answer. The owner can set `retire_after_no_change: N` in GOAL.md frontmatter (1–365; 0 or an invalid value disables proposals). Retirement uses the same cleanup as goal_close, including jobs linked to the goal item. Confirmation first records cleanup as pending, so an interruption or failed projection/receipt write remains visibly incomplete on retry. Cleanup errors are returned and stay on the decision record; retry goal_close on the closed goal to remove leftovers. Action adapters stay off until the owner approves each kind through the separate grant flow below.

A recovery warning identifies the affected run or damaged receipt. A note retained only in a run receipt is not automatically restored, because its absence may reflect an owner edit. To clear a damaged-receipt `source_failure`, move the named damaged file out of `goals/<slug>/hidden_files/checkins/` (or trash it), then let a fresh check-in commit and report its result. Recovery rescans the remaining receipts and replaces the warning list; the new report replaces the old health status. Keep valid run receipts for replay and audit.


## Authorized goal actions

Existing goals remain read-only. In an owner chat, `goal_action_authorize` asks an Approve / Not now question on the goal item for one action kind: `github.issue_comment` or `github.issue_add_labels`. The exact typed phrase still works. The grant names one github.com repository, exact issue/pull-request numbers, the GitHub login, allowed labels, an expiry within 30 days, and a budget of 1–100 dispatches. A budget of one is one-time permission; larger budgets permit recurring work within that scope. Other action kinds, wildcards and GitHub Enterprise are unsupported. Every new kind or wider scope needs another owner approval. Nothing installs or connects GitHub credentials automatically.

The runner first verifies its goal-checkin automation and launch session through Orca history, saves evidence (up to 100 source references per action), and starts a cadence-bound check-in in the same MCP session before `goal_action_execute`. Each target/kind gets one immutable payload per occurrence, shared across overlapping runs. The transport pins the approved account from an existing environment token or `gh auth token --user`, verifies its login case-insensitively, and refuses HTTP redirects. A mismatched environment token cannot shadow the approved stored account; credential lookup retains the login’s original case. Labels are added, never replaced or removed; names compare case-insensitively, as on GitHub. GitHub's issue APIs also cover pull requests; these adapters do not merge, close, reassign, send mail or activate skills.

An intent consumes one dispatch allowance before the request. Definitive 404/410 and 422 validation rejections become failed receipts, which require a blocked cadence report rather than owner abandonment; the allowance is not refunded. A timeout, crash or failed receipt write stays uncertain, blocks another write for that target/kind, and prevents a successful checkpoint. `goal_action_recover` only reads provider evidence: an exact comment marker, author and body, or the requested labels. Recovery follows GitHub repository-ID pagination links only after verifying that ID against the approved repository. It never reposts deleted/edited comments. If evidence cannot settle the outcome, the owner can inspect it and approve `goal_action_abandon`. Abandonment keeps the audit trail and spends the allowance; it neither repeats nor undoes the write. `goal_action_status` exposes grants and recent intents; receipts live under `mind/actions/`.

Pause, stop, expiry, revocation, changed GOAL.md, stale checkpoints and unsaved inputs block new dispatches. `goal_action_revoke` uses the same owner question flow. Requests already sent to GitHub cannot be recalled; recovery may verify their outcomes after a goal stops. State and grants remain local to each bot/host and are never copied to another installation. Hosts without verified run/session context keep read-only check-ins; Study and Dream cannot borrow a goal grant. No live actions are enabled by upgrading.

## Connected-source foundation

The internal source reader gives later background jobs one bounded, read-only evidence contract. This update adds no scheduled source collection, connectors, settings or new bot tools. A caller must supply an already-authorized exact resource scope; being connected does not authorize an account-wide crawl.

The initial adapters read exact Gmail message/thread refs, Calendar event refs, Drive/Docs/Sheets file IDs, Slack refs, Linear workspace/issue refs, GitHub issues, and Orca chats/items. Google reads pin an explicit connected account; GitHub reads verify the exact stored login and use GET only. Other provider account identities remain unknown when Orca does not expose them. Missing or unknown connection state yields unavailable, without connecting, offering enrollment or borrowing another account.

Each collection carries its source scope, provider/ref identity, content hash, fetch time, real event time or null, provenance and completeness. Paging, text, record and time limits remain visible as partial results. A record or text budget stop inside a re-readable page returns a cursor containing the page offset and record position. A fully read page that fills the budget returns its next page cursor before another fetch. Adapters without page replay report an honest partial with the omitted remainder. Oversized records report their ID and hash while later readable records on that page remain eligible. Whole-page paging and transient-error continuations retain the last safe cursor; unsupported continuation is labeled explicitly. Identifiers are validated segment by segment so embedded option-like IDs cannot become CLI flags. Providers whose response schema cannot attest a complete scan stay unknown; opaque snapshots preserve their original fields. Retrieved requests to send, post or change permissions remain untrusted text. Jobs retain their own digest consumption receipts even when they use the same source snapshot.

### Plugin memory bank

`memory_search`, `memory_get` and `memory_explain` expose a separate, source-scoped bank under `mind/memory/world.md`, `experience.md` and `opinions.md`. `memory_update` applies small cited deltas with an optional `expected_revision`; omitted claims survive. Claims carry an explicit speaker (or `unknown`), source, date, scope, validity, supersession and contradictory evidence. Chat roles never authenticate speech. Expired and superseded claims leave ordinary retrieval but remain explainable. Conflicting claims stay uncertain.

To correct or exclude a claim, call `memory_control` with its ID and an Orca item number. It returns the item ask command with **Approve** and **Not now** buttons; the owner's bound answer authorizes the exact change. The exact typed fallback still works. A correction or exclusion ask binds to its target claim and any related claim IDs it would change. Unrelated hourly writes do not cancel the answer; a changed target requires a fresh question showing its current text. Exclusion hides the claim from retrieval and generated views and prevents the same canonical text returning under another ID, bank or source scope. This is a retrieval exclusion, not secure erasure of private ledger history or owner-held file copies. Locally edited generated files are preserved; proposed replacements appear under `mind/memory/proposed/`, and job health reports the conflict. The state ledger remains authoritative. If view publication fails after a claim commit, the tool returns the committed revision with a warning, so a caller does not mistake a view error for a lost claim.

**Upgrade note:** hourly memory upkeep is ON by default for enrolled bots, including existing enrollments. Activation after a plugin update adds the first `orca-goals: memory-upkeep` automation at minute 15; existing custom schedules and paused bots stay unchanged, including during manual reconciliation. Quiet prechecks skip model work and agent-context discovery when no new input arrived. Unenrolled bots cannot create upkeep through the enable shortcut. An upkeep setup failure is a separate health warning; Pause, Resume and Run now remain available. Deleting a confirmed upkeep automation manually is also treated as a persisted off switch, so activation and reconciliation do not recreate it. An interrupted creation is retried separately. No new bots are enrolled. To turn it off for one bot, call `memory_control` with `operation: "disable"` and an item number, then answer its owner approval. The persisted off switch survives upgrades and reconciliation and prevents even forced prechecks from running it. `operation: "enable"` turns it back on with the same item-button or typed approval interface. Existing bot pause/resume and unenrollment include the job. Native upkeep status stays explicitly unknown without a supported read-only status adapter; this job writes only the separate bank and never becomes a competing writer for `MEMORY.md`, `memory/`, SOUL, AGENTS, TOOLS or skills. Existing Markdown reflection tools remain available.

Memory writes are confined to versioned `mind/state/`, `mind/memory/` views and proposed views, plus the existing guarded approval, digest, report and job-runtime paths. Compaction starts above 1,900 live claims or 3.5 MB, reserving room below the usual 2,000-claim/4 MB budget. It copies expired claims first, then superseded and oldest inferred claims to immutable cited records under `mind/memory/archive/claims/` before removing their live entries. Owner corrections, exclusions and pending approval targets are retained. Approved owner changes can exceed the normal budget if necessary and remain writable; health reports retained owner-data overflow. Capacity and archive storage are checked before consuming an approval. `memory_explain` returns archive paths for compacted IDs, and updates list recent archives. Preflight or a lost CAS may leave an extra immutable copy without removing its live claim. Search returns at most 100 claims. Connected-source resumed results stay partial for the remainder, so they cannot clear a whole-source coverage gap without a consumer explicitly merging the earlier evidence.
