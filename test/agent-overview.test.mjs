import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const source = readFileSync(new URL("../src/ui/agents.js", import.meta.url), "utf8");
const rows = vm.runInNewContext(source + ";agentRows");
const time = Date.parse("2026-11-30T08:00:00Z");
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function disclosure(code = source) {
  const context = vm.createContext({ esc: escapeHtml, S: {signed:true,view:'',world:'a',q:''} });
  vm.runInContext(code, context);
  return {context, render:vm.runInContext('compactList',context)};
}
test("four choices are visible and every remaining identity is reachable by disclosure", () => {
  const {render} = disclosure();
  const html = render(['a','b','c','d','<fifth>','sixth'], (x,i) => `<button data-index="${i}">${escapeHtml(x)}</button>`, 'test', 'requests');
  const [visible, more] = html.split('<details');
  assert.equal((visible.match(/<button/g)||[]).length,4);
  assert.equal((more.match(/<button/g)||[]).length,2);
  assert.match(more,/See 2 more requests/);assert.match(more,/data-index="4">&lt;fifth&gt;/);
  assert.doesNotMatch(html,/<fifth>/);
  assert.equal(render([],String,'empty'),'');
  assert.doesNotMatch(render([1,2,3,4],String,'four'),/<details/);
});
test("the visible-limit control rejects a five-item regression", () => {
  const {render}=disclosure(source.replace('items.slice(0, 4).map(render)','items.slice(0, 5).map(render)'));
  const visible=render([1,2,3,4,5],x=>`<button>${x}</button>`,'mutation').split('<details')[0];
  assert.notEqual((visible.match(/<button/g)||[]).length,4,'negative control must expose the fifth item');
});
test("disclosure keeps a chosen expansion but resets when workspace changes", () => {
  const {context,render}=disclosure();
  render([1,2,3,4,5],String,'test');
  vm.runInContext('compactOpen.set("test",true)',context);
  assert.match(render([1,2,3,4,5],String,'test'),/data-disclosure="test" open/);
  context.S.world='b';
  assert.doesNotMatch(render([1,2,3,4,5],String,'test'),/data-disclosure="test" open/);
});
const grant = (tenant = "a", sub = "agent:claude") => ({ tenant, sub, status: "active", exp: time / 1000 + 3600 });
const job = (tenant = "a", extra = {}) => ({ tenant, agent: "claude", id: "same-id", title: "Review", lane: "open", at: time - 1000, next: "Inspect the receipt", ...extra });

test("permission never becomes a running-task claim", () => {
  const r = rows({ grants: [grant()], time })[0];
  assert.equal(r.status, "No task reported"); assert.equal(r.job, null); assert.equal(r.grants, 1);
});
test("completed historical tasks do not demand a fresh update", () => {
  const r = rows({jobs:[job("a",{lane:"done",at:time-10*86400000})],time})[0];
  assert.equal(r.stale,false); assert.equal(r.status,"Reported complete");
});
test("numeric database timestamp strings retain their age", () => {
  const r = rows({jobs:[job("a",{at:String(time-1000)})],time})[0];
  assert.equal(r.stale,false); assert.equal(r.updated,time-1000);
});
test("same agent and job id in different workspaces stay separate", () => {
  const data = { jobs: [job("a"), job("b", { title: "Other workspace" })], grants: [grant("a")], time };
  assert.equal(rows(data).length, 2);
  const result = rows({ ...data, world: "b" });
  assert.equal(result.length, 1); assert.equal(result[0].job.title, "Other workspace"); assert.equal(result[0].grants, 0);
});
test("recent activity does not make an old task report current", () => {
  const r = rows({ jobs: [job("a", { at: time - 10 * 86400000 })], events: [{actor:"agent:claude",tenant:"a",ts:time}], time })[0];
  assert.equal(r.stale, true); assert.equal(r.status, "Needs fresh update");
});
test("undated tasks are unconfirmed and no next step is invented", () => {
  const r = rows({ jobs: [job("a", { at: "not-a-date", next: "" })], time })[0];
  assert.equal(r.stale, true); assert.equal(r.job.next, "");
});
test("open work stays above a more recent completed task", () => {
  const r = rows({ jobs: [job(), job("a", { lane:"done",at:time })], time })[0];
  assert.equal(r.job.lane, "open"); assert.equal(r.jobs.length, 2);
});
test("expired/revoked grants, root credentials and owner tasks do not inflate agent roster", () => {
  assert.equal(rows({grants:[grant("a","tenant:root"),{...grant(),exp:time/1000},{...grant(),status:"revoked"}],jobs:[job("a",{agent:"you"})],time}).length,0);
});
test("exact identity matching never conflates claude with claude-operator", () => {
  assert.equal(rows({ jobs:[job()], grants:[grant("a","agent:claude-operator")],time }).length,2);
});
test("search includes task and next step and does not mutate source task order", () => {
  const jobs=[job("a",{lane:"done",at:time}),job()];
  assert.equal(rows({jobs,query:"receipt",time}).length,1);
  assert.equal(rows({jobs,query:"no-match",time}).length,0);
  assert.equal(jobs[0].lane,"done");
});

