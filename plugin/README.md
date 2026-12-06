# orca-goals plugin

This folder holds the manifest, trusted worker, bot runtime, MCP tools, job templates and review panel.

Job templates live in `templates/jobs/`: Memory upkeep, Relationships, Ideas, Dream, Study, Skill review, Inbox delivery and Goal check-ins. Enrollment copies the runtime and templates into each bot's `mind/` directory.

See the [project README](../README.md) for what each job does, install and upgrade steps, settings, privacy and uninstall. See the [design](../docs/design.md) for storage and approval contracts.

From the repository root, run `node --test plugin/test/`, `orca plugin test plugin`, `orca plugin validate plugin` and `orca plugin check plugin`.
