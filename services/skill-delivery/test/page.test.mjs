import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import path from 'node:path';
import {createDelivery} from '../worker.mjs';

const raw=Buffer.from('fixture ZIP bytes');
const product={id:'fixture',name:'Fixture Skill ZIP',summary:'A bounded fixture.',version:'0.1.1',file:'fixture-0.1.1.zip',bytes:raw.length,
  sha256:createHash('sha256').update(raw).digest('hex'),price_mesh:12,keywords:['proof'],license:'MIT',market_slug:'fixture-skill-zip',
  catalog_url:'https://skills.meshtool.ai/products/fixture',proof:{tests:29,environment:'local offline Node 24 fixtures',negative_controls:true},
  limitations:['Trusted plugins only; no hostile-code sandbox']};
const env={PROVIDER_AUTH_TOKEN:'p'.repeat(48),DOWNLOAD_HMAC_KEY:'s'.repeat(48)};
const origin='https://skills.meshtool.ai';
const make=(products=[product])=>createDelivery({products,artifacts:Object.fromEntries(products.map(p=>[p.id,raw.toString('base64')]))});
const BROWSER='text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const get=(app,p,accept)=>app.fetch(new Request(origin+p,accept?{headers:{accept}}:undefined),env);
const isHTML=r=>(r.headers.get('content-type')||'').startsWith('text/html');
const isJSON=r=>(r.headers.get('content-type')||'').startsWith('application/json');

test('an agent that does not ask for HTML still gets the same JSON as before',async()=>{
  const app=make();
  for(const accept of [undefined,'*/*','application/json']) {
    const one=await get(app,'/products/fixture',accept);assert.ok(isJSON(one));assert.deepEqual(await one.json(),product);
    const all=await get(app,'/',accept);assert.ok(isJSON(all));const v=await all.json();
    assert.equal(v.schema,'mesh.skill-catalog.v1');assert.equal(v.count,1);assert.deepEqual(v.purchase.arguments,{input:{}});
  }
});

test('a browser gets a product page whose buy button goes to that product\'s own MeshMarket listing',async()=>{
  const r=await get(make(),'/products/fixture',BROWSER);assert.equal(r.status,200);assert.ok(isHTML(r));const page=await r.text();
  assert.ok(page.includes('href="https://market.meshtool.ai/c/fixture-skill-zip"'));
  assert.ok(page.includes('Buy on MeshMarket'));
  for(const fact of [product.name,product.summary,'12 MESH',product.sha256,product.file,'0.1.1','MIT','29 tests',product.limitations[0]]) assert.ok(page.includes(fact),fact);
});

test('the page states no price or fact of its own: it follows the product record',async()=>{
  const changed={...product,price_mesh:77,sha256:'f'.repeat(64),version:'9.9.9'};
  const page=await (await get(make([changed]),'/products/fixture',BROWSER)).text();
  assert.ok(page.includes('77 MESH'));assert.ok(!page.includes('12 MESH'));assert.ok(page.includes('f'.repeat(64)));assert.ok(page.includes('9.9.9'));
  assert.ok(!/\$\s?\d|USD|USDC/.test(page),'no dollar price is implied');
});

test('the front door lists every product for a browser, each with its page and its listing',async()=>{
  const other={...product,id:'other',name:'Other Skill ZIP',market_slug:'other-skill-zip'};
  const r=await get(make([product,other]),'/',BROWSER);assert.ok(isHTML(r));const page=await r.text();
  for(const p of [product,other]) {assert.ok(page.includes(`href="/products/${p.id}"`));assert.ok(page.includes(`href="https://market.meshtool.ai/c/${p.market_slug}"`));}
});

test('agent paths never turn into HTML, even for a browser',async()=>{
  const app=make();
  for(const p of ['/catalog','/catalog.json','/.well-known/agent-skills.json','/?q=proof','/health','/products/fixture?format=json','/?format=json']) assert.ok(isJSON(await get(app,p,BROWSER)),p);
  assert.ok(isHTML(await get(app,'/products/fixture?format=html')));
  const missing=await get(app,'/products/missing',BROWSER);assert.equal(missing.status,404);assert.ok(isJSON(missing));
});

