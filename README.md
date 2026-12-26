# Goals for Orca

![Goals for Orca: a background mind for your bots](plugin/assets/cover.png)

Your Orca bots forget what happened between chats. Goals for Orca gives them a background mind: scheduled jobs that keep cited memory, people pages, daily Ideas, a nightly reflection and research for the goals you set, all as plain local files you can read and edit.

**Who it's for:** anyone who runs one or more Orca bots and wants them to learn from past chats and work toward standing goals you approve.

## At a glance

- **Memory and people.** Hourly jobs turn recent chats into a cited memory bank and person and group pages under `mind/`.
- **Ideas.** A daily morning job proposes cited new work for active goals. Accept, dismiss or snooze each one.
- **Dreaming.** A nightly job refreshes an owner portrait in `USER.md` and a reflection on how you work together.
- **Goals.** Agree on a goal in chat, approve it on an item, and the bot researches it nightly and checks in on your cadence.
- **Skill proposals.** Repeated work becomes a proposed skill for you to review. Nothing is installed for you.
- **A review panel.** One panel shows goals, learning state, decisions waiting for your answer, the Feed of Ideas and reflections, and job health.

## Setup

1. Install it on each host that runs bots (Orca 1.4.283 or newer, Node.js 20.6 or newer), then approve the request. The plugin runs a trusted worker on that host with your user account's access, so install it only from a source you trust. The only Orca capabilities it asks for are its own settings and desktop notifications.

   ```sh
   orca plugin install omarshahine/orca-goals
   ```

2. In **Settings → Plugins → Goals for Orca**, set **Bots** to the bots you want, as Orca shows their names, separated by commas: for example `Alpha, Beta Bot`. To turn on Knowledge too, list them in **Knowledge bots** the same way.
3. That's it. Saving applies the settings within a few seconds: each bot is enrolled, its jobs are created and its Knowledge flag is written. Changing a schedule, model or bot list later applies the same way.

Use Orca Look around for items waiting on you, failing checks and open reviews. Goals for Orca Ideas proposes new work for active goals. Dream keeps private memory review notes while Orca Tidy-up is on or its state is unknown. If you turn Tidy-up off for a bot and want Dream to handle removals, add that bot to **Dream forget commands**.

Open the background mind panel (**Goals for Orca: Show or hide the background mind panel**) to check it worked. Each bot shows whether it is enrolled and whether Knowledge is on. If a saved setting is not applied yet or could not be applied, the panel says so and why. **Apply settings** in the panel applies them right away and says what changed; **Goals for Orca: Enroll or reconcile bots** in the command palette does the same. Neither is needed.

Then review the `SOUL.md` line enrollment proposes, press **Run now** on Dream to see a first result, and tell a bot about a goal in chat. It previews the goal and asks you to approve it on an item.

## Privacy and safety

