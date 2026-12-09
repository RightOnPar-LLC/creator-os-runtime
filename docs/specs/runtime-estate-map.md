# Runtime estate map

DW direction, 2026-11-30: Runtime is the owner surface. Tasks, approvals and
visible progress belong here. DevDesk is the agents' work system, not an owner
workflow the member must learn. This supersedes the earlier direction to send
members to DevDesk from every task card.

Built: first read-only map projection over existing Runtime estate.job records.
Stable agent colour plus name; explicit location zones; blocked status and reason;
unknown locations remain unknown; pink Runtime approval entry stays above map.
Existing approval handler, exact request confirmation and authorization are unchanged.
Locations are conceptual estate areas, not verified network topology or health.
Saved reports are not heartbeats. There is no decorative running animation.

Next owner: Runtime/DevDesk integration agent, work208. Implement scoped DevDesk
work/call projection into Runtime before retiring owner-facing DevDesk approvals.
Runtime approvals shown here are Runtime approvals only; DevDesk calls are NOT
silently unified. Preserve each system's request ID, revision and authorization.

Then extend existing task events with tenant, agent, task/run, explicit location,
previous location, event ID, sequence and timestamp. Only fresh authorized events
move a node or animate a route; stale/missing feeds stop motion and say why. Test
foreign scope, revoked access, out-of-order events, reconnect/replay and reduced
motion. Do not infer network access from map adjacency. No new message broker.

User experience target: map as main canvas, selected task walkthrough as drawer,
blocked node with cause/next owner, pink exact-action taps, evidence-linked completed
nodes. Existing private-room/public-receipt separation remains binding.

## Member UI rule, 2026-11-30

DW: make the UI understandable before activating the agent adapter. Show at most
four items in a list, then an explicit click to see the rest. Keep labels plain,
related controls aligned and the next action obvious. This applies to section
choices, workspace choices, map places/agents, requests, activity and saved tasks.
Expanded detail is user-selected; it must survive refresh without losing focus.
Counts include hidden items. A selected request retains its original identity,
scope and confirmation; collapsing a list never discards or approves a request.

Three hardening lenses for this surface:

1. Clarity: a member can name the task, status and next action without learning
   infrastructure metaphors. Details explain evidence and limits when needed.
2. Layout/accessibility: four visible siblings, accessible disclosure, consistent
   alignment, keyboard focus and no overflow at desktop or phone widths.
3. Trust/behavior: scope remains explicit, stale/unavailable is not live,
   permissions are not activity, and approval is not proof of completion.

The executable disclosure controls live in `test/agent-overview.test.mjs`, already
run by the required source suite. `test/runtime-ui.browser.mjs` exercises the real
assembled page against local sample data, including seventh-request access,
exact identity, cancelled confirmation, refresh state/focus and signed-out frame
removal. Screenshots from that fixture are sample UI evidence, not live work.
Run the browser proof with `CHROME_PATH` when Chrome is not at the Windows default;
`UI_PROOF_OUT` selects its local artifact directory. Release status is recorded
separately in OPEN-LOOPS and the work208 handoff.

### Hardening findings closed in this pass

| Finding | Fix and failing control |
|---|---|
| Same task ID in different workspaces copied the wrong brief | Copy identity includes workspace and task; `copyScope` mutation is rejected. |
| Focus retained a stale task and old copy action | Redraw with stable agent identity; copy resolves current data; `staleFocus` and `staleAction` rejected. |
| Same-sized approval responses left old status actionable | Reconcile changed payload, not count; `approvalStatus` rejected. |
| Sign-out left private cached records or late responses | Clear private UI/cache and reject previous-session responses; `privateCache` and `lateRead` rejected. |
| Workspace selector contradicted a task URL | Drop obsolete tenant parameter on selection; `routeScope` rejected. |
| Polling reopened deliberately collapsed choices | Reveal a changed selection once; `collapse` rejected. |
| Agent filter inherited another filter's expansion | Disclosure scope includes task filters; `agentFilter` rejected. |
| Approval focus disappeared during child rendering | Restore after rendering, only for the same request; `approvalFocus` rejected. |
| Memory displayed every record at once | Four-record preview and explicit remainder; `memoryLimit` rejected. |
| Selecting a fifth agent hid the active filter and lost focus | Reveal the changed selection and restore stable chip focus; `hiddenAgent` rejected. |
| An old poll batch restored private records after a new sign-in | Check the session epoch around the complete batch; paired Node control removes the guard and fails. |

Run `node test/runtime-ui.mutations.mjs` for these twelve local browser negative
controls. Each must fail at its named behavioral assertion, not merely crash.
The original backend permission and approval handlers retain their existing
checks; this pass closes misleading or stale presentation around them.

Validation: 18 projection/behavior tests, production bundle and local Chromium
1360 / 390 / 320px fixture. Two independent reviews closed the reported findings;
the second reviewer rechecked only the final four fixes. The full source suite
passed before the final UI fixes; the affected tests and browser controls passed
again afterward. Fixture screenshots explicitly label sample data, never live proof.
Release/live verification must be recorded separately in OPEN-LOOPS.md.


