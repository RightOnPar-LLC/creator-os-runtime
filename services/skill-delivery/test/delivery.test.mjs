import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createDelivery} from '../worker.mjs';
const raw=Buffer.from('fixture ZIP bytes');
const product={id:'fixture',name:'Fixture',version:'0.1.1',file:'fixture-0.1.1.zip',bytes:raw.length,sha256:createHash('sha256').update(raw).digest('hex'),price_mesh:12,keywords:['proof'],license:'MIT'};
const env={PROVIDER_AUTH_TOKEN:'p'.repeat(48),DOWNLOAD_HMAC_KEY:'s'.repeat(48)};
const origin='https://skills.meshtool.ai';
const make=(overrides={})=>createDelivery({products:[product],artifacts:{fixture:raw.toString('base64')},...overrides});
const req=(path,init)=>new Request(origin+path,init);
const fulfill=(app,body={},extra={})=>app.fetch(req('/fulfill/fixture/0.1.1',{method:'POST',headers:{authorization:'Bearer '+env.PROVIDER_AUTH_TOKEN,'content-type':'application/json'},body:JSON.stringify(body),...extra}),env);
test('free search exposes metadata but no artifact or download credential',async()=>{
  const app=make(); const r=await app.fetch(req('/catalog?q=proof'),{});const v=await r.json();
  assert.equal(v.count,1);assert.equal(v.total,1);assert.ok(!JSON.stringify(v).includes(raw.toString('base64')));
  assert.equal(v.purchase.method,'tools/call');assert.deepEqual(v.purchase.arguments,{input:{}});
  assert.ok(!JSON.stringify(v).includes('download_url'));assert.equal((await (await app.fetch(req('/catalog?q=missing'),{})).json()).count,0);
});
test('missing configuration and missing/wrong provider authorization fail closed',async()=>{
  const app=make();for(const auth of [undefined,'Bearer bad','Bearer ']){
    const headers={'content-type':'application/json'};if(auth)headers.authorization=auth;
    assert.equal((await app.fetch(req('/fulfill/fixture/0.1.1',{method:'POST',headers,body:'{}'}),env)).status,401);
  }
  assert.equal((await app.fetch(req('/fulfill/fixture/0.1.1',{method:'POST'}),{})).status,503);
});
test('paid adapter returns a short signed delivery; downloaded bytes match pinned hash',async()=>{
  const app=make();const r=await fulfill(app);assert.equal(r.status,200);const receipt=await r.json();
  assert.ok(JSON.stringify(receipt).length<3000);assert.ok(!JSON.stringify(receipt).includes(env.PROVIDER_AUTH_TOKEN));
  const download=await app.fetch(new Request(receipt.download_url),env);assert.equal(download.status,200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),raw);assert.equal(download.headers.get('cache-control'),'private, no-store');
});
test('unsigned, altered, expired and cross-product download links are rejected',async()=>{
  let time=1000000000;const app=make({now:()=>time,products:[product,{...product,id:'other'}]});
  const receipt=await (await fulfill(app)).json();
  for(const url of [origin+'/download/fixture/0.1.1',receipt.download_url.replace('token=','token=X'),receipt.download_url.replace('/fixture/','/other/')]) assert.equal((await app.fetch(new Request(url),env)).status,403);
  time+=3600000;assert.equal((await app.fetch(new Request(receipt.download_url),env)).status,403);
});
test('payload cannot change the purchased product, price or version',async()=>{
  const app=make();for(const input of [{product:'other'},{price:0},{version:'9.0.0'},[],null]) assert.equal((await fulfill(app,input)).status,400);
  assert.equal((await fulfill(app,{version:'0.1.1'})).status,200);
});
test('bounded body and malformed JSON fail before fulfillment',async()=>{
  const app=make();assert.equal((await fulfill(app,{x:'x'.repeat(3000)})).status,413);
  assert.equal((await fulfill(app,{}, {body:'{broken'})).status,400);
});
test('wrong route, version or method cannot expose packages',async()=>{
  const app=make();for(const path of ['/packages/fixture.zip','/generated/data.mjs','/download/fixture/2.0.0?token=x.y']) assert.equal((await app.fetch(req(path),env)).status,404);
  assert.equal((await app.fetch(req('/fulfill/fixture/0.1.1'),env)).status,405);
});
test('corrupted artifact cannot produce a successful paid fulfillment or download',async()=>{
  const app=make({artifacts:{fixture:Buffer.from('corrupt').toString('base64')}});assert.equal((await fulfill(app)).status,503);
  const valid=await (await fulfill(make())).json();assert.equal((await app.fetch(new Request(valid.download_url),env)).status,503);
});