test('pages carry no script, no package bytes, no download link and no credential',async()=>{
  const app=make();
  for(const p of ['/','/products/fixture']) {
    const r=await get(app,p,BROWSER);const page=await r.text();
    assert.ok(!/<script/i.test(page));assert.ok(!page.includes(raw.toString('base64')));assert.ok(!page.includes('/download/'));assert.ok(!page.includes('token='));
    assert.ok(!page.includes(env.PROVIDER_AUTH_TOKEN));assert.ok(!page.includes(env.DOWNLOAD_HMAC_KEY));
    const csp=r.headers.get('content-security-policy');assert.ok(csp.includes("default-src 'none'"));assert.ok(!csp.includes('script-src'));
    assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.ok((r.headers.get('vary')||'').includes('Accept'));
  }
  assert.ok(((await get(app,'/products/fixture')).headers.get('vary')||'').includes('Accept'),'the JSON answer varies on Accept too');
});

test('product text is escaped, never trusted as markup',async()=>{
  const hostile={...product,name:'<script>alert(1)</script>',summary:'"><img src=x onerror=alert(1)>',limitations:['<b>bold</b>'],market_slug:'a"b<c'};
  for(const p of ['/','/products/fixture']) {
    const page=await (await get(make([hostile]),p,BROWSER)).text();
    assert.ok(!page.includes('<script>alert'));assert.ok(!page.includes('<img'));assert.ok(!page.includes('<b>bold'));assert.ok(!page.includes('a"b<c'));
    assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  }
});

test('every page has a way home and a way back, and shows only the public contact',async()=>{
  const app=make();
  const shop=await (await get(app,'/',BROWSER)).text();const item=await (await get(app,'/products/fixture',BROWSER)).text();
  for(const page of [shop,item]) {
    assert.ok(page.includes('href="https://meshtool.ai"'));
    assert.deepEqual([...new Set(page.match(/[\w.+-]+@[\w-]+\.[\w.]+/g))],['founder@meshtool.ai']);
    assert.ok(page.includes('Union, Washington, USA'));
    assert.ok(!/\b(sold|buyers have|users|customers love|trusted by|best[- ]selling|earn(s|ed)?|revenue)\b/i.test(page.replace(/No promised revenue/g,'')),'no demand or earnings claim');
  }
  assert.ok(item.includes('<a href="/">Back to all skills</a>'));
});

test('the real catalog: each of the four packs gets a page that links its own live listing slug',async()=>{
  const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  if(!existsSync(path.join(root,'generated','data.mjs'))) execFileSync(process.execPath,['build.mjs'],{cwd:root});
  const {products,artifacts}=await import(pathToFileURL(path.join(root,'generated','data.mjs')));
  const app=createDelivery({products,artifacts});assert.equal(products.length,4);
  const slugs=['verified-build-loop-skill-zip','evidence-completion-gate-skill-zip','guarded-recipe-learning-skill-zip','compounding-engine-skills-bundle-zip'];
  assert.deepEqual(products.map(p=>p.market_slug).sort(),[...slugs].sort());
  for(const p of products) {
    const page=await (await app.fetch(new Request(p.catalog_url,{headers:{accept:BROWSER}}),env)).text();
    assert.ok(page.includes(`href="https://market.meshtool.ai/c/${p.market_slug}"`));assert.ok(page.includes(p.sha256));assert.ok(page.includes(`${p.price_mesh} MESH`));
    assert.ok(page.length<20000,'a short page');
  }
  const bundle=await (await app.fetch(new Request(origin+'/products/compounding-engine-bundle',{headers:{accept:BROWSER}}),env)).text();
  assert.ok(bundle.includes('All three guides'));
});
