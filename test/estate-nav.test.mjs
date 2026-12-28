// The estate strip on every runtime page (DevDesk #289): one way home, Back, and the page index.
// Plain node, no runtime boot: it reads the module and the page files directly.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { estateNav, withEstateNav, estateBackClient, RUNTIME_PAGES } from "../src/ui/estate-nav.js";

const PAGE_FILES = { "/cockpit": "runtime.html", "/loop": "loop.html", "/card": "card.html", "/invite": "invite.html", "/verify": "verify.html" };
const read = (f) => readFileSync(new URL(`../src/ui/${f}`, import.meta.url), "utf8");

test("every runtime page gets exactly one strip with home, Back and Pages", () => {
  for (const [path, file] of Object.entries(PAGE_FILES)) {
    const out = withEstateNav(read(file), path);
    assert.equal(out.split('<nav class="mtn"').length - 1, 1, `${file}: one strip`);
    assert.match(out, /<a class="mtn-back" href="https:\/\/meshtool\.ai\/"/, `${file}: Back falls back to home`);
    assert.match(out, /<a class="mtn-home" href="https:\/\/meshtool\.ai\/"/, `${file}: home link`);
    assert.match(out, /<details class="mtn-index"/, `${file}: page index`);
    assert.ok(out.indexOf('id="mtn-style"') < out.indexOf("<body>"), `${file}: styles in the head`);
    assert.ok(out.indexOf('<nav class="mtn"') > out.indexOf("<body>"), `${file}: strip in the body`);
    assert.ok(out.includes(`href="${path}" aria-current="page"`), `${file}: marks itself current`);
    assert.equal(out.split('aria-current="page">').length - 1 >= 1, true);
  }
});

