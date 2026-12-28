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

test("the Back script parses and only goes back from a meshtool.ai page", () => {
  const out = withEstateNav(read("verify.html"), "/verify");
  const src = out.match(/<script>(\(function estateBackClient[\s\S]*?)<\/script>/);
  assert.ok(src, "back script present");
  new Script(src[1]); // throws on a syntax error
  const run = (referrer, len, env = {}) => {
    let listener, prevented = false, wentBack = false;
    const doc = { referrer, querySelector: () => ({ addEventListener: (_, f) => { listener = f; } }) };
    const hist = { length: len, state: env.state ?? null, back: () => { wentBack = true; }, replaceState: (s) => { hist.state = s; } };
    const store = env.storage ?? { getItem: () => null, setItem: () => {} };
    new Function("document", "history", "URL", "sessionStorage", `(${estateBackClient.toString()})();`)(doc, hist, URL, store);
    listener({ preventDefault: () => { prevented = true; } });
    return prevented && wentBack;
  };
  assert.equal(run("https://market.meshtool.ai/", 3), true);
  assert.equal(run("https://meshtool.ai/", 2), true);
  assert.equal(run("https://evil.example/meshtool.ai", 3), false);
  assert.equal(run("https://notmeshtool.ai/", 3), false);
  assert.equal(run("", 3), false);
  assert.equal(run("https://market.meshtool.ai/", 1), false);
});

test("Back works between runtime pages with no referrer, and never leaves from the tab's first one", () => {
  const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
  const page = (storage, state = null) => {
    let listener, wentBack = false;
    const hist = { length: 3, state, back: () => { wentBack = true; }, replaceState: (s) => { hist.state = s; } };
    const doc = { referrer: "", querySelector: () => ({ addEventListener: (_, f) => { listener = f; } }) };
    new Function("document", "history", "URL", "sessionStorage", `(${estateBackClient.toString()})();`)(doc, hist, URL, storage);
    return { click: () => { listener({ preventDefault: () => {} }); return wentBack; }, state: hist.state };
  };
  const tab = mem();
  const first = page(tab);                 // tab opens /cockpit from outside the estate
  assert.equal(first.state.mtn, "entry");
  const second = page(tab);                // then /loop: no referrer (no-referrer policy)
  assert.equal(second.state.mtn, "inner");
  assert.equal(second.click(), true, "Back goes back to /cockpit");
  const again = page(tab, first.state);    // back on /cockpit: its entry keeps "entry"
  assert.equal(again.click(), false, "Back from the tab's first runtime page stays a link home");
  const other = { foo: 1 };
  const kept = page(mem(), other);
  assert.equal(kept.state.foo, 1, "page's own history.state is kept");
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.equal(page(broken).click(), false, "storage refused: plain link home");
});
