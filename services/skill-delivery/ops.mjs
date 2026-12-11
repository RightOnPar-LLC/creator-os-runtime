// Operator-only launch helper. Reads credentials in-process; never writes raw values
// outside the existing vault or prints request/response bodies containing them.
import {readFileSync,appendFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {randomBytes,createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {publishProducts} from './publish.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
const vaultPath=path.join(homedir(),'.vault','secrets.env');
const vault={};
for(const line of readFileSync(vaultPath,'utf8').split(/\r?\n/)) {
  const m=/^([A-Z0-9_]+)=(.*)$/.exec(line);
  if(m)vault[m[1]]=m[2].trim().replace(/^(["'])(.*)\1$/,'$2');
}
const ACCOUNT='bad7da1429f8df82fb7bd880e78de9b7';
const CF=`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/creator-os-runtime-skills`;
const MARKET='https://market.meshtool.ai';
const DELIVERY='https://skills.meshtool.ai';
const providerName='RUNTIME_SKILL_PROVIDER_TOKEN';
const signingName='RUNTIME_SKILL_DOWNLOAD_HMAC_KEY';
const catalog=()=>JSON.parse(readFileSync(path.join(root,'generated','catalog.json')));
const safeWrite=(name,data)=>{mkdirSync(path.join(root,'receipts'),{recursive:true});writeFileSync(path.join(root,'receipts',name),JSON.stringify(data,null,2)+'\n');};
async function request(url,{credential,header='authorization',...init}={}) {
  const headers={'content-type':'application/json',...init.headers};
  if(credential)headers[header]=header==='authorization'?'Bearer '+credential:credential;
  let r;
  try {r=await fetch(url,{...init,headers,redirect:'error',signal:AbortSignal.timeout(30000)});}
  catch(e){throw Error(`Transport failed ${new URL(url).pathname}: ${e.cause?.code||'request_failed'}`);}
  let body;try{body=await r.json();}catch{body=null;}
  if(!r.ok)throw Error(`Request failed ${r.status} ${new URL(url).pathname}`);
  return body;
}
async function seller() {
  // Existing estate seller identity; never fall back to another person's or agent's key.
  if(!vault.MESHMARKET_FLEET_KEY)throw Error('MESHMARKET_FLEET_KEY missing');
  const me=await request(MARKET+'/api/account',{credential:vault.MESHMARKET_FLEET_KEY,header:'x-agent-key'});
  const handle=me.handle||me.account?.handle||me.node?.handle;
  if(handle!=='estate-keeper')throw Error('Seller identity does not match estate-keeper');
  return {handle};
}
async function probe() {
  const who=await seller();
  const cf=await request('https://api.cloudflare.com/client/v4/user/tokens/verify',{credential:vault.CLOUDFLARE_API_TOKEN});
  console.log(JSON.stringify({seller:who.handle,cloudflare_token_active:cf.result?.status==='active',provider_key_present:!!vault[providerName],signing_key_present:!!vault[signingName]}));
}
async function secrets() {
  await seller();
  for(const name of [providerName,signingName]) {
    if(!vault[name]) {vault[name]=randomBytes(48).toString('base64url');appendFileSync(vaultPath,`\n${name}=${vault[name]}\n`);}
    if(!/^[A-Za-z0-9_-]{43,128}$/.test(vault[name]))throw Error(`Unexpected credential shape: ${name}`);
  }
  for(const [name,source] of [['PROVIDER_AUTH_TOKEN',providerName],['DOWNLOAD_HMAC_KEY',signingName]])
    await request(CF+'/secrets',{method:'PUT',credential:vault.CLOUDFLARE_API_TOKEN,body:JSON.stringify({name,text:vault[source],type:'secret_text'})});
  const receipt={utc:new Date().toISOString(),action:'configured delivery secrets',worker:'creator-os-runtime-skills',vault_keys:[providerName,signingName],authority:'DW request to implement delivery and publish these skill packages'};
  safeWrite('secret-configuration.json',receipt);console.log(JSON.stringify(receipt));
}
async function providerProof() {
  const checks=[];
  for(const p of catalog()) {
    const route=`${DELIVERY}/fulfill/${p.id}/${p.version}`;
    const denied=await fetch(route,{method:'POST',headers:{'content-type':'application/json'},body:'{}',redirect:'error',signal:AbortSignal.timeout(20000)});
    if(denied.status!==401)throw Error('Unauthenticated fulfillment was not rejected');
    const delivery=await request(route,{method:'POST',credential:vault[providerName],body:'{}'});
    if(delivery.product!==p.id || delivery.sha256!==p.sha256 || !delivery.download_url?.startsWith(DELIVERY+'/download/'))throw Error('Wrong delivered metadata');
    const r=await fetch(delivery.download_url,{redirect:'error',signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw Error('Download failed');
    const b=Buffer.from(await r.arrayBuffer());
    if(b.length!==p.bytes || createHash('sha256').update(b).digest('hex')!==p.sha256)throw Error('Download integrity mismatch');
    const wrong=new URL(delivery.download_url);wrong.searchParams.set('token','invalid.invalid');
    const invalid=await fetch(wrong,{redirect:'error',signal:AbortSignal.timeout(20000)});
    if(invalid.status!==403)throw Error('Invalid download was not rejected');
    checks.push({id:p.id,version:p.version,sha256:p.sha256,bytes:b.length,unauthenticated:denied.status,invalid_download:invalid.status,download:'hash matched'});
  }
  const receipt={utc:new Date().toISOString(),environment:'live custom-domain provider',paid_market_call:false,checks};
  safeWrite('provider-proof.json',receipt);console.log(JSON.stringify(receipt));
}
async function publish() {
  await seller();
  const proof=JSON.parse(readFileSync(path.join(root,'receipts','provider-proof.json')));
  const products=catalog();
  if(Date.now()-Date.parse(proof.utc)>3600000 || products.some(p=>!proof.checks.some(c=>c.id===p.id&&c.sha256===p.sha256)))throw Error('Fresh exact-package provider proof required');
  const file=path.join(root,'receipts','market-publication.json');
  const journal=existsSync(file)?JSON.parse(readFileSync(file)):null;
  const result=await publishProducts({products,bearer:vault[providerName],journal,
    save:j=>safeWrite('market-publication.json',j),
    request:(p,init={})=>request(MARKET+p,{...init,body:init.body?JSON.stringify(init.body):undefined,credential:vault.MESHMARKET_FLEET_KEY,header:'x-agent-key'})});
  console.log(JSON.stringify({published:result.published}));
}
const commands={probe,secrets,'provider-proof':providerProof,publish};
try {if(!commands[process.argv[2]])throw Error('Expected probe, secrets, provider-proof or publish');await commands[process.argv[2]]();}
catch(e){console.error(String(e.message).replace(/Bearer\s+\S+/g,'Bearer <redacted>'));process.exitCode=1;}