test("the index lists every runtime page and only estate links", () => {
  const nav = estateNav("/");
  for (const path of ["/", ...Object.keys(PAGE_FILES)]) assert.ok(nav.includes(`href="${path}"`), path);
  for (const [, links] of RUNTIME_PAGES) for (const [, href] of links)
    assert.ok(href.startsWith("/") || /^https:\/\/([a-z0-9-]+\.)?meshtool\.ai\//.test(href), href);
});

test("injection is idempotent and refuses odd shapes", () => {
  const once = withEstateNav(read("loop.html"), "/loop");
  assert.equal(withEstateNav(once, "/loop"), once);
  const odd = "<html><body>a</body><body>b</body></html>";
  assert.equal(withEstateNav(odd, "/"), odd);
  assert.equal(withEstateNav("<p>no body</p>", "/"), "<p>no body</p>");
});

// A fake browser tab: one sessionStorage shared across page loads, like a real tab.
const RT = "https://runtime.meshtool.ai";
const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
function load({ path = "/cockpit", referrer = "", len = 3, state = null, storage = mem() } = {}) {
  let backListener, docListener, prevented = false, wentBack = false;
  const hist = { length: len, state, back: () => { wentBack = true; }, replaceState: (s) => { hist.state = s; } };
  const doc = {
    referrer,
    querySelector: () => ({ addEventListener: (_, f) => { backListener = f; } }),
    addEventListener: (_, f) => { docListener = f; },
  };
  const location = { href: RT + path, pathname: path, origin: RT };
  new Function("document", "history", "URL", "sessionStorage", "location", `(${estateBackClient.toString()})();`)(doc, hist, URL, storage, location);
  return {
    get state() { return hist.state; },
    back: () => { backListener({ preventDefault: () => { prevented = true; } }); return prevented && wentBack; },
    follow: (href) => docListener({ target: { closest: () => ({ getAttribute: () => href }) } }),
  };
}

test("the Back script parses and only goes back from a meshtool.ai page", () => {
  const out = withEstateNav(read("verify.html"), "/verify");
  const src = out.match(/<script>(\(function estateBackClient[\s\S]*?)<\/script>/);
  assert.ok(src, "back script present");
  new Script(src[1]); // throws on a syntax error
  assert.equal(load({ referrer: "https://market.meshtool.ai/desk" }).back(), true);
  assert.equal(load({ referrer: "https://meshtool.ai/" }).back(), true);
  assert.equal(load({ referrer: "https://evil.example/" }).back(), false);
  assert.equal(load({ referrer: "https://meshtool.ai.evil.example/" }).back(), false);
  assert.equal(load({ referrer: "" }).back(), false);
  assert.equal(load({ referrer: "https://market.meshtool.ai/", len: 1 }).back(), false);
});

test("Back works between runtime pages with no referrer, and never leaves from the tab's first one", () => {
  const tab = mem();
  const first = load({ path: "/cockpit", storage: tab });   // tab opens /cockpit from outside the estate
  assert.equal(first.state.mtn, "entry");
  first.follow("/loop");                                    // a click on a runtime link leaves the marker
  const second = load({ path: "/loop", storage: tab });     // /loop: no referrer (no-referrer policy)
  assert.equal(second.state.mtn, "inner");
  assert.equal(second.back(), true, "Back goes back to /cockpit");
  assert.equal(tab.getItem("mtn-next"), null, "marker is spent on read");
  const again = load({ path: "/cockpit", storage: tab, state: first.state }); // back on /cockpit
  assert.equal(again.back(), false, "Back from the tab's first runtime page stays a link home");
  const kept = load({ storage: mem(), state: { foo: 1 } });
  assert.equal(kept.state.foo, 1, "page's own history.state is kept");
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
  assert.equal(load({ storage: broken }).back(), false, "storage refused: plain link home");
});

test("runtime -> outside site -> runtime: Back never returns to the outside site", () => {
  const tab = mem();
  const a = load({ path: "/cockpit", storage: tab });
  a.follow("https://github.com/RightOnPar-LLC");             // outside link: no marker
  assert.equal(tab.getItem("mtn-next"), null);
  const b = load({ path: "/loop", referrer: "https://github.com/", storage: tab });
  assert.equal(b.state.mtn, "entry");
  assert.equal(b.back(), false, "outside referrer means entry");
  // even a fresh marker for this path loses to an outside referrer
  tab.setItem("mtn-next", JSON.stringify({ path: "/card", ts: Date.now() }));
  const c = load({ path: "/card", referrer: "https://github.com/", storage: tab });
  assert.equal(c.back(), false);
  // an outside site that links straight to a runtime page, after an old visit, is still an entry
  const d = load({ path: "/verify", storage: tab });
  assert.equal(d.back(), false, "no marker (typed URL, bookmark, outside link with no referrer): entry");
});

test("a marker only counts for its own path and only while fresh", () => {
  const tab = mem();
  tab.setItem("mtn-next", JSON.stringify({ path: "/loop", ts: Date.now() }));
  assert.equal(load({ path: "/card", storage: tab }).back(), false, "other path");
  tab.setItem("mtn-next", JSON.stringify({ path: "/loop", ts: Date.now() - 11000 }));
  assert.equal(load({ path: "/loop", storage: tab }).back(), false, "stale");
  tab.setItem("mtn-next", JSON.stringify({ path: "/loop", ts: Date.now() + 60000 }));
  assert.equal(load({ path: "/loop", storage: tab }).back(), false, "from the future");
  tab.setItem("mtn-next", "not json");
  assert.equal(load({ path: "/loop", storage: tab }).back(), false, "garbage");
  tab.setItem("mtn-next", JSON.stringify({ path: "/loop", ts: Date.now() }));
  assert.equal(load({ path: "/loop", storage: tab }).back(), true, "fresh, same path");
});

// Codex P2 on #146: the loop's world picker rewrote the URL with history.replaceState(null, …), which wiped
// the entry's Back verdict, so after a world change and a reload Back went home instead of to /cockpit.
// A page that rewrites its own URL must carry history.state forward.
test("no wrapped page wipes history.state when it rewrites its own URL", () => {
  for (const file of Object.values(PAGE_FILES)) {
    const calls = read(file).match(/history\.(replaceState|pushState)\(\s*[^,]*,/g) || [];
    for (const c of calls) assert.match(c, /\(\s*history\.state\s*,$/, `${file}: ${c} must pass history.state`);
  }
  assert.ok((read("loop.html").match(/history\.replaceState\(/g) || []).length >= 1, "loop's world picker still rewrites the URL");
});

test("/cockpit -> /loop, change the world, reload: Back still goes to /cockpit", () => {
  const tab = mem();
  load({ path: "/cockpit", storage: tab }).follow("/loop");
  const loop = load({ path: "/loop", storage: tab });
  assert.equal(loop.state.mtn, "inner");
  const kept = loop.state;                                   // the world picker: replaceState(history.state, …)
  const reloaded = load({ path: "/loop", storage: tab, state: kept });
  assert.equal(reloaded.back(), true, "verdict survives the world change and the reload");
  const wiped = load({ path: "/loop", storage: tab, state: null }); // what replaceState(null, …) used to do
  assert.equal(wiped.back(), false, "a wiped entry is an entry again: why the pages must pass history.state");
});
