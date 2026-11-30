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

Validation: projection tests, production bundle and local Chromium desktop1360 /
phone390 fixture. Fixture screenshots explicitly label sample data, never live proof.
Release/live verification must be recorded separately in OPEN-LOOPS.md.


## Connected view, 2026-11-30

Implemented follow-up: embed the focused DevDesk board at
/board?surface=runtime#p-journey. Its own sealed session owns its records/actions;
no credential copy, postMessage data channel, new grant or approval handler.
Desk scope remains explicitly separate from Runtime's workspace filter. Existing
Runtime task reports and local approvals remain available below the live panel.

Deployment dependency: DevDesk codex/runtime-live-map-20261130 must be released
and its focused map verified before merging this Runtime connection. Backend
exposes bounded task/ship/call records, task-room walkthroughs and exact approval
controls. Eight-second polling reads records; the existing Ship loop continues already-authorized automatic stages and retains approval stops.
Fresh working ship states animate; stale/missing reads stop motion. This does not
yet instrument arbitrary external editor, terminal or tool activity.
