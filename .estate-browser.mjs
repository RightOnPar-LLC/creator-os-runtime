import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {strict as assert} from 'node:assert';
const origin='http://127.0.0.1:19242';
const out='C:/Users/vipth/.codex/visualizations/2026/10/31/01a18f49-192e-7071-aa78-1c333a269f46/';
const read=p=>readFileSync(p,'utf8');
const setup=`const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const cap=s=>s;const tname=s=>s;const now=()=>Date.now();const ago=()=> 'just now';const S={signed:true,view:'',grants:[],events:[],world:'',q:'',approvals:[{id:'sample',tenant:'Example workspace',status:'pending'}]};const R={error:false,jobs:[{tenant:'Example workspace',agent:'Codex',title:'Review book layout',location:'Runtime',lane:'open',at:Date.now(),next:'Inspect page margins'},{tenant:'Example workspace',agent:'Editor',title:'Prepare print proof',location:'Drydock',lane:'open',reportedStatus:'blocked',at:Date.now(),why:'Waiting for source manuscript',next:'Add manuscript'},{tenant:'Example workspace',agent:'Reviewer',title:'Check cover',lane:'done',at:Date.now()}]};`;
const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+read('src/ui/seat.css')+read('src/ui/agents.css')+'body{background-color:var(--bg);padding:20px;color:var(--text);font-family:system-ui}.btn{padding:12px}.note{color:var(--muted)}</style><h1>SAMPLE DATA · Runtime estate map</h1><section id="agentBoard"></section><section class="inbox"><button>Sample approval</button></section><script>'+setup+read('src/ui/estate-map.js')+read('src/ui/agents.js')+';renderAgentBoard();</script>';
const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html; charset=utf-8');res.end(html)}).listen(19242,'127.0.0.1');
const chrome=spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--remote-debugging-port=19243','--user-data-dir='+out+'chrome-estate-map','--no-first-run','--no-default-browser-check','about:blank'],{stdio:'ignore',windowsHide:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let ws;
try{
 let tab;for(let i=0;i<35;i++){try{tab=await(await fetch('http://127.0.0.1:19243/json/new?about:blank',{method:'PUT'})).json();break}catch{await sleep(200)}}assert.ok(tab);
 ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);let seq=0;const pending=new Map(),errors=[];
 ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}};
 const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,m=>m.error?reject(m.error):resolve(m.result));ws.send(JSON.stringify({id,method,params}));});
 const evaluate=async expression=>(await call('Runtime.evaluate',{expression,returnByValue:true})).result.value;
 await call('Runtime.enable');await call('Page.enable');
 const results=[];
 for(const width of [1360,390]){
  await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width===390});await call('Page.navigate',{url:origin+'/?width='+width});
  for(let i=0;i<50;i++){if(await evaluate("document.querySelectorAll('.estate-node').length===3"))break;await sleep(100)}
  const state=await evaluate("({nodes:document.querySelectorAll('.estate-node').length,stuck:document.body.textContent.includes('Stuck'),width:innerWidth,scroll:document.documentElement.scrollWidth,pink:getComputedStyle(document.querySelector('#estateTaps')).backgroundColor})");
  assert.equal(state.nodes,3);assert.ok(state.stuck);assert.ok(state.scroll<=state.width);assert.equal(state.pink,'rgb(255, 135, 197)');
  await evaluate("document.querySelector('#estateTaps').click()");assert.equal(await evaluate("document.activeElement.textContent"),'Sample approval');
  await evaluate('scrollTo(0,0)'); const shot=await call('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});writeFileSync(out+'runtime-estate-map-'+width+'.png',Buffer.from(shot.data,'base64'));results.push(state);
 }
 assert.deepEqual(errors,[]);console.log(JSON.stringify({passed:true,results}));
}finally{ws?.close();chrome.kill();server.close()}