- **What runs:** a trusted worker on your host (the source is all in this repository, unminified), plus scheduled Orca jobs that run each bot's own agent with the tools it already has. Each job has a default model you can change in settings. A cheap local precheck skips a job when no work is due, without starting a model session. Work is due when there is new input, a goal check-in period, due goal research or learning review, queued memory suggestions, or an approved connected source due for a check. A due connected source starts a real bot turn even if nothing changed, because Orca has no headless connector read yet. The exception is Study's nightly probes of goal research sources, which read without a bot turn (see [Goal research sources](#goal-research-sources)).
- **Where data lives:** in local plain files you can read, edit or delete. Generated pages and state go in each bot's home (`USER.md`, `dreams/`, `goals/`, `proposals/`, `cron.d/`, `mind/`). One shared owner profile, `~/.orca-goals/USER-CORE.md`, is created once at enrollment and after that only you edit it. Enrollment also creates the bot's jobs and registers its `orca-goals` MCP tools in Orca. The bot's agent provider sees what a job reads, exactly as it does in chat.
- **No tracking:** no analytics, telemetry or data collection. The plugin's only network calls of its own go to the GitHub API: reading GitHub issues you chose as connected sources or goal research sources, and posting issue comments and labels under an action grant you approved. Adding an approved label can create that label in the repository if it is missing.
- **What runs without asking:** scheduled jobs write their own files (memory and people pages, Ideas, the `USER.md` portrait and Dream, goal research and notes, skill proposals) and post questions to you on Orca items. Dream records private review notes for stale `MEMORY.md` lines. Bots listed in **Dream forget commands** can apply a rechecked removal through Orca when you have turned Tidy-up off for them.
- **What needs your OK:** goal setup, pause, stop, completion and retirement; outward-action grants; connected-source scopes for Memory upkeep, Relationships and Ideas; job switches; and corrections to memory and people pages. Each is an approval on an Orca item. An action grant is scoped and expiring: it covers one kind of action on exact targets, and actions within its scope and budget then run without another question. It never edits `SOUL.md`, `skills/` or identity files, and never installs a proposed skill. Connected sources are off by default and read-only. Goals read within their own scopes: check-ins read the bot's mail, items and chats within the source scope you approved with the goal, and Study reads up to five research sources you list in the goal's `GOAL.md` frontmatter, without an item question.
- **Free and open source:** MIT licensed, with no paid features. Goals for Orca is a community plugin. It is not made or endorsed by the makers of Orca.

Details: [Privacy and files](#privacy-and-files), [Approvals](#approvals), [Uninstall](#uninstall).

## How it works

The jobs use the bot's own agent and the tools it already has. They do not connect accounts or grant themselves permission. They never apply a proposed skill or take an outward action without your approval.

## Background jobs

Times are defaults in the host's time zone. Before each job, a cheap local precheck decides whether there is new work. Quiet runs skip without starting a model session. Scheduled Memory upkeep, Relationships and Ideas also skip input that is empty or only automation chatter, and move past it so real owner messages are not stuck behind it. Chatter means Orca's runtime notes around a chat turn (open-chat lists, Needs-you reminders, memory-change notices), agent and worker mail, Orca routine prompts such as Look around and Tidy-up, compacted-session summaries, memory-file copies, and bot replies to any of these. When Orca wraps your message in its notes, only your own words are kept, including anything you paste after them. Bot replies to you stay, even when agent mail arrives before the bot finishes answering. Scheduled Relationships also skips when the only new input is bot replies, because only your own messages and connected-source records can name a person. A scheduled run does not promise a new file or message every time.

| Job | Default schedule | Writes | Default model |
| --- | --- | --- | --- |
| Memory upkeep | Hourly at :15 | `mind/memory/` | Sonnet, medium |
| Relationships | Hourly at :30 | `mind/relationships/` | Sonnet, medium |
| Ideas | Daily 07:00 | `mind/ideas/`, Feed | Opus, high |
| Dreaming (reflection) | Daily 04:00 | `USER.md`, `dreams/alignment/` | Opus, high |
| Studying and research | Daily 04:30 | `goals/<slug>/research.md`, `goals/STUDYING.md`, `goals/LEADS.md` | Opus, high |
| Skill review | Daily 05:00 for new bots | `proposals/skills/` | Opus, high |
| Inbox delivery | 08:05 and 16:05 for new bots | Orca item questions | Sonnet, medium |
| Goal check-ins | Per goal | `goals/<slug>/` | Opus, high |

### Memory upkeep

Reads the bot's recent chats and any approved connected sources. Writes a separate memory bank: `world.md`, `experience.md` and `opinions.md` under `mind/memory/`. Each claim keeps its source date, speaker, scope and uncertainty.

It does not replace Orca's own memory upkeep. It never writes `MEMORY.md`, `memory/` or core identity files. You can correct or exclude a claim, see its evidence, or turn the job off with `memory_control`. Your corrections always win over inference. If you edit a generated page, your edit is kept and new output goes to `mind/memory/proposed/`.

### Relationships

Reads recent chats and cited memory-bank claims. Writes person and group pages and indexes under `mind/relationships/`.

People you explicitly name in chat can get a low-confidence page with the original chat citation, even with connected sources off. A chat mention is an unverified identity; matching names in other chats or services stay separate. A page only counts a name from your own message, not from a bot reply, agent mail or pasted outside text. The name checked against your message is the one bound to that person's source identity, so accented and punctuated names match.

People from different sources stay separate even when names match. No evidence means no invented person, group or membership. Merges, corrections, exclusions and restores go through an approval question. Deleted or edited pages are protected. The job never contacts anyone. `relationship_control` includes a per-bot off switch.

### Ideas

Reads recent chats and earlier decisions. Writes cited proposals for new work, each with an active goal, why now and expected value. Orca Look around handles items waiting on you, failing checks and open reviews. A new proposal to prevent repeat failures can qualify when it advances a goal. Each piece of evidence is a bracketed citation, for example `[chat:<chat id> YYYY-MM-DD]`. The job template, the `idea_write` tool and its error message all show this format. Full details are in `mind/ideas/`. Cards appear in the panel's Feed and are delivered as item questions.

“Yes, let's talk” starts a discussion. It does not start an action or a goal. “No” keeps the rejection. Not now snoozes the card for seven days. Repeated, rejected and resolved ideas stay quiet. Delivered leads, Ideas and skill proposals close after seven days without an answer. A retired suggestion can return with a newer dated citation. Each delivery posts one Idea in its own item with one short question and readable answer buttons. Pausing a goal holds its Ideas, and closing it archives them. `ideas_control` changes the switch and delivery preferences with your approval.

### Dreaming (reflection)

Reads recent chats, cited memory, the current owner portrait and the last reflection. Writes `USER.md`, dated files under `dreams/alignment/` and `dreams/alignment/latest.md`. The reflection covers the owner portrait, how to work together, current friction, relationship guidance and interactions to repair.

Claims keep citations and dates. Your edits and deletions win. Proposed instruction changes and repairs go to your decision inbox. Dream rechecks stale `MEMORY.md` lines and records them as private notes by default. Orca 1.4.314 does not expose Tidy-up status through its CLI. If you have turned Tidy-up off for a bot, you can list that bot in **Dream forget commands** to let Dream return an `orca bot memory forget` command alongside each fact. Remove the bot from the setting before turning Tidy-up back on. Dream verifies that the current profile still lists the bot under both **Bots** and **Dream forget commands**. When it cannot read those settings, it records notes. Other jobs queue facts for the next Dream, even when there are no new chats. Their reports name suggestions the queue cannot take. A fact longer than 4,000 bytes is left for separate review when commands are enabled. After a failed report, Dream does not run the commands it got back. Dreaming never edits identity files. Unread chat input stays visible as backlog, so a new portrait is not proof that everything was read.

A nightly Dream update builds on the previous reflection instead of replacing it. Carried-over lines keep their citations and drop out 14 days after the Dream's date, or after the line's own date when that is later. When `USER.md` or the Dream is over its size budget, lines are kept by value: your corrections first, then the claims the latest update added or changed, then newer before older, then preferences and observations before provisional readings. Kept lines are shown in the usual order. A new or changed claim that still does not fit stays in `mind/reflection/`, and the tool warning names it. Each complete earlier version is archived under `mind/reflection/archive/dream-documents/`. This also works on bots that only publish a whole Dream, such as bots upgraded from 1.1.0: each published Dream is added to the store under `mind/reflection/`, and the Markdown is never rewritten.

### Studying and research

Runs nightly for every active goal, whatever its kind. It writes one of these per goal: a cited brief and next question in `research.md`, a cited progress note in `notes.md`, or an explicit no-change, blocked or deferred outcome.

It also keeps learning topics in `goals/STUDYING.md` (mastery, next review, prompts, prerequisites, misconceptions) and inferred goal leads in `goals/LEADS.md`. Reading research never proves you mastered a topic. A lead never creates or runs a goal by itself.

Research is on by default. Turn it off per bot with `research_control`. Study never runs actions or moves a goal's check-in checkpoint. Paused and closed goals are skipped. With no active goals, Study still looks for new leads, and skips when there is nothing new.

Limits: five goals per batch and 20 per session. An unchanged goal can reuse its cited brief for up to seven days. See [research sources](#goal-research-sources) for connected reads.

### Skill review

Reads recent work and live skills. Writes proposed skills under `proposals/skills/`, never into `skills/`.

Work repeated on at least two different days can justify a draft. On Codex and Copilot bots, Orca keeps no time per chat message. A work message gets a date only when it first shows up between two of the plugin's reads of that chat on the same day. The hourly upkeep jobs make those reads, so work in a chat that stays active through the day is dated. Chats that run once, or once a day, stay undated: the first read of a chat has nothing to compare with, and a gap that crosses midnight dates nothing. Messages from before upkeep started stay undated too. Undated work does not count toward the two-day rule, and Skill review reports it as no change rather than blocked. `skill_validate` gives static feedback, and `skill_draft` queues the proposal for your decision. Background review adds at most three new proposals in a rolling seven days. Static checks are a review aid, not a safety guarantee. Nothing is installed, published or applied until you ask for it in chat.

New bots review daily. Existing weekly schedules stay weekly until you turn on **Use daily Skill review on existing bots** or choose Daily.

### Inbox delivery

Delivers queued suggestions as Orca item questions during waking hours. Each new question has its own item, which is marked done when the decision is resolved. It handles Ideas, leads, proposals, repairs and goal retirement questions. Memory removals never reach you; older queued ones go stale unsent. See [notifications and limits](#notifications-and-limits).

### Optional phone digest

Phone digests start off. In the bot's chat, ask to set up phone digests and press **Approve** on the setup card. The scheduled inbox run can then send “N decisions waiting” once a day during waking hours through the bot's paired owner DM. Its first eligible check each week also includes the active goal count and up to ten goal labels. Goals without a registered title use their slug. These labels leave Orca through the paired connector, so check them before enabling the digest. Ask the bot to turn off phone digests to review that change on a new card.

Unsupported Orca builds and unavailable connectors leave normal inbox delivery running. The private phone overview is unavailable on the current artifact command surface. Both features start off and Goals does not publish public artifact links.

### Goal check-ins

Each goal can have its own check-in job. It saves its inputs, then records one result per cadence period. Overlapping or stale runs are rejected and interrupted runs recover. Run now is a separate manual run and does not use up the scheduled period.

Ask for an extra check-in on PR pushes, reviews and merges in a repository or on a single PR. Include `github` (for example, `example/project#42`) in `goal_checkin_schedule`. You can also include `follow_up_at` with a future ISO timestamp and time zone, up to 360 days ahead. Approve the full schedule each time. Omitting either option removes it. These extra runs are read-only and leave the next scheduled check-in due. Without a GitHub connector, the bot keeps its cadence. Reconcile after connecting GitHub. If discovery fails, existing matching watches stay active and new ones wait for a retry.

On hosts with one-time reminders, Not now also schedules a delivery check exactly seven days later. Quiet hours, priorities and daily limits still apply. Check the delivery report for warnings if scheduling the reminder fails. Older hosts keep the ordinary delivery and check-in schedules.

Extra jobs follow the bot's agent and model. After an agent switch, reconcile clears incompatible job overrides and keeps inherited jobs following the bot. An explicit model setting for the new agent still applies.

## Goals

A goal is a standing objective, such as "check my assigned issues each day and suggest next steps". Discuss it in the bot's chat. The bot previews the outcome, source scope, cadence and any access it needs, then asks for approval on an Orca review item. Once setup and scheduling finish, the bot marks that item done. Each goal owns its scheduled check-in. When a run finds a decision or proposal for you, inbox delivery opens a separate item and closes it after your answer. Goal controls, completion and stopping use their own review items.

Goal and approved setup items that depend on outside work use Waiting with a short note that says what will wake the item. Questions for the owner stay in Needs you.

Each goal has a folder with `GOAL.md`, `notes.md`, `files/`, `hidden_files/` and `crons/`. You own `GOAL.md` and `notes.md`.

- **Pause** stops scheduled work and keeps the cadence. **Stop** closes the goal.
- **Complete** records an outcome. One level of subgoals is supported.
- **Mute** holds new goal notifications while work continues.
- After repeated no-change check-ins (five by default), the bot may propose retiring the goal. Only you can approve it. Set `retire_after_no_change` in `GOAL.md` to change the count.

Goals are read-only by default. An outward action needs a separate, expiring grant for one kind and exact scope. Today the only adapters are GitHub issue comments and allowed labels on listed issues, with account, budget and duplicate checks. A goal, idea, citation or skill proposal never grants that authority.

Useful tools: `goal_setup_status` resumes interrupted setup, `goal_action_status` shows grants and recent actions, `goal_action_recover` settles an uncertain write from provider evidence, and `goal_action_revoke` blocks future actions. Requests already sent cannot be recalled.

## Approvals

Every gated step is an item question with **Approve** and **Not now** buttons. Only your answer to that exact question, with its current arguments, counts. Typing the exact approval phrase still works as a fallback. A plain "yes" in chat, or a quote supplied by the model, does not approve anything.

Only the owner can approve, including on bots shared with teammates or available through Slack's Who can ask list. Use the card's buttons for a decision. If a chat reply moves an unanswered card to In progress, the plugin restores its buttons in Needs you when it next checks the card. A recommendation appears where the plugin has one and Orca supports it.

Applying or rejecting a proposal also requires an owner button press on an approval card for that revision. For a skill, the copy must match the approved payload before the plugin records it as applied.

Approval gates cover goal setup, pause, stop, completion and retirement; action grants and revocation; memory and relationship corrections; connected-source scopes; and job switches. Background jobs cannot approve on their own. The delivery job only records your answer to a question it posted.

## Panel and Run now

Open the **Background mind** panel from the status bar's **Mind** item or the palette. It shows one compact host line (or the **Host** picker when paired servers exist) with an info hint, plus waiting items, goals, grouped jobs, the Feed, delivery limits and runtime details for the selected host.

- **Run now** opens a compact picker for Dream, Study and Skill review. The palette has the same three commands. Other jobs can be started from Orca's own automation Run now. Direct manual Dream, Study, Skill review and Memory upkeep collect fresh digest inputs when their job calls `run_context`.
- **Pause** and **Resume** stop or restart all of a bot's background jobs.
- **Background mind jobs** are grouped separately from **Other automations** (collapsed by default). Each plugin job shows a plain status badge (such as OK, No change or Waiting on unread backlog), relative time, the raw status code in a tooltip and inline **Details** with its schedule, next run, up to 20 recent runs, delivery decisions and goal grants.
- Waiting items and Feed cards show wrapping titles and short statuses; file paths stay inside each item's **Details** section.
- **Delivery & runtime** holds the bot's daily ordinary-post limit, active hours and full runtime build hash; the bot status row shows the short version only.
- Each bot shows whether it is enrolled and whether Knowledge is on. Saved settings apply on their own; the panel says when one is saved but not applied yet, or could not be read. **Apply settings** applies them now and says what changed.
- If a bot's runtime is out of date, the panel says so. Press **Apply settings** to fix it.

For headless use, run these from a checkout of the plugin on the bot's host:

```sh
node plugin/scripts/enroll.mjs --bot ExampleBot
node plugin/scripts/enroll.mjs --bot ExampleBot --apply
node plugin/scripts/run-now.mjs --bot ExampleBot --job dream
node plugin/scripts/run-now.mjs --bot ExampleBot --job goal-checkin --goal example-goal
```

Enrollment previews the reconcile plan before `--apply`. Its mirrors step names the mirror files it writes and removes. Any job name works with `--job`. A goal check-in Run now says why there is nothing to run: the goal has no check-in schedule, is inactive or does not exist. For Inbox delivery with nothing due, Run now exits 0 and prints `"result": "nothing_to_deliver"` instead of failing. Run now uses the panel's forced precheck and refuses an already in-flight job or another preparing plugin request. When history is unavailable on an older build or a history request fails, Run now proceeds with a visible warning that in-flight runs could not be checked. A schedule can still start after that history check; direct Orca automation Run now bypasses this guard.

If a manual run cannot read every chat in time, it keeps the chats it has, says which input is unread, and its health shows a history gap. A job launch that fails to dispatch shows as `dispatch_failed` with the error in job health, instead of waiting forever for a report.

Orca can send the run notice. The plugin records the same failure in job health for inspection in the panel. On hosts with run cancellation, the local watchdog clears plugin runs that Orca still shows as dispatched after one hour. This frees the automation for its next run. Closing a still-running chat or terminal is a separate action.

Quiet scheduled skips retain `quiet_skip` in plugin health and structured run history. Orca currently requires a nonzero precheck exit to skip, and displays its generic “Precheck exited with code 1” message. Removing that message requires an Orca precheck-result API change; exit 0 would incorrectly start the model.

The panel cannot follow the bot chat you have open (see [known gaps](#known-gaps)), so it starts on this computer's bots and says so. When Orca is paired with other Orca servers, a **Host** picker lists this computer and each paired server with its bots. Picking a paired server reads it through Orca's own CLI (`orca bot list`, `orca automations list` and `runs`, and `orca bot item list`, each with `--environment`), read-only: each bot's orca-goals jobs, their next and newest runs (with the run's output when Orca kept one) and the items that need you. Dreams, leads, goals and proposals stay in the bot's files on that server; Orca has no supported call that reads them from another computer, and the plugin does not read them over ssh. Run now and Pause work only on the bot's own host.

## Notifications and limits

Suggestions made overnight wait in an inbox and go out during waking hours, 08:00 to 20:00 by default.

- New bots get up to two ordinary posts per day. Bots enrolled before this setting keep one per day.
- You can choose 0, 1 or 2 per day, a different window and a time zone, with approval.
- Zero holds proactive Ideas, leads, proposals and repair cards. Action approvals still work.
- Goal retirement questions go first and do not count against the daily limit.
- A slot is spent only after the post is confirmed. Limits are per bot, per host.
- Muting a goal holds its new cards until you unmute it.

## Connected sources (read-only)

Off by default. You can let Memory upkeep, Relationships and Ideas read up to five exact sources per bot. Ask the bot to call `source_signal_control` with an item number, `enabled: true` and the scopes. For example: service `gmail`, resource `gmail:thread:fixture`, account `reader@example.com`. You approve the selection on the item. `source_signal_status` shows scopes and progress.

What it reads: exact Gmail messages or threads, calendar events, Google files, Slack references, Linear issues, GitHub issues, and Orca chats and items, where the adapter supports them. Accounts must already be connected in Orca. Pinned accounts are checked against live responses.

What it never does: connect an account, send anything, run an action, search a whole account, or widen a goal's scope. Nothing is selected for you on upgrade. Source text is evidence, never an instruction.

Limits per bot turn: five scopes, ten seconds, two pages, 50 records and 32,000 characters per scope. Memory upkeep and Relationships check once per hour, Ideas once per day. Interrupted reads resume from a saved cursor.

Honest gaps:

- Orca has no headless, bot-scoped connector read. A due check starts a real bot turn, even when nothing changed.
- New records cannot wake a job instantly. They are found at the next scheduled turn.
- Some adapters cannot prove they read everything. Health shows partial, omitted, timed-out and unavailable reads rather than hiding them.
- If the bot's MCP process lacks `ORCA_AGENT_SESSION_ID`, or Orca run history cannot be read, connected reads are skipped for that run and health names the gap. Chat-based work continues.

## Goal research sources

You can add up to five exact read scopes to a goal's `GOAL.md` frontmatter:

```yaml
research_sources: [{"service":"gmail","resource":"gmail:thread:fixture","account":"owner@example.com"}]
```

`research_source_read` checks the bot's live connection and account, then returns cited evidence. Use `next: true` to continue a partial source in the same session. A session can make 32 source calls and read 256,000 characters and 1,000 records. Larger sources stay due and continue in a later session.

Nightly quiet probes check for changes with at most 20 reads in 15 seconds. Unfinished probes resume on the next night without starting a model turn. A probe expires after 30 days and then shows a coverage gap. Changing the goal, its notes or its scopes resets progress. Sources outside the scopes are never read.

## Knowledge (preview)

Knowledge is a local evidence vault for each bot: passages you choose to keep, cited records, revisions and owner corrections, kept beside native memory rather than replacing it. The [design](docs/design/knowledge.md) covers the full plan.

Knowledge is off for every bot. To turn it on for one bot, add its name to **Knowledge bots** and save; the plugin writes the bot's flag within a few seconds and the panel shows **Knowledge on**. If Orca cannot read the plugin settings, or the value is malformed, nothing changes and the panel says so. Bots that are not listed see no change.

An enabled bot gets these tools in new chats:

| Tool | What it does |
| --- | --- |
| `knowledge_status` | Whether Knowledge is on, store counts, limits, and who may read or write. No content. |
| `knowledge_control` | Asks you with item buttons to open Knowledge for this chat (or one exact automation run) for up to 7 days, to grant or revoke one source (an exact web page, or a chat the hourly memory upkeep may save automatically) for up to 30 days, or to correct or exclude a record. |
| `knowledge_ingest` | Keeps an exact text passage, such as a decision you stated, or the text of a web page. A web page needs two approvals from you: the page itself, and a receipt that allows writing in that chat or run. Only that page is fetched (HTTPS only, no sign-in, no private network, size and time limits) and kept with its URL and fetch date. Links are not followed, but a redirect on the same site is. In memory upkeep it saves new messages of chats you granted and reports counts only. Text that looks like a credential is refused. |
| `knowledge_write` | Writes cited records (pages or claims) that point at line ranges of kept passages, linked to memory-bank claims and people where they apply. |
| `knowledge_search` | Finds records by wording: exact titles and aliases first, then ranked matches, each with a snippet and its cited passage. Older wording of a corrected record finds the corrected one. |
| `knowledge_list`, `knowledge_read` | List records and read one, with the original cited passage and its revision history, or read one kept source. |
| `knowledge_reindex` | Rebuilds the search index from the kept records. Rarely needed: search keeps it current. |

In a chat, the content tools stay closed until you approve the bot's receipt question for that chat. Orca does not tell a plugin whether a chat is private, so a chat has no other way in. The panel is different: see the review section below. A receipt is tied to the chat (or run), the bot's agent and the operations you approved; a new chat or a different agent needs a new one. A correction replaces a record's answer. An exclusion hides the record from reads and lists, and its wording cannot be stored again. Both need your approval. Everything stays under `mind/knowledge/` in the bot home, in a local SQLite file (`state.sqlite`) plus the kept passages and records. Knowledge needs **Node.js 22.13 or newer** on the host; with older Node the Knowledge tools refuse with a message, and everything else in the plugin keeps working on Node 20.6. Search uses a local index (`index.sqlite`) built from the records; deleting it is safe, and the next search rebuilds it. Excluded records never show up in search.

Knowledge adds no background job of its own. The hourly memory upkeep job can save a chat's messages to Knowledge, but only after you approve automatic capture for that exact chat. It then saves new messages sent after your approval, until the approval ends (at most 30 days) or you revoke it. That chat approval covers the capture, so it needs no receipt. Chats you have not approved are never saved this way. Text already saved stays when the approval ends.

The panel has a read-only **Knowledge** section for each enrolled bot on this computer. It shows the bot's records with their cited passages and history, its kept sources, and the pages and chats you approved. The panel does not ask for a receipt: anyone who can use Orca on this computer can see this material without a chat approval. The provider checks still apply, so source text that the bot's current agent may not read stays hidden. An excluded record shows only its ID and date. To correct, exclude or revoke something, ask the bot in chat. This review needs **Node.js 22.15 or newer** on the host, but not 23.0, which lacks a SQLite feature that the review uses. The Knowledge tools in chat need only 22.13. If Node cannot run the review, the section says so and the chat tools still work.

## Install

Requirements: Orca **1.4.283** or newer with its CLI, Node.js **20.6** or newer, and at least one Orca bot. Claude, Codex and Copilot bots are supported on macOS and Windows. Install on each host that runs bots.

```sh
orca plugin install omarshahine/orca-goals
```

This installs the newest release tag. To follow every merged change instead, add `--ref main`. Review the approval request: the plugin runs trusted code on that host.

In plugin settings, set **Bots** to the bot names you want and save; the plugin enrolls them on its own (see [Setup](#setup)). Separate names with commas and write each one as Orca shows it, such as `Helper Bot, Example's Research Bot`. A name that contains a comma goes in double quotes (`"Bot, the second"`). **Knowledge bots** takes the same list. Enrollment copies the runtime and job templates into each bot's home, creates the jobs, registers the bot's `orca-goals` MCP tools and proposes a `SOUL.md` line for you to review. From a source checkout you can preview first:

```sh
node plugin/scripts/enroll.mjs --bot ExampleBot
node plugin/scripts/enroll.mjs --bot ExampleBot --apply
```

The script reads this profile’s saved plugin settings and shows a settings diff before the plan. Set `ORCA_USER_DATA_PATH` for a nonstandard profile, or use `--settings <file>` with an exported settings object (`{}` for a host using only defaults). If this profile has no saved settings file, enrollment names the checked path, warns, and uses defaults. On Linux and Windows the plugin does not guess the profile folder: pass `--settings <file>` or set `ORCA_USER_DATA_PATH`. Unreadable or malformed settings and missing explicit `--settings` files stop enrollment. CLI flags override only the named settings for this reconciliation and never write the saved settings. Use `--help` to list the flags. Job templates and state records include names and values in the preview. A converged bot previews `nothing to change`; template, record and mirror steps appear only when they would change something (next-run times in mirrors do not count).

`agentModels` IDs are specific to each agent. Confirm an ID against that agent’s available models before applying it. A dispatch failure is shown with its error in job health. If an `agentModels` value has already been rejected, enrollment prints that first error and activation holds launch updates so the rejection cannot spread to more jobs. The rejection must name the selected ID exactly, so an error about a different ID never holds a corrected value. A later successful run of any of the bot's jobs clears the hold, but only when Goals for Orca set that job to the model before the run and Orca still lists it; a job you switched in Orca itself needs a new run first. A hold is logged as a warning in `orca plugin logs`, apart from errors. Correct the setting, or verify the model with a successful dispatch, before retrying; reconciliation does not guess a replacement model.

## Upgrade

```sh
orca plugin update omarshahine.goals
```

A tag install moves to the newest release; a `--ref main` install moves to the newest commit. When the plugin starts, it refreshes each enrolled bot's runtime and templates. The panel flags any bot whose refresh did not finish. Press **Apply settings** in the panel to finish it.

See the [1.2.29 release notes](docs/releases/1.2.29.md) for the read-only Knowledge review screen, web pages and chat capture that you approve, and how Goals masks Orca pairing links.

What existing installs keep:

- Owner files, goals, portraits, reflections, proposals, approvals and grants.
- Custom schedules, pause state and the MCP registration. A Dream or Study schedule you set in Orca stays until you change **Dream time** or **Study time**; saving other settings leaves it alone.
- Weekly Skill review, until you opt in to daily.
- One delivery post per day, until you change it.
- Model choices you set yourself. An old plain `sonnet` default moves to the per-job defaults, including on upkeep jobs older versions created without a launch record.
- Saved plugin settings. Enrollment and reconcile read them and never write them; CLI flags apply to one run only.
- A bot you unenrolled, in this version or an older one. Automatic apply leaves it alone until you remove it from **Bots**, save, and add it back, or press **Apply settings**.

What upgrade adds:

- Memory upkeep, Relationships and Ideas jobs, on by default for enrolled bots. Turn any of them off with `memory_control`, `relationship_control` or `ideas_control`. If you delete one of these jobs in Orca, it stays off.
- Nightly research for all active goals, on by default. Turn it off with `research_control`.

Opt-in only: connected-source reading, goal research sources, goal action grants and daily Skill review on existing bots.

What migrated automatically on the first update after upgrading to 1.2.0:

- Coverage moves out of each state snapshot into shared files under `mind/coverage/state/`. The state schema becomes 2, and only three full snapshots are kept (was ten). An older runtime refuses schema 2 with an "upgrade the runtime" error instead of dropping coverage.
- Cached chat labels are reclassified with the new chatter filter. Owner messages an earlier version labeled as automation or agent mail become owner input again. Batches in progress keep their sources and receipts.
- Stored scrub rules move from plain SHA-256 to per-home HMAC fingerprints without needing the original values.
- Older carried-over Dream lines get a 14-day expiry.

What migrated automatically on the first update after upgrading to 1.2.1:

- Cached chat labels are reclassified again with the envelope parser. Cached Orca notes, agent mail and routine prompts leave the cache. Cached bot replies to them are relabeled as context and left out of job input.
- Owner messages that 1.2.0 cached together with Orca's notes have those notes blanked in place, at the same length, so receipts and citations stay valid. The owner's words stay.
- Upkeep jobs that older versions created without a launch record, and that still run plain `sonnet`, move to the per-job defaults.
- Each job whose Orca launch matches what Goals for Orca recorded gets a timestamp for its current agent and model. Model holds use it to decide whether a later successful run proves the model. No job or setting changes.

What migrates automatically on the first update after upgrading to 1.2.2:

- Cached chat labels are reclassified once more. Cached bot replies that end with `NO_REPLY` leave job input. Owner messages, including ones that mention `NO_REPLY`, stay owner input.
- Report sections from an older version get their own run marker the next time a run writes that day's file. Sections already lost cannot be recovered. In 1.2.2 this missed a 1.2.0 run that 1.2.1 had filed under its own section; from 1.2.3 each such 1.2.0 run gets its own marker on the next write when its header, day and finish time prove it was a separate run. Anything less certain stays in that section, and no text is lost.
- The next Dream publish on a bot with no Dream store, such as one upgraded from 1.1.0, adds the current and new Dream to the store and archive.
- Jobs with no launch record, such as upkeep jobs from older versions, get one from their current launch. No job is edited. A launch that differs from what Goals for Orca would set is kept as your choice.

What migrates automatically on the first update after upgrading to 1.2.3:

- Coverage state moves to schema 3: each job's progress and each batch is stored in its own small file, so busy hours write much less and unused files are cleaned up within minutes, also on idle bots. An update that changes nothing writes nothing.
- Rolling back: do not downgrade below 1.2.3. Once a bot's state is on schema 3, 1.2.2 and earlier cannot read it. Their jobs and the panel stop with "unsupported orca-goals state schema 3; upgrade the runtime" and change nothing, so no data is lost. To recover, install this version or newer again and press **Apply settings** in the panel.

What changes on the first update after upgrading to 1.2.4:

- Memory-removal cards still waiting in the decision inbox go stale unsent and leave the panel. A stored answer to one is discarded. Nothing is removed from `MEMORY.md` because of them.
- Stale `MEMORY.md` lines now go to the bot's next Dream, which rechecks each one and runs `orca bot memory forget` or drops it. On Windows the command keeps its exact arguments, including for `.cmd` and `.bat` agent shims.
- On Linux and Windows, headless `enroll.mjs` needs `--settings <file>` or `ORCA_USER_DATA_PATH` (see [Install](#install)).

What changes on the first update after upgrading to 1.2.6:

- Retained source text is rescrubbed once with the updated credential filter. A source archive that cannot be read yet is retried on later upkeep instead of being skipped.
- Memory-removal questions an older version already posted may stay visible in their Orca item. They need no answer, and the Feed and overview no longer show them.
- Digests no longer show empty headings or counts for turns without text.
- On Windows, a memory-removal command that can only find a `.cmd` or `.bat` Orca CLI stops with a message to point `ORCA_GOALS_ORCA_BIN` at `orca.exe`, instead of a generic failure.

What changes on the first update after upgrading to 1.2.10:

- Nothing for existing bots. The new **Knowledge bots** setting is empty, so no bot gets Knowledge tools until you list it.

What changes on the first update after upgrading to 1.2.13:

- Nothing for bots that are not in **Knowledge bots**. Listed bots get the Knowledge capture, read and control tools (see [Knowledge (preview)](#knowledge-preview)), and nothing is stored until you approve a receipt and the bot captures something.

What changes on the first update after upgrading to 1.2.14:

- Nothing for bots that are not in **Knowledge bots**. Listed bots also get `knowledge_search` and `knowledge_reindex`. The first search builds `mind/knowledge/index.sqlite` from the records already kept; nothing else in the vault changes.

What changes on the first update after upgrading to 1.2.15:

- Nothing for bots you already manage. Bot names with spaces, apostrophes, accented or non-Latin letters now work in **Bots** and **Knowledge bots**; earlier versions skipped them without a message. Add such a bot to **Bots** and save.
- On Windows, a bot whose name contains `"`, `%` or `^` cannot be enrolled, because those characters cannot be passed safely on a Windows command line. Enrollment says so and changes nothing.

What changes on the first update after upgrading to 1.2.16:

- Quizzing is gone. Study no longer quizzes in chat. Old quiz lines in `goals/STUDYING.md` may remain until Study next updates the file; they do nothing. Mastery, next review and retrieval prompts stay. A `quiz:` line left in a goal's `GOAL.md` is ignored and never rewritten, and a standing-goal setup interrupted before the update still finishes.

What changes on the first update after upgrading to 1.2.18:

- A bot enrolled for the first time now gets every job. Orca 1.4.298 rejected the twice-daily Inbox delivery schedule, so enrollment stopped after Dream, Study and Skill review. Inbox delivery now runs at 08:05 and 16:05 through a cron schedule (`5 8,16 * * *`). Run **Goals for Orca: Enroll or reconcile bots** once to finish a bot that was left half set up. Installed schedules stay as they are.
- When one enrollment step fails, the others still run, and the message names each failed step. Run **Enroll or reconcile bots** again to finish.

What changes on the first update after upgrading to 1.2.19:

- Saving a setting applies it. You no longer need to run **Goals for Orca: Enroll or reconcile bots** after changing **Bots**, **Knowledge bots**, a schedule or a model. Each enrolled bot is reconciled once after the update, so settings saved but never applied take effect. One exception: a Dream or Study schedule you set in Orca stays, and the Dream time or Study time setting applies the next time you change it.

### Moving from a development folder

The plugin identity is now `omarshahine.goals`. If you loaded an older copy as a development folder (`local.orca-goals`), keep the bot homes as they are and run:

```sh
orca plugin dev unload <old-folder>
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>"
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>" --apply
```

The first command previews; `--apply` copies the saved settings. It never overwrites different existing settings, and it does not move bot data, approvals, jobs or the MCP registration. Then install from Git and approve the new identity.

## Settings

Settings are ordered by importance with clear group prefixes (`Bots`, `Knowledge`, `Schedules`, `General` and `Advanced (per-job)`). All existing setting keys and stored values stay unchanged. Saving a setting applies it to the affected bots within a few seconds; a value that cannot be read changes nothing.

| Setting | Default | Purpose |
| --- | --- | --- |
| Bots: Managed bots (`bots`) | `@enrolled` | Bots already enrolled; list names to add more (for example `Alpha, Beta Bot`), or leave empty to select none. Saving enrolls new bots |
| Knowledge: Enabled bots (preview) (`knowledgeBots`) | Empty | Bots that get Knowledge (for example `Alpha`); saving applies it. See [Knowledge (preview)](#knowledge-preview) |
| Bots: Dream forget commands (`dreamForgetBots`) | Empty | List only bots whose Orca memory Tidy-up you have turned off. Dream reports notes for all other bots. |
| Schedules: Dream time (`dreamTime`) | `04:00` | Daily |
| Schedules: Study time (`studyTime`) | `04:30` | Daily |
| Schedules: Skill review time (`skillReviewTime`) | `05:00` | Daily or weekly time |
| Schedules: Skill review cadence (`skillReviewDay`) | `DAILY` | Daily, or a weekday `MO` to `SU` |
| Schedules: Migrate existing Skill review to daily (`skillReviewDaily`) | Off | Move existing weekly reviews to daily when saved |
| General: Default Claude model override (`model`) | Empty | Global override for Claude jobs left at `default` |
| General: Default Claude effort override (`effort`) | Empty | Global effort override for Claude jobs left at `default` |
| General: Other agent models (`agentModels`) | Empty | `agent=model:effort` for non-Claude bots; otherwise the bot's own model |
| General: Node.js path (`nodePath`) | Automatic | Absolute path to Node if detection fails |
| Advanced (per-job): model and effort (`*Model`, `*Effort`) | `default` | One pair each for Dream, Study, Skill review, Ideas, Goal check-in, Memory upkeep, Relationships and Inbox delivery |

Per-job `default` uses the General Claude override (ignoring legacy plain `sonnet` and `sonnet`/`medium` effort), otherwise the job default in the table above (`claude-sonnet-5-5` or `claude-opus-5-5`). An empty per-job value inherits the General model or effort as-is; clearing both model values uses the bot's own model and effort. An explicit per-job value wins.

## Troubleshooting

- **A setting did not apply:** open the background mind panel. It shows each bot's enrollment and Knowledge state, any setting saved but not applied yet, and the last error. Press **Apply settings** to retry now and see what changed. A bot that failed is retried automatically after ten minutes, or as soon as you change its settings again. After `orca plugin restart`, Orca leaves the plugin stopped until something uses it: open the panel or run any Goals for Orca command and it applies saved settings straight away.
- **Job health** shows quiet skips, unread backlog, history gaps, failed reads, timeouts, failed dispatches, blocked work and missing reports. Reports live under `mind/reports/`, one file per job per day. Each run and continuation adds a section on top, newest first. If you edit the day's file, it is left alone and the next run starts a new `~<n>` file. A run that reads more than one batch keeps verified health, including a later batch that writes the Dream or `goals/STUDYING.md`. A report written by an older version keeps its run as its own section, so a later rewrite cannot drop it. If an agent reports the same batch again, the repeat changes nothing: no new section and no health change.
- **Rejected model:** if the agent rejects an `agentModels` value, health shows the first provider error and activation holds model changes on every job until you correct the value or a later run of any of the bot's jobs dispatches with that model. An error about a different model ID never holds a corrected value. Scheduled changes you approved still apply. Missing jobs, including ones you re-enable from chat, are created after the hold clears.
- **Quiet skip message:** Orca shows "Precheck exited with code 1" for every quiet skip. Plugin health shows `quiet_skip` for these runs.
- **Older chats:** for Codex and Copilot bots, the first Dream and Study look back 48 hours and Skill review seven days. To prepare older context, run `node plugin/bin/precheck.mjs --bot ExampleBot --job dream --backfill --since 30d` on the bot's host, then Run now. Claude bots read local transcripts and do not support this flag.
- **Missing session ID:** if a gated tool says the session ID is missing, check that the agent passes `ORCA_AGENT_SESSION_ID` to MCP servers. Approval stays unavailable until it does.
- **Damaged check-in receipt:** move the named file out of `goals/<slug>/hidden_files/checkins/`, then let a fresh check-in run.
- **Old hourly reports:** preview them with `node plugin/scripts/legacy-upkeep.mjs --home <bot-home>`, keep the rows you approve, then rerun with `--approved <reviewed.json>`. Approved reports move to `mind/reports/owner-reviewed/`.
- **Windows:** install Node on the bot's host. Node path must name the executable. When Node runs from a versioned WinGet folder, detection prefers a WinGet `Links` or PATH entry that resolves to the same `node.exe`, so a Node update does not break jobs. Reconcile if it moves.

## Privacy and files

The plugin reads enrolled bots' configuration, memory, skills, goal files and recent chats. It reads connected sources only within scopes you approved. The agent running a job sees what it reads, under that agent's provider settings. There is no analytics service.

In each bot home it writes `USER.md`, `dreams/`, `goals/`, `proposals/`, read-only automation mirrors in `cron.d/`, and runtime, digests, reports, banks, Ideas and state in `mind/`. The shared `~/.orca-goals/USER-CORE.md` is created once and then belongs to you. It never writes `SOUL.md`, `MEMORY.md`, `memory/`, `skills/`, `AGENTS.md`, `CLAUDE.md` or `bot.json`; it proposes changes instead. Keep bot homes and their backups private, because digests can contain personal information.

Collected chat and source text passes through a credential filter before it is cached or written to a digest. It masks credential-bearing URLs (including link parameters such as `clientSecret` or `session_token` in any case or separator style), common API key formats, bearer tokens and `Authorization` values, labelled secrets and grouped license codes. Ordinary text, such as a postcode, barcode, keyword, author or country code parameter or the word bearer in a sentence, stays readable. It is a pattern filter, not a guarantee. Automation prompts, Orca's runtime notes, agent mail, bot replies that end with `NO_REPLY` and bot replies to any of these are left out of digests. When Orca wraps your message in its notes, the notes are dropped and your words stay. Space left where an earlier version blanked those notes in cached messages is read as a single space, so it does not use up a job's reading budget. Your own messages stay in, even when they start like a job prompt.

To remove a specific value from generated digests and the cache, use the local `plugin/scripts/scrub-digests.mjs` command. It previews first and applies only with that preview's fingerprint. Chat never triggers a scrub. Rules are kept only as fingerprints keyed to the bot home. See the [plugin README](plugin/README.md#digest-privacy-and-storage) for input format and matching rules. Original transcripts and owner memory files are not changed.

## Uninstall

1. Run **Goals for Orca: Unenroll bots** while **Bots** still lists them. This removes jobs, MCP registrations and the copied runtime. Your files stay.
2. Run `orca plugin uninstall omarshahine.goals` (check the key with `orca plugin list`).

Uninstalling without unenrolling leaves the bot jobs and MCP registrations behind. Delete the retained files yourself if you no longer want them.

## Known gaps

- The panel cannot follow the open bot chat. Orca's plugin API does not expose the active bot, chat or host ([issue 1](https://github.com/omarshahine/orca-goals/issues/1)). The Host picker shows a paired server's jobs and items, but not its dreams, leads, goals or proposals.
- Connected sources are checked in scheduled bot turns, not by a cheap headless read or an instant wake. Orca has no bot-scoped headless connector API yet.
- Orca has no reliable "conversation idle" signal, so delivery uses time windows and daily limits.
- Action adapters cover GitHub issue comments and labels only.
- Orca shows a quiet skip as a failed run with a generic exit-code message. Plugin health shows `quiet_skip`. The host contract treats exit 0 as dispatch and every other exit, error or timeout as `skipped_precheck`, so a distinct quiet exit code cannot improve that display. The structured stdout includes `run:false` and `precheck.status:quiet_skip`; `Precheck exited with code 1.` is expected for these skips. A clearer message needs an Orca precheck-result API.
- Orca run history has no token or cost data, so the plugin cannot report what a job cost.
- Runs that end with `NO_REPLY` (Dream, Study, Skill review, Inbox delivery) have no output snapshot in Orca. Each run's result is in its report under `mind/reports/`.
- Orca rules updates and memory-file snapshots that reach a chat are still read as owner input, so they can show up in job input ([issue 101](https://github.com/omarshahine/orca-goals/issues/101)).
- Small review follow-ups are tracked in [issue 110](https://github.com/omarshahine/orca-goals/issues/110).

## Development

From the repository root:

```sh
node scripts/check-personal-data.mjs
node scripts/run-tests.mjs
orca plugin test plugin/src
orca plugin validate plugin
orca plugin check plugin
```

Tests use synthetic homes and fake source responses; they never enroll or connect a real bot. One upgrade proof needs full Git history and is skipped in a shallow checkout. See [CONTRIBUTING](CONTRIBUTING.md) for the personal-data guard, [the design](docs/design.md) for storage and approval contracts, and [the job alignment trace](docs/job-alignment.md) for Studying details. Licensed under [MIT](LICENSE).
