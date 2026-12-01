import {test,expect,afterAll} from 'bun:test';
import {req,admin,newTenant,shutdown,dbQuery,sha256Hex} from './harness.js';
afterAll(shutdown);
const key='fixture-market-key';const cid='call_'+'a'.repeat(48);
const original=globalThis.fetch;let forwards=0,mode='ok',observedStart=false;
globalThis.fetch=async(url,init)=>{
 if(!String(url).startsWith('https://market.meshtool.ai/'))return original(url,init);
 if(String(url).endsWith('/api/account'))return Response.json({handle:'fixture-owner'}, {status:mode==='delegate'?403:200});
 if(init?.method==='POST'){
  forwards++;
  const rid=init.headers['idempotency-key'];
  const rows=(await dbQuery('SELECT t.auth_decision,m.state FROM tool_receipts t JOIN mesh_invocations m ON m.receipt_id=t.id WHERE t.id=$1',[rid])).rows;
  observedStart=rows.length===1&&rows[0].auth_decision==='authorized'&&rows[0].state==='started';
  expect(init.redirect).toBe('error');expect(init.headers['x-max-price']).toBe('1');
  if(mode==='lost')throw new Error('connection lost');
  if(mode==='finish-fail'){await dbQuery("CREATE FUNCTION fail_mesh_finish() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture storage failure'; END; $$ LANGUAGE plpgsql"); await dbQuery("CREATE TRIGGER no_mesh_finish BEFORE UPDATE ON mesh_invocations FOR EACH ROW EXECUTE FUNCTION fail_mesh_finish()");}
  return Response.json({ok:true,capability:'safety-scrub',charged:1,call_id:cid,result:{text:'redacted'},...(mode==='held'?{held:true}:{})});
 }
 return Response.json({call_id:cid,capability:'safety-scrub',status:'settled',currency:'MESH',charged:1,caller_debit:1,provider_credit:1,fee:0,ledger_verified:mode!=='bad-proof'});
};
const mint=async({calls=2,autonomy='act',caps=['mesh.call','ledger.read'],scope={}}={})=>{
 const t=await newTenant('mesh-test','studio');
 const r=await req('POST','/api/grants',{token:t.token,body:{sub:'agent:mesh-test',caps,ttlSec:600,budget:{calls,usd_cents:0,deploys:0},constraints:{autonomy},scope:{mesh:{key_sha256:sha256Hex(key),capabilities:['safety-scrub'],max_mesh_per_call:1,...scope}}}});
 expect(r.status).toBe(201);return {...t,child:r.json.token,childId:r.json.grant?.id??r.json.id};
};
const body=()=>({request_id:crypto.randomUUID(),capability:'safety-scrub',market_key:key,max_mesh:1,input:{text:'private test input'}});
const call=(token,b=body())=>req('POST','/api/mesh/call',{token,body:b});

