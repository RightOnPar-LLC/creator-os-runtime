# Agent-first Runtime overview

State: READY FOR REVIEW. Owner: Codex, HQ claim735. Lane: mainstream.
Destination: the existing Runtime bundled UI; local preview first for collaborative review.

DW chose: agents first, with each agent's task, status and next step.

Implemented:
- Agent/workspace cards join exact reported agent identities with live grant holders.
  Root credentials and owner-only handoffs are excluded from the agent roster.
- Task title, last reported status, timestamp, next step, and scoped handoff links.
- Unfinished reports older than24 hours or undated are explicitly unconfirmed.
  Completed historical reports do not request a new update. Missing next steps stay missing.
- Copy handoff copies the existing brief, prefixed with a freshness warning when needed.
  It does not dispatch an agent or spend money.
- Wallet is on its existing tab. Permission/guardrail detail is expandable. Inbox remains.
- The header now says "with access" rather than implying granted agents are running.
- Background refresh preserves focused card actions; failed task refresh is visible.

Design: operational dashboard; primary heading and agent cards lead; task → reported
status → next step → handoff diagram explains the workflow. Existing Piano Neon palette.

Validation:522 existing source tests passed;10 projection controls passed; production
bundle built. Browser preview: desktop and390px mobile inspected, no overflow or console
errors; Codex handoff link selected only Codex's task. Fixture server binds127.0.0.1,
labels all content sample data, and refuses non-GET requests. No production data copied.

Review: normal-risk read-only UI change. Checked escaping, exact identity/workspace
matching, no-task and failed-load states, stale-vs-completed semantics, keyboard focus,
and script strict mode. No auth, permissions, budgets or dispatch behavior changed.

DW's subsequent direction: show visual task walkthroughs and connect external-member
builds to reviewed Academy lessons. Cards are a foundation, not the complete UX.
See [member and Academy flow](member-academy-flow-20261130.md) for the design contract,
existing school prior art, unbuilt integration and exact next implementation step.
Next: trace task/event/receipt identifiers and implement one evidence-backed task
walkthrough before release through the existing staging→production deployment path.
Not deployed. Source branch: codex/agent-overview-20261130.
Shared-memory handoff is unavailable (401); preserve this git checkpoint and HQ claim.
