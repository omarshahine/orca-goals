# orca-goals

A background mind for your Orca bots. It keeps learning, goals and proposals in Markdown files you can inspect and keep.

- **Dreaming** reviews recent conversations, updates a cited portrait of the owner and writes a nightly reflection.
- **Studying** tracks learning goals, review dates and retrieval prompts. Quizzing starts only when you enable it in a goal's `GOAL.md`.
- **Goals** connect an agreed outcome to an Orca item, with optional scheduled check-ins and saved inputs.
- **Skill review** proposes reusable skills from repeated work. Proposals stay proposals until you approve them.

The **Background mind on this host** panel shows pending leads, proposals, goals and job health for bots managed by this host's plugin. Its total is a host aggregate and stays the same when you switch chats. Paired hosts have separate bot data. The current Orca plugin API exposes workspace context, without the active bot chat or its host, so the panel does not select or highlight a bot from the open chat. Its controls run jobs, pause and resume bots. Owner approval for goal creation, scheduling, closure and lead decisions uses a one-time comment on an Orca item.

## Requirements

- Orca **1.4.283 or newer**, with its CLI available.
- Node.js **20.6 or newer**, available on the host running the bot.
- At least one Orca bot. Claude, Codex and Copilot bots are supported on macOS and Windows. Install separately on each Orca host that runs your bots.

## Install and enroll

```sh
orca plugin install https://github.com/omarshahine/orca-goals
```

Review the requested access. Run the exact approval command Orca returns, including its `--approve <fingerprint>` value. This plugin runs trusted code with your account's filesystem and CLI access.

In Orca's plugin settings, set **Bots** to the comma-separated names of the bots you want to enroll. Run **orca-goals: Enroll or reconcile bots** from the command palette. Reconcile again after upgrading the plugin or moving Node; it refreshes each bot's copied runtime and jobs while preserving its records and pause state.

The default, `@enrolled`, manages bots that already have an orca-goals runtime in their home. A new installation has none selected; an upgrade keeps controls for previously enrolled bots even if their names were never saved in settings. Explicitly saved names take precedence, and an empty setting selects no bots. Unenroll bots before removing them from the selection.

Enrollment creates Dream, Study and weekly Skill review automations, registers the bot's `orca-goals` MCP tools and proposes a `SOUL.md` line to load its owner portrait. Review and apply that line yourself. Start goals in the bot's chat: discuss the outcome, let it create an Orca item, then comment the exact approval line it requests on that item.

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

## Operations and recovery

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

Reports can request a message to the bot's home chat, with deduplication and a daily limit. Background jobs cannot approve goals or leads. Keep bot homes and their backups private: digests and generated files may contain personal information from conversations.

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