## Connected view, 2026-11-30

Implemented follow-up: embed the focused DevDesk board at
/board?surface=runtime#p-journey. Its own sealed session owns its records/actions;
no credential copy, postMessage data channel, new grant or approval handler.
Desk scope remains explicitly separate from Runtime's workspace filter. Existing
Runtime task reports and local approvals remain available below the live panel.

Deployment dependency: DevDesk PR160 and Runtime PR110 are merged source. This
supersedes the earlier instruction to wait for those merges. The paired UI
simplification still needs the guarded DevDesk release and Runtime rollout,
followed by signed-in verification before activating the adapter. Backend
exposes bounded task/ship/call records, task-room walkthroughs and exact approval
controls. Eight-second polling reads records; the existing Ship loop continues already-authorized automatic stages and retains approval stops.
Fresh working ship states animate; stale/missing reads stop motion. This does not
yet instrument arbitrary external editor, terminal or tool activity.

## Task-to-execution direction, 2026-12-08

DW requested a provable platform from the Control Deck: ask for a task in the
surface, then use the relevant code, local execution, cloud, network and browser
capabilities from that task. This extends the connected view; Runtime remains
the owner surface and DevDesk remains the work system behind it. The Sites
Control Deck is an entry surface, not a second execution or identity authority.

Desired experience: ask -> inspect the proposed actions and targets -> run within
existing authority -> watch terminal/browser progress -> inspect results and proof
-> resume the same task. Select relevant capabilities for the outcome; the aim
is complete usable coverage, not calling every tool for every task.

Each capability must separately show discovery, connection, authorization and
proof. Proof names the tested version, environment, time, limits and evidence;
an old passing test is retained within its scope, not presented as current health.
An agent-session tool is not automatically callable from the deployed website.

DW follow-up: proof may originate elsewhere. Import references to existing
evidence with its issuer, source revision/artifact digest, test method and result,
environment/configuration, timestamp and known scope. Check authenticity and
applicability before reuse; signatures establish origin/integrity, not truth.
Label inherited evidence separately from checks performed here. Preserve valid
component proof and test the integration delta: routing, caller identity, input
binding, result association and recovery. A different execution environment may
need compatibility checks; no blanket rerun and no blanket equivalence. Changed
versions or invalidated assumptions mark the affected proof stale without erasing
history. An independent verifier can corroborate evidence with its own run.

Each action declares its adapter, target, allowed inputs, expected result,
permission, cost, timeout, cancellation and verification method. The server
resolves approved target identifiers; an arbitrary tunnel URL is not execution
authority. Reuse existing gateways and workers. Keep credentials server-side.
Local code executes in the approved workspace/isolation profile; cloud execution
uses its existing scoped service. Browser actions use a separately authorized
session and allowed destinations. Browser content remains untrusted task data.

The selected task drawer has four views: plan, terminal, browser, and evidence.
Use actual worker output and browser observations; show a browser preview only
where supported. Do not substitute an animation for activity or assume a remote
browser provides an embeddable video stream. Show a clear connection state and
the manual step when an owner must sign in or start a session.

Bind task, operation, execution run and receipt explicitly under their owner.
Refresh, network changes and reconnect reattach to persisted progress. Replaying
a request preserves its identity; changed inputs require a new operation. An
unknown outcome requires reconciliation before retry. Cancellation is complete
only when acknowledged by the executing adapter; disconnect is not cancellation.

First acceptance flow (implementation still NOT BUILT/NOT VERIFIED here):
1. From the task surface request a read-only staging health check against one
   configured target, showing the target and existing caller scope.
2. Dispatch through the existing Runtime/DevDesk adapter route. Save the task,
   operation and run identities before work; stream or poll real bounded output.
3. In an authorized browser session inspect the relevant staging result page.
   Attach the actual observation to the same task; no external send or purchase.
4. Verify the returned health/result and attach logs, revision, environment and
   receipt. A failed check stays failed even if command execution succeeded.
5. Refresh and reconnect to the same run; prove no additional worker execution.
   Reject wrong-owner access, expired authorization, altered replay inputs and
   forged completion. Test disconnects and report uncertain outcomes honestly.

Pickup evidence on 2026-12-09 UTC: DevDesk work208 handoff754 reports a remote
duplicate-callback negative-control gap; work229 handoff724 retains the isolated
runtime_health adapter as NOT BUILT behind the UI release prerequisite. These
are prior reports, not fresh execution tests. browser_sessions returned an empty
list in this session. Reconcile current release/source status before implementing;
retain prior NATS and persistence evidence. No gateway, tunnel, browser session,
grant, worker or deployment was changed by this direction checkpoint.

Owner/destination: work208 for the task surface and associations, work229 for
the bounded staging adapter. Extend this existing route; do not open a parallel
platform backlog. Later adapters must pass their own positive and negative
controls before being labeled proven. Exploration and novel workflows still
produce explicit results, evidence and reusable methods when validated.