const mapSource = readFileSync(new URL("../src/ui/estate-map.js", import.meta.url), "utf8");
const location = vm.runInNewContext(mapSource + ";estateLocation");
test("map never infers location from task prose", () => {
  assert.equal(location({ title: "Deploy Runtime from DevDesk" }), "Location not reported");
  assert.equal(location({ location: "park" }), "Park");
  assert.equal(location({ location: "https://evil.example" }), "Location not reported");
});
test("blocked work is visible without calling it an owner approval", () => {
  assert.equal(rows({ jobs: [job("a", { reportedStatus: "blocked" })], time })[0].status, "Stuck");
});

const runtimeHTML = readFileSync(new URL("../src/ui/runtime.html", import.meta.url), "utf8");

test("an old poll batch cannot replace a newly signed-in session's records", async () => {
  const code=runtimeHTML.match(/async function tick\(\) \{[\s\S]*?\n\}/)[0];
  async function check(source) {
    let finishEvents, started;
    const startedPromise=new Promise(r=>started=r);
    const S={signed:true,view:'',approvals:[{id:'old'}],events:[]};
    const context=vm.createContext({S,privateEpoch:0,document:{hidden:false},pub:async()=>({ok:true}),
      api:path=>path.endsWith('approvals')?Promise.resolve({approvals:[{id:'obsolete'}]}):new Promise(r=>{finishEvents=r;started();}),
      chrome(){},overview(){},renderAgentBoard(){},clearPrivateView(){throw Error('must not clear newer session');},
      R:{attempt:Date.now()},now:()=>Date.now(),byTime:x=>x});
    const poll=vm.runInContext(source+';tick',context)();await startedPromise;
    context.privateEpoch++;S.approvals=[{id:'new-session'}];S.events=[{id:'new-event'}];
    finishEvents({events:[{id:'obsolete-event'}]});await poll;
    assert.equal(S.approvals[0].id,'new-session');assert.equal(S.events[0].id,'new-event');
  }
  await check(code);
  await assert.rejects(check(code.replace('    if (epoch !== privateEpoch) return;\n    const before','    const before')),/obsolete/);
});
test("estate iframe survives overview updates and clears only on sign-out", () => {
  const host = runtimeHTML.indexOf('id="runtimeEstate"');
  assert.ok(host > 0 && host < runtimeHTML.indexOf('id="view"'));
  const overview = runtimeHTML.slice(runtimeHTML.indexOf('function overview()'),runtimeHTML.indexOf('function used('));
  assert.ok(!overview.includes('<iframe'));
  const attrs = new Map();let loads = 0;
  const frame = {dataset:{src:'https://devdesk.meshtool.ai/board?surface=runtime#p-journey'},hasAttribute:k=>attrs.has(k),removeAttribute:k=>attrs.delete(k),set src(v){loads++;attrs.set('src',v)}};
  const panel = {hidden:true,querySelector:()=>frame};
  const S = {signed:true,view:''};
  const fn=vm.runInNewContext(runtimeHTML.match(/function syncEstateFrame\(\) \{[\s\S]*?\n\}/)[0]+';syncEstateFrame',{$:()=>panel,S});
  fn();fn();S.view='receipts';fn();S.view='';fn();assert.equal(loads,1);assert.equal(panel.hidden,false);
  S.signed=false;fn();assert.equal(attrs.has('src'),false);assert.equal(panel.hidden,true);
});

test("polling 401 clears embedded desk without waiting for route", async () => {
  const attrs=new Map([['src','https://devdesk.meshtool.ai/board']]);
  const frame={dataset:{src:'unused'},hasAttribute:k=>attrs.has(k),removeAttribute:k=>attrs.delete(k)};
  const panel={hidden:false,querySelector:()=>frame},S={signed:true,view:'',K:null};
  const ctx=vm.createContext({S,privateEpoch:0,clearPrivateView(){},$:()=>panel,ss:{set(){}},fetch:async()=>({status:401,ok:false,json:async()=>({error:'signed out'})})});
  vm.runInContext(runtimeHTML.match(/function syncEstateFrame\(\) \{[\s\S]*?\n\}/)[0],ctx);
  const api=vm.runInContext(runtimeHTML.match(/async function api\(path, opts = \{\}\) \{[\s\S]*?\n\}/)[0]+';api',ctx);
  await assert.rejects(api('/api/admin/approvals'));
  assert.equal(S.signed,false);assert.equal(panel.hidden,true);assert.equal(attrs.has('src'),false);
});
