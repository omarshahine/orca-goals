---
status: proposed
kind: soul
date: {{DATE}}
bot: {{BOT_YAML}}
source: orca-goals enrollment
---

# Proposed SOUL.md line

orca-goals enrolled {{BOT}}. For the bot to load its portrait of the owner at the start of each chat, add this line to `SOUL.md`:

> {{SOUL_LINE}}

Review the line and add it to `SOUL.md` yourself if you want it. The inbox question records your review decision; it does not apply this proposal. You can decline or defer it; the files remain available even without the SOUL line.

You may also add this chat instruction after reviewing it:

> At a natural pause in an owner chat, check the orca-goals decision inbox with decision_list. Offer at most one pending lead with one cited reason through decision_deliver, respecting snoozes, quiet hours and the shared daily allowance. Record an item answer with decision_resolve; do not treat quoted chat text as approval.

The MCP server also supplies standing-goal capture instructions at initialization. The runtime copy is `mind/GOAL-CAPTURE.md`; read it when the owner asks for recurring work. It keeps inferred candidates separate from the exact owner-approved recurring plan.
