// Local sample-only browser proof. No production sessions, APIs, approvals or credentials.
import http from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {UI_MUTATIONS} from './runtime-ui.mutations.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const read=p=>readFileSync(join(root,p),'utf8');
const out=resolve(process.env.UI_PROOF_OUT || join(tmpdir(),'runtime-ui-proof'));
mkdirSync(out,{recursive:true});
const stamp=Date.now();
const tenants=Array.from({length:7},(_,i)=>({id:'sample-'+i,name:'Example workspace '+i,status:'active'}));
const approvals=Array.from({length:7},(_,i)=>({id:'request-'+i,tenant:'sample-0',action:'deploy',intent:{name:'Example task '+i},created_at:stamp,status:'pending',requested_by:'Example agent '+i,autonomy:'ask'}));
const events=Array.from({length:8},(_,i)=>({id:i,tenant:'sample-0',type:'agent.updated',actor:'Sample agent '+i,ts:stamp-i*1000,data:{sample:true}}));
const memories=Array.from({length:7},(_,i)=>({id:'memory-'+i,partition:'estate',key:'job-'+i,tenant:'sample-0',version:stamp,content:JSON.stringify({kind:'estate.job',id:'job-'+i,agent:'Sample '+i,title:'Example task '+i,location:'Runtime',status:i===6?'blocked':'open',nextStep:i===6?'Add the source file':'Review the result',updatedAt:stamp})}));
const mutations=[]; let authLost=false;
const boardFixture=process.env.UI_BOARD_FIXTURE_MODULE ? await (await import(pathToFileURL(resolve(process.env.UI_BOARD_FIXTURE_MODULE)).href)).startRuntimeFocusedFixture() : null;
let html=read('src/ui/runtime.html').replace('/*LOOK*/',()=>read('src/ui/look.css')).replace('/*KIT*/',()=>read('src/ui/kit.js'))
  .replace('/*AGENTS*/',()=>read('src/ui/estate-map.js')+'\n'+read('src/ui/agents.js')).replace('/*AGENT_LOOK*/',()=>read('src/ui/agents.css'))
  .replace('</head>',()=>'<style>'+read('src/ui/seat.css')+'</style></head>')
  .replaceAll('https://devdesk.meshtool.ai/board?surface=runtime#p-journey',boardFixture?.url || '/sample-desk')
  .replace(/<link[^>]+href="https:\/\/fonts[^>]+>/g,'')
  .replace('<body>','<body><p style="padding:12px;background:#231c0a;color:white">SAMPLE DATA · UI verification only</p>');
if(process.env.UI_MUTATION){
 const mutation=UI_MUTATIONS[process.env.UI_MUTATION];assert.ok(mutation,'known mutation');
 for(const [before,after] of mutation.edits){assert.equal(html.split(before).length,2,'unique mutation target');html=html.replace(before,()=>after);}
}
const server=http.createServer(async(req,res)=>{
  const path=new URL(req.url,'http://local').pathname;
  res.setHeader('cache-control','no-store');
  if(req.method!=='GET'){mutations.push({method:req.method,path});res.writeHead(400);res.end('{}');return;}
  if(path==='/sample-desk'){res.setHeader('content-type','text/html');res.end('<style>body{background:#10121c;color:#f6f7fc;font:18px system-ui;padding:20px}</style><h2>Sample connected map</h2><p>The connected board is verified separately.</p>');return;}
  if(!path.startsWith('/api/')&&!['/health','/status.json'].includes(path)){res.setHeader('content-type','text/html; charset=utf-8');res.end(html);return;}
  res.setHeader('content-type','application/json');
  if(authLost&&path.startsWith('/api/')){res.writeHead(401);res.end('{"error":"signed out"}');return;}
  const data=path==='/health'?{ok:true,db:true,version:'sample',armed:{}}:path==='/status.json'?{ok:true,bodies:[]}:
    path==='/api/admin/overview'?{}:path==='/api/tenants'?{tenants}:path==='/api/admin/grants'?{grants:[],total:0,offset:0}:
    path==='/api/admin/approvals'?{approvals}:path==='/api/admin/events'?{events}:path==='/api/admin/memory'?{memories}:{};
  res.end(JSON.stringify(data));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const profile=mkdtempSync(join(tmpdir(),'runtime-ui-chrome-'));
const chrome=spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--remote-debugging-port=0','--user-data-dir='+profile,'--no-first-run','--no-default-browser-check','about:blank'],{stdio:'ignore',windowsHide:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let ws;
try{
 let port;for(let i=0;i<70;i++){try{port=+readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0];break}catch{await sleep(100)}}assert.ok(port,'browser starts');
 const tab=await(await fetch('http://127.0.0.1:'+port+'/json/new?about:blank',{method:'PUT'})).json();
 ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);let seq=0;const pending=new Map(),errors=[];
 ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};
 const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,m=>m.error?reject(m.error):resolve(m.result));ws.send(JSON.stringify({id,method,params}));});
 const evaluate=async expression=>{const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description);return result.result.value;};
 const wait=async expression=>{for(let i=0;i<70;i++){if(await evaluate(expression))return;await sleep(100)}throw new Error('Timed out: '+expression+'\n'+errors.join('\n'));};
 await call('Runtime.enable');await call('Page.enable');
 const results=[];
 for(const width of process.env.UI_MUTATION ? [320] : [1360,390,320]){
  await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<600});
  await call('Page.navigate',{url:origin});await wait('document.querySelectorAll("[data-ap]").length===7');
  if(boardFixture){
   let ready=false;
   for(let i=0;i<60&&!ready;i++){
    const tree=(await call('Page.getFrameTree')).frameTree;
    const frame=tree.childFrames?.find(f=>f.frame.url.startsWith(boardFixture.origin));
    if(frame){const context=await call('Page.createIsolatedWorld',{frameId:frame.frame.id});const result=await call('Runtime.evaluate',{contextId:context.executionContextId,expression:'document.documentElement.classList.contains("runtime-map") && document.querySelectorAll("[data-estate-key]").length>0',returnByValue:true});ready=!!result.result.value;}
    if(!ready)await sleep(100);
   }
   assert.ok(ready,'actual focused board rendered inside Runtime');
  }
  const visible=selector=>`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e=>e.checkVisibility()).length`;
  assert.equal(await evaluate(visible('[data-ap]')),4);
  assert.equal(await evaluate(visible('#worlds [data-w]')),4);
  assert.equal(await evaluate(visible('#secnav a')),4);
  assert.equal(await evaluate(visible('#marks .mk')),4);
  await evaluate('document.querySelector(\'[data-disclosure="runtime-approvals"]>summary\').click()');
  await wait(visible('[data-ap]')+'===7');
  await evaluate('document.querySelector(\'[data-ap="request-5"]\').click();document.querySelector(\'[data-ap="request-5"]\').focus()');
  assert.equal(await evaluate('S.sel'),'request-5');
  assert.equal(await evaluate('document.querySelector(\'[data-disclosure="runtime-approvals"]\').open'),true);
  await evaluate('overview()');assert.equal(await evaluate('document.activeElement.dataset.ap'),'request-5');
  assert.equal(await evaluate('document.querySelector("#pane pre").textContent.includes("Example task 5")'),true);
  await evaluate('window.confirm=()=>false;document.querySelector("#apOk").click()');assert.deepEqual(mutations,[]);
  await evaluate('document.querySelector(\'[data-disclosure="activity"]>summary\').click()');await sleep(30);
  await evaluate('chrome()');assert.equal(await evaluate('document.querySelector(\'[data-disclosure="activity"]\').open'),true);
  const size=await evaluate('({width:innerWidth,scroll:document.documentElement.scrollWidth})');assert.ok(size.scroll<=size.width,JSON.stringify(size));
  await evaluate('document.activeElement.blur();compactOpen.clear();S.sel="request-0";overview();chrome();scrollTo(0,0)');
  const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});writeFileSync(join(out,'runtime-ui-'+width+'.png'),Buffer.from(shot.data,'base64'));results.push(size);
 }
 // Reproduce the independent review findings with real DOM, pollers and route handlers.
 await evaluate('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.copied=text}}})');
 memories.push({id:'other-memory',partition:'estate',key:'job-0',tenant:'sample-1',version:stamp,content:JSON.stringify({kind:'estate.job',id:'job-0',agent:'Sample 0',title:'Other workspace task',nextStep:'Use the other workspace source',status:'open'})});
 await evaluate('location.hash="#/resume?tenant=sample-1"');await wait('R.tenant==="sample-1"&&!!document.querySelector("[data-copy]")');
 await evaluate('document.querySelector("[data-copy]").click()');await wait('!!window.copied');
 assert.match(await evaluate('window.copied'),/Other workspace task/,'copy is bound to the displayed workspace');
 await evaluate('document.querySelector(\'[data-w="sample-0"]\').click()');await wait('S.world==="sample-0"&&!!document.querySelector(".rcard")');
 assert.equal(await evaluate('new URLSearchParams(parseRoute().qs).has("tenant")'),false,'workspace switch removes conflicting task route');
 await evaluate('location.hash="#/"');await wait('!!document.querySelector("[data-ap]")');
 await evaluate('document.querySelector(\'[data-disclosure="saved-reports"]>summary\').click();document.querySelector(\'[data-disclosure="agent-details"]>summary\').click()');await sleep(30);
 await evaluate('window.oldCopy=document.querySelector("[data-agent-brief]");oldCopy.focus();window.copied="unchanged";const key=JSON.parse(oldCopy.dataset.agentBrief);R.jobs=R.jobs.map(j=>j.agent.toLowerCase()===key[0]&&j.tenant===key[1]?{...j,lane:"done",next:""}:j);renderAgentBoard();oldCopy.click()');
 assert.equal(await evaluate('window.copied'),'unchanged','detached old task action cannot copy obsolete instructions');
 assert.equal(await evaluate('[...document.querySelectorAll("[data-agent-brief]")].some(b=>b.dataset.agentBrief===oldCopy.dataset.agentBrief)'),false,'completed task removes its stale action even while focused');
 await evaluate('S.sel="request-0";overview();document.querySelector("#apOk").focus()');
 approvals[0].status='denied';await evaluate('tick()');
 assert.equal(await evaluate('!!document.querySelector(\'[data-ap="request-0"]\')'),false,'same-length approval status change updates pending view');
 assert.notEqual(await evaluate('document.activeElement.id'),'apOk','focus must not transfer to a different request approval');
 await evaluate('document.querySelector("#apOk").focus()');
 approvals.push({...approvals[1],id:'added-request'});await evaluate('tick()');
 assert.equal(await evaluate('document.activeElement.id'),'apOk','same request keeps approval focus after child rendering');
 approvals.pop();approvals[0].status='pending';
 await evaluate('S.world="sample-6";chrome();document.querySelector(\'[data-disclosure="workspaces"]>summary\').click()');await sleep(30);await evaluate('tick()');
 assert.equal(await evaluate('document.querySelector(\'[data-disclosure="workspaces"]\').open'),false,'polling respects deliberate collapse');
 await evaluate('S.world="";chrome()');
 for(let i=0;i<6;i++)memories.push({id:'repeat-memory-'+i,partition:'estate',key:'repeat-'+i,tenant:'sample-0',version:stamp,content:JSON.stringify({kind:'estate.job',id:'repeat-'+i,agent:'Repeat',title:'Repeat task '+i,status:'open',nextStep:'Inspect result'})});
 await evaluate('location.hash="#/resume"');await wait('!!document.querySelector(\'[data-disclosure="history-open"]\')');
 await evaluate('document.querySelector(\'[data-disclosure="history-open"]>summary\').click()');await sleep(30);
 await evaluate('document.querySelector(\'[data-a="repeat"]\').click()');
 assert.equal(await evaluate('[...document.querySelectorAll(".rcard")].filter(e=>e.checkVisibility()).length'),4,'new agent filter starts with four tasks');
 await evaluate('document.querySelector(\'[data-disclosure="history-agents"]>summary\').click();const chip=document.querySelector(\'[data-a="sample 6"]\');chip.focus();chip.click()');
 assert.equal(await evaluate('document.querySelector(\'[data-a="sample 6"]\').checkVisibility()'),true,'selected extra agent stays visible');
 assert.equal(await evaluate('document.activeElement.dataset.a'),'sample 6','selected extra agent keeps focus');
 await evaluate('location.hash="#/memory"');await wait('document.querySelectorAll("#entries .ent").length>4');
 assert.equal(await evaluate('[...document.querySelectorAll("#entries .ent")].filter(e=>e.checkVisibility()).length'),4,'memory uses the same visible limit');
 await evaluate('window.originalFetch=fetch;window.lateResolve=null;window.fetch=()=>new Promise(r=>window.lateResolve=r);window.lateResult=api("/api/admin/memory").then(()=>"accepted",e=>e.status);clearPrivateView();lateResolve(new Response("{}",{status:200}));window.fetch=originalFetch');
 assert.equal(await evaluate('lateResult'),401,'late private response cannot repopulate a signed-out view');
 authLost=true;await evaluate('S.signed=true;S.approvals=[{id:"private-sample"}];tick()');await wait('!S.signed');assert.equal(await evaluate('document.querySelector("#runtimeEstate iframe").hasAttribute("src")'),false);
 assert.equal(await evaluate('document.querySelectorAll("[data-ap],#apOk,[data-agent-brief]").length'),0,'auth loss removes private actions');
 assert.equal(await evaluate('S.approvals.length+S.events.length+S.grants.length+(R.jobs?.length||0)'),0,'auth loss clears private cache');
 assert.deepEqual(errors,[]);assert.deepEqual(mutations,[]);
 console.log(JSON.stringify({passed:true,sampleOnly:true,widths:results,checks:['four-item-disclosure','seventh-request-accessible','exact-request-identity','confirmation-cancel-no-mutation','polling-expansion-and-focus','workspace-bound-copy','fresh-task-copy','same-length-approval-reconciliation','workspace-route','deliberate-collapse','agent-filter-reset','memory-limit','late-response-refusal','signout-clears-private-state','no-overflow','no-script-errors'],screenshots:out}));
}finally{ws?.close();if(process.platform==='win32'&&chrome.pid)spawnSync('taskkill',['/pid',String(chrome.pid),'/t','/f'],{stdio:'ignore',windowsHide:true});else chrome.kill();server.close();await boardFixture?.close();}
