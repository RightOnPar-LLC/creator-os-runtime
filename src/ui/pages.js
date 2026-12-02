// The runtime's human pages (DW, 2026-10-30: "out with the old, in with the new"). They live in this repo and
// ship in the bundle, so git == live: the old cockpit was a doc pasted into the database (`_cockpit`), which
// nothing reads any more. The Bun text imports below are inlined by `bun build`, so production still runs one file.
//   /        the Runtime Browser: grants, worlds, receipts, ledger, memory, the Crown, and the seal
//   /loop    one world's live loop          /card   a person's world          /invite   choose your way in
// Every page reads only this runtime's own API. Signed out they show only what /health and /status.json
// already make public; signed in, /api/admin/* rides on the operator session cookie.
import look from "./look.css" with { type: "text" };
// seat.css (Piano Neon) stays in the repo for seat surfaces; runtime pages wear the Movement iron.
import estateMap from "./estate-map.js" with { type: "text" };
import agents from "./agents.js" with { type: "text" };
import agentLook from "./agents.css" with { type: "text" };
import kit from "./kit.js" with { type: "text" };
import runtime from "./runtime.html" with { type: "text" };
import loop from "./loop.html" with { type: "text" };
import card from "./card.html" with { type: "text" };
import invite from "./invite.html" with { type: "text" };
import verify from "./verify.html" with { type: "text" };
import tap from "./tap.html" with { type: "text" };
import signature from "./signature.js" with { type: "text" };

// The Movement iron (look.css) is the one look for every runtime page. The Piano Neon seat
// theme used to be injected here after it and painted over the iron tokens, so the runtime
// never looked iron-clad. These pages no longer load it, and the Movement fonts stay linked.
const fill = (html) => html.replace("/*LOOK*/", () => look).replace("/*KIT*/", () => kit)
  .replace("/*AGENTS*/", () => estateMap + "\n" + agents).replace("/*AGENT_LOOK*/", () => agentLook);
// The Tap Tray (routes/tap.js) is self-contained: its own iron, plus the estate signature served beside it.
export const TAP_PAGE = tap;
export const TAP_SIGNATURE = signature;
export const PAGES = { runtime: fill(runtime), loop: fill(loop), card: fill(card), invite: fill(invite), verify: fill(verify) };

// Sent with every page: no referrer leaking a /?connect=… request id, and the browser never caches a page
// that may show signed-in data. Framing is left as it was (the deck shows the runtime in its centre); a
// cross-site frame carries no session anyway, because the cookie is SameSite=Lax.
export const PAGE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