test('real grant boundary commits permission/start before forwarding; two links reconcile; no secrets persisted',async()=>{
 const t=await mint();const r=await call(t.child);expect(r.status).toBe(200);expect(observedStart).toBe(true);expect(r.json.execution).toBe('settled');
 expect(r.json.links.runtime).toContain(r.json.receipt_id);expect(r.json.links.market).toEndWith(cid);
 const read=await req('GET','/api/mesh/receipts/'+r.json.receipt_id,{token:t.child});expect(read.status).toBe(200);
 const stored=await dbQuery('SELECT * FROM mesh_invocations WHERE receipt_id=$1',[r.json.receipt_id]);
 expect(JSON.stringify(stored.rows)).not.toContain(key);expect(JSON.stringify(stored.rows)).not.toContain('private test input');
 const inv=await admin('GET','/api/admin/tool-receipts?id='+r.json.receipt_id);expect(inv.json.receipts[0].outcome).toBe('succeeded');
 const outsider=await mint();expect((await req('GET','/api/mesh/receipts/'+r.json.receipt_id,{token:outsider.child})).status).toBe(404);
 expect((await req('GET','/api/admin/mesh/receipts/'+r.json.receipt_id)).status).toBe(401);
});
test('missing, wrong capability, mismatched key, excessive price, observe and ask all cause zero upstream calls',async()=>{
 const start=forwards;expect((await call()).status).toBe(401);
 const noCap=await mint({caps:['ledger.read']});expect((await call(noCap.child)).status).toBe(403);
 const t=await mint();for(const change of [{capability:'grok-image'},{market_key:'different'},{max_mesh:2}])expect((await call(t.child,{...body(),...change})).status).toBe(403);
 for(const autonomy of ['observe','ask']){const a=await mint({autonomy});expect((await call(a.child)).status).toBe(403);}
 expect(forwards).toBe(start);
});
test('expired/revoked ancestry and exhausted call budget cause zero forwarding',async()=>{
 const before=forwards;const t=await mint({calls:0});expect((await call(t.child)).status).toBe(402);
 const x=await mint();await dbQuery('UPDATE grants SET exp=1 WHERE parent=$1',[x.grantId]);expect((await call(x.child)).status).toBe(401);
 const y=await mint();await dbQuery("UPDATE grants SET status='revoked' WHERE id=$1",[y.grantId]);expect((await call(y.child)).status).toBe(401);expect(forwards).toBe(before);
});
test('one-use operation handle never forwards twice, including changed payload',async()=>{
 const t=await mint();const b=body();const start=forwards;const a=await call(t.child,b);const r=await call(t.child,b);
 expect(a.status).toBe(200);expect(r.json.replayed).toBe(true);expect(r.json.receipt_id).toBe(a.json.receipt_id);expect(forwards).toBe(start+1);
 expect((await call(t.child,{...b,input:{text:'changed'}})).status).toBe(409);expect(forwards).toBe(start+1);
});
test('last call budget is atomic under concurrent distinct requests',async()=>{
 const t=await mint({calls:1});const before=forwards;const rs=await Promise.all([call(t.child),call(t.child)]);expect(rs.map(x=>x.status).sort()).toEqual([200,402]);expect(forwards).toBe(before+1);
});
test('lost response, proof mismatch and proof-held result are never called settled; no retry',async()=>{
 for(const m of ['lost','bad-proof','held']){mode=m;const t=await mint();const b=body();const start=forwards;const r=await call(t.child,b);expect(r.status).toBe(202);expect(r.json.links.market).toBeNull();expect(r.json.retry_safe).toBe(false);
 const inv=await admin('GET','/api/admin/tool-receipts?id='+r.json.receipt_id);expect(inv.json.receipts[0].outcome).toBe(m==='held'?'pending_settlement':'unknown');await call(t.child,b);expect(forwards).toBe(start+1);}
 mode='ok';
});
test('start storage failure prevents forwarding and rolls back call reservation',async()=>{
 const t=await mint();const before=forwards;
 await dbQuery("CREATE FUNCTION fail_mesh_start() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture storage failure'; END; $$ LANGUAGE plpgsql"); await dbQuery("CREATE TRIGGER no_mesh_start BEFORE INSERT ON mesh_invocations FOR EACH ROW EXECUTE FUNCTION fail_mesh_start()");
 try{expect((await call(t.child)).status).toBe(500);expect(forwards).toBe(before);}finally{await dbQuery('DROP TRIGGER no_mesh_start ON mesh_invocations'); await dbQuery('DROP FUNCTION fail_mesh_start()');}
 const v=await req('GET','/api/grants/verify',{token:t.child});expect(v.json.remaining.calls).toBe(2);
});
test('completion failure retains durable started operation; retry cannot repeat effect',async()=>{
 mode='finish-fail';const t=await mint();const b=body();const start=forwards;let r;
 try{r=await call(t.child,b);expect(r.status).toBe(503);expect(r.json.execution).toBe('unknown');}finally{await dbQuery('DROP TRIGGER no_mesh_finish ON mesh_invocations'); await dbQuery('DROP FUNCTION fail_mesh_finish()');mode='ok';}
 const retry=await call(t.child,b);expect(retry.json.execution).toBe('started');expect(forwards).toBe(start+1);
});
test('delegation cannot widen the tool, key digest or price ceiling',async()=>{
 const t=await mint({caps:['mesh.call','grant.issue','ledger.read'],calls:5});
 for(const change of [{capabilities:['grok-image']},{key_sha256:'b'.repeat(64)},{max_mesh_per_call:2}]){
  const r=await req('POST','/api/grants',{token:t.child,body:{sub:'agent:child',caps:['mesh.call'],ttlSec:120,budget:{calls:1,usd_cents:0,deploys:0},scope:{mesh:{key_sha256:sha256Hex(key),capabilities:['safety-scrub'],max_mesh_per_call:1,...change}}}});expect(r.status).toBe(403);
 }
});
test('call-only Market delegate refuses before any tool POST',async()=>{
 mode='delegate';const t=await mint();const before=forwards;
 const r=await call(t.child);expect(r.status).toBe(202);expect(r.json.execution).toBe('not_run');expect(forwards).toBe(before);mode='ok';
});
test('Runtime emergency stop prevents any tool POST',async()=>{
 const t=await mint();const before=forwards;
 await dbQuery("UPDATE settings SET value='on' WHERE key='kill_switch'");
 try{expect((await call(t.child)).status).toBe(503);expect(forwards).toBe(before);}finally{await dbQuery("UPDATE settings SET value='off' WHERE key='kill_switch'");}
});
test('failure to create original Runtime receipt prevents forwarding',async()=>{
 const t=await mint();const before=forwards;
 await dbQuery("CREATE FUNCTION fail_runtime_start() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture storage failure'; END; $$ LANGUAGE plpgsql");
 await dbQuery("CREATE TRIGGER no_runtime_start BEFORE INSERT ON tool_receipts FOR EACH ROW EXECUTE FUNCTION fail_runtime_start()");
 try{const r=await call(t.child);expect(r.status).toBe(503);expect(r.json.executed).toBe(false);expect(forwards).toBe(before);}finally{await dbQuery('DROP TRIGGER no_runtime_start ON tool_receipts');await dbQuery('DROP FUNCTION fail_runtime_start()');}
});
// ---- Signed receipt for every finished call (DevDesk #232) ----
const signedCount=async()=>Number((await dbQuery("SELECT count(*)::int AS n FROM signed_receipts WHERE kind='mesh.call'")).rows[0].n);
test('a settled call issues one private signed receipt that verifies: status ok, price = charged, market link as evidence',async()=>{
 const t=await mint();const before=await signedCount();const r=await call(t.child);expect(r.status).toBe(200);
 const s=r.json.signed_receipt;expect(s).toBeTruthy();expect(s.alg).toBe('EdDSA');
 expect(s.receipt.kind).toBe('mesh.call');expect(s.receipt.subject).toBe(r.json.receipt_id);
 expect(s.receipt.result).toEqual({status:'ok',execution:'settled',capability:'safety-scrub',max_mesh:1,price:{amount:'1',unit:'MESH'}});
 expect(s.receipt.evidence).toEqual([{kind:'market-receipt',ref:'https://market.meshtool.ai/receipts/'+cid}]);
 const text=JSON.stringify(s);expect(text).not.toContain(key);expect(text).not.toContain('private test input');expect(text).not.toContain('redacted');
 const v=await req('POST','/api/receipts/verify',{body:{receipt:s.receipt,sig:s.sig,kid:s.kid}});expect(v.json.valid).toBe(true);
 const forged={...s.receipt,result:{...s.receipt.result,price:{amount:'0',unit:'MESH'}}};
 expect((await req('POST','/api/receipts/verify',{body:{receipt:forged,sig:s.sig,kid:s.kid}})).json.valid).toBe(false);
 expect((await req('GET','/api/receipts/'+s.receipt.id)).status).toBe(404);
 expect((await req('GET','/api/mesh/receipts/'+r.json.receipt_id,{token:t.child})).json.signed_receipt_id).toBe(s.receipt.id);
 expect(await signedCount()).toBe(before+1);
});
test('lost, unproven and held calls are signed as unknown/held with no price; never ok',async()=>{
 for(const [m,status] of [['lost','unknown'],['bad-proof','unknown'],['held','held']]){mode=m;
  const t=await mint();const r=await call(t.child);const res=r.json.signed_receipt.receipt.result;
  expect(res.status).toBe(status);expect(res.price).toBeUndefined();expect(r.json.signed_receipt.receipt.evidence).toEqual([]);}
 mode='ok';
});
test('a call that never ran is signed failed at price 0',async()=>{
 mode='delegate';const t=await mint();const r=await call(t.child);mode='ok';
 expect(r.json.execution).toBe('not_run');expect(r.json.signed_receipt.receipt.result.status).toBe('failed');
 expect(r.json.signed_receipt.receipt.result.price).toEqual({amount:'0',unit:'MESH'});
});
test('a replayed request never issues a second receipt or forwards again',async()=>{
 const t=await mint();const b=body();const a=await call(t.child,b);const n=await signedCount();const start=forwards;
 const r=await call(t.child,b);expect(r.json.replayed).toBe(true);expect(r.json.signed_receipt).toBeUndefined();
 expect(await signedCount()).toBe(n);expect(forwards).toBe(start);expect(a.json.signed_receipt.receipt.id).toBeTruthy();
});
test('a signing failure never fails or repeats the paid call',async()=>{
 const t=await mint();const before=forwards;
 await dbQuery("CREATE FUNCTION fail_sign() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture signing failure'; END; $$ LANGUAGE plpgsql");
 await dbQuery("CREATE TRIGGER no_sign BEFORE INSERT ON signed_receipts FOR EACH ROW EXECUTE FUNCTION fail_sign()");
 let r;try{r=await call(t.child);}finally{await dbQuery('DROP TRIGGER no_sign ON signed_receipts');await dbQuery('DROP FUNCTION fail_sign()');}
 expect(r.status).toBe(200);expect(r.json.execution).toBe('settled');expect(r.json.result).toEqual({text:'redacted'});
 expect(r.json.signed_receipt).toBeNull();expect(r.json.signed_receipt_error).toBe('receipt_signing_unavailable');expect(forwards).toBe(before+1);
 expect((await req('GET','/api/mesh/receipts/'+r.json.receipt_id,{token:t.child})).json.signed_receipt_id).toBeNull();
});

