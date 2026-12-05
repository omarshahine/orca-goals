# orca-goals

A background mind for your Orca bots. It keeps learning, goals and proposals in Markdown files you can inspect and keep.

- **Dreaming** reviews recent conversations, updates a cited portrait of the owner and writes a nightly reflection.
- **Studying** tracks learning goals, review dates and retrieval prompts. Quizzing starts only when you enable it in a goal's `GOAL.md`.
- **Goals** connect an agreed outcome to an Orca item, with optional scheduled check-ins and saved inputs.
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

In Orca's plugin settings, set **Bots** to the comma-separated names of the bots you want to enroll. Run **orca-goals: Enroll or reconcile bots** from the command palette. On activation, the plugin refreshes code and job templates for already enrolled bots. It preserves their owner files, approvals, pause state and schedules. Reconcile after moving Node or to retry an interrupted runtime upgrade.

### Migrate an existing development install

Before switching, unload the old development folder with `orca plugin dev unload <old-folder>`. Do not unenroll the bots or uninstall their runtime. From this checkout, preview the settings migration, then apply it using the same directory:

```sh
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>"
node plugin/scripts/migrate-settings.mjs --user-data "<Orca user-data directory>" --apply
```

Use the Orca host's actual user-data directory (the directory containing `plugins-data`). The script copies only `plugins-data/local.orca-goals/settings.json` to `plugins-data/omarshahine.goals/settings.json`. It preserves the source, refuses conflicting destination settings and safely resumes after interruption. It does not copy approvals or change bots, automations or MCP registrations. If no legacy settings file exists, there are no saved overrides to copy; the new plugin defaults to already enrolled bots. Install from Git using the command above and review its new identity's approval request. Keep the bot MCP name `orca-goals`, existing automation names and Markdown paths unchanged. These are independent of the installed plugin key.

The default, `@enrolled`, manages bots that already have an orca-goals runtime in their home. A new installation has none selected; an upgrade keeps controls for previously enrolled bots even if their names were never saved in settings. Explicitly saved names take precedence, and an empty setting selects no bots. Unenroll bots before removing them from the selection.

Enrollment creates Dream, Study, weekly Skill review and an **08:05 daily inbox delivery** automation, registers the bot's `orca-goals` MCP tools and proposes a `SOUL.md` line to load its owner portrait. Existing installations need one reconcile to add the delivery automation; activation continues to refresh runtime files without changing schedules. Review and apply the SOUL line yourself. Start goals in the bot's chat: discuss the outcome, let it create an Orca item, and answer its approval question. You can still comment the exact fallback phrase on that item.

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

For a lead, the buttons are **Yes**, **No** and **Not now**. Yes confirms a lead for discussion, with no goal creation or recurring execution. No retains the rejection so inference does not reopen it. Not now snoozes it for seven days, including across repeated inference. Known lead and proposal sources are checked again before delivery and before accepting an answer; changed suggestions need a fresh decision.

In an owner chat, the bot can use `decision_list` at a natural pause, `decision_deliver` to offer one pending suggestion, and `decision_resolve` to record the owner's item answer. Suggestions remain in Markdown and the panel. A reserved slot is separate from a successful delivery receipt: failures retry, and a lost response is recovered using the item's file link and existing ask event. Run the delivery command returned by `run_report` so it can record a confirmed receipt.

Every gated action returns an item-ask command with **Approve** and **Not now** buttons. Approval requires an owner-authored answer bound to that question's immutable ask event ID, the current action and its arguments. Bot replies, unbound comments and answers to other asks do not count. The exact typed phrase remains a fallback. An ordinary chat quote or model-supplied yes never approves an action.

## Operations and recovery

Job health distinguishes quiet skips, unread input, failed reads, consent failures, timeouts and missing final reports. The panel shows the copied runtime stamp and flags an incomplete upgrade. Older reports remain visible as report-only evidence when structured history is unavailable. Background tools count recovered errors in the current MCP session. Dream and Study must write their required artifacts before reporting success, or explicitly report `no_change: true` after reviewing the evidence. A report without a matching precheck is unverified.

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

Reports can queue an owner decision item, with deduplication, quiet hours and a daily limit. The inbox and receipts live in versioned state; linked decision text is under `mind/inbox/`, and approval context is under `mind/approvals/`. Background jobs can deliver a saved question but cannot approve goals or leads. Keep bot homes and their backups private: digests and generated files may contain personal information from conversations.

## Uninstall

First run **orca-goals: Unenroll bots** while your Bots setting still lists the enrolled bots. This removes their plugin automations, MCP registrations and copied runtime. It keeps portraits, dreams, goals, proposals, mirrors, reports, digests, state and the shared core.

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

The panel warns when an enrolled bot is missing the daytime delivery automation, even when its runtime is current. Run Enroll or reconcile bots once to finish setup after an update. Owner No and Not now decisions remain bound to lead identity across evidence refreshes; delivery consumes these authenticated answers before choosing another suggestion. Reports without a message never reserve a delivery slot.
