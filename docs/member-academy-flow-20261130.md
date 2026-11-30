# Member builds and Agentic Academy

State: READY FOR REVIEW (design); implementation NOT BUILT.
Owner: Codex, HQ claim 736. Lane: mainstream. Date: 2026-11-30.
Destination: Runtime draft PR108; workflow execution and lesson machinery belong in
the existing Foundry. Next: implement one member-build walkthrough before scaling.

## Direction from DW

Outside members should join, create and build on the system. Their work should create
tasks and lessons for the agent team and Agentic Academy. Agents remain prominent,
but status cards alone are insufficient: show what happened, explain the result,
and let a member inspect the evidence. This supersedes cards as the complete UX.
Interpreting "internet agents" as the internal agent team; not a verified distinction.

## First journey

Join -> choose a workspace -> describe a build -> review the proposed tasks and
required permissions -> start authorized work -> watch progress -> inspect the
result walkthrough -> review a candidate lesson.

Start with a person and an outcome. Keep identity plumbing out of the initial form.
The first build asks what to make and what a successful result looks like. Offer
a guided example, clearly identified as an example. Show budget and permission
boundaries before execution; missing permission becomes a specific request.

An account identifies the member. A workspace groups their projects. An agent seat
is an individual agent identity within that workspace, not a task or a human account.
A seat can handle many tasks; grants determine its allowed actions and limits.
Twenty agents would require twenty distinct identities under the workspace's
entitlement and limits, not twenty tasks. Do not promise unlimited seats or pricing.
Current seat minting is admin-only; member self-service requires a scoped path,
not public access to the admin mint endpoint.

## Visible work

Each agent card leads to its task's walkthrough:
1. Request: intended outcome and agreed completion checks.
2. Steps: observed execution events, who acted, timestamps, and waiting states.
3. Change: before/after preview or linked artifact when available.
4. Verification: checks actually run, outcomes, failures and evidence links.
5. Result: what changed, what remains, and the next responsible person or agent.

For invisible work, generate a relevant explanation diagram from recorded actions
(for example, an endpoint request/response path). Label it an illustration. Never
invent execution, screenshots, progress, passing checks or proof of completion.
Keep the plain-language walkthrough primary and technical receipts expandable.
Pending, failed, stale and unavailable evidence must remain distinguishable.

## Build -> lesson -> reuse

A completed or failed build can produce a candidate case study: goal, approach,
observed result, evidence, failure mechanism, correction, and a small exercise.
Lessons are for human members as well as internal agents. A lesson can be retained
as a case study without becoming an instruction that automatically governs agents.

Promotion to a reusable agent procedure requires review and executable verification,
including a negative control that fails for the broken behavior. Store the procedure
with its scope and source evidence; re-verify on reuse and demote on failure.
This is not automatic model-weight training. Reuse existing Foundry dies/runbooks.

Member work stays private by default. Shared Academy material must be generalized
and scrubbed of credentials, private data and proprietary content, with appropriate
sharing authority. A successful build does not automatically publish a lesson or
marketplace listing, grant broader access, or authorize spending.

## Existing foundations and boundaries

- Runtime: seats, scoped grants, agent identity and execution receipts.
- Foundry: docs/SCHOOL-OF-SLOP.md, docs/beginner-funnel-design.json,
  docs/SLOP-LESSON-1.md and school-org-staging contain prior school designs/examples.
  These files establish prior art, not a verified live Academy service.
- The school plan places external learners outside the house organization, using
  their own identities. Preserve that boundary; house test activity is not external
  adoption. This design does not create an organization or change access.
- Current PR108 supplies read-only agent/task cards, not this end-to-end journey.

## First implementation acceptance criteria

Use one real consenting external member and one bounded build as the pilot, preceded
by an explicitly labeled fixture demonstration. The implementation owner must:
- Enforce workspace isolation and granted task scope server-side.
- Link the task to actual events, artifacts and verification receipts.
- Render both a visible output and an intangible-work explanation honestly.
- Demonstrate missing evidence, failure and permission-needed states.
- Produce a private candidate lesson linked to its task; require review for reuse.
- Prove a promoted procedure's negative control fails as intended.

Status: NOT BUILT. Engineering owner: unassigned. Destination: Runtime/Foundry
workflow integration. Exact next step: trace existing task/event/receipt identifiers
and implement a single task-detail walkthrough against real stored evidence.
No deployment, member provisioning, payment or Academy publication occurred here.
Shared-memory service returned 401 during orientation; git and HQ preserve this
checkpoint pending restoration of the mainstream memory connection.