// ---- The buyer may publish one receipt; private is the default (DevDesk #232) ----
const publish=(token,id,pub=true)=>req('POST','/api/mesh/receipts/'+id+'/visibility',{token,body:{public:pub}});
const settled=async()=>{mode='ok';const t=await mint();const r=await call(t.child);return {t,r,rc:r.json.signed_receipt.receipt.id,id:r.json.receipt_id};};
test('private by default; only the root grant can publish, and it can withdraw again',async()=>{
 const {t,r,rc,id}=await settled();
 expect(r.json.signed_receipt.receipt.tenant).toBeNull();expect(r.json.signed_receipt.receipt.grant).toBeNull();
 expect((await req('GET','/api/receipts/'+rc)).status).toBe(404);
 const agent=await publish(t.child,id);expect(agent.status).toBe(403);expect(agent.json.error).toBe('owner_required');
 expect((await req('GET','/api/receipts/'+rc)).status).toBe(404);
 const owner=await publish(t.token,id);expect(owner.status).toBe(200);expect(owner.json.signed_public).toBe(true);expect(owner.json.links.proof).toBe('/verify/'+rc);
 const seen=await req('GET','/api/receipts/'+rc);expect(seen.status).toBe(200);
 expect(JSON.stringify(seen.json)).not.toContain(t.childId);
 expect((await req('POST','/api/receipts/verify',{body:{id:rc}})).json.valid).toBe(true);
 const back=await publish(t.token,id,false);expect(back.json.signed_public).toBe(false);expect(back.json.links.proof).toBeNull();
 expect((await req('GET','/api/receipts/'+rc)).status).toBe(404);
});
test('another tenant cannot publish it, the body must be a real boolean, and the operator can',async()=>{
 const {rc,id}=await settled();const other=await mint();
 expect((await publish(other.token,id)).status).toBe(404);
 for(const bad of ['true',1,undefined])expect((await publish(other.token,id,bad===undefined?null:bad)).status).toBe(400);
 expect((await req('GET','/api/receipts/'+rc)).status).toBe(404);
 const op=await admin('POST','/api/admin/mesh/receipts/'+id+'/visibility',{body:{public:true}});expect(op.status).toBe(200);
 expect((await req('GET','/api/receipts/'+rc)).status).toBe(200);
});
test('a receipt that signed account ids stays private',async()=>{
 const {t,rc,id}=await settled();
 const row=(await dbQuery('SELECT body FROM signed_receipts WHERE id=$1',[rc])).rows[0];
 const old={...JSON.parse(row.body),tenant:'tnt_old',grant:'grt_old'};
 await dbQuery('UPDATE signed_receipts SET body=$1 WHERE id=$2',[JSON.stringify(old),rc]);
 try{
  const r=await publish(t.token,id);expect(r.status).toBe(409);expect(r.json.error).toBe('receipt_carries_account_ids');
  expect((await req('GET','/api/receipts/'+rc)).status).toBe(404);
 }finally{await dbQuery('UPDATE signed_receipts SET body=$1 WHERE id=$2',[row.body,rc]);}
});
