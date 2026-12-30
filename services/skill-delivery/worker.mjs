// No network requests, model calls, customer storage or task execution in this adapter.
import {productPage, shopPage, wantsHTML, html} from './page.mjs';
const ORIGIN = 'https://skills.meshtool.ai';
const TTL = 3600;
const MAX_BODY = 2048;
const enc = new TextEncoder();
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers:{
  'content-type':'application/json; charset=utf-8', 'cache-control':'no-store',
  'x-content-type-options':'nosniff', 'referrer-policy':'no-referrer', 'vary':'Accept'}});
const bytes = s => Uint8Array.from(atob(s), c=>c.charCodeAt(0));
const b64url = b => btoa(String.fromCharCode(...b)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
const unurl = s => bytes(s.replace(/-/g,'+').replace(/_/g,'/'));
const sha = async b => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x=>x.toString(16).padStart(2,'0')).join('');
const key = s => crypto.subtle.importKey('raw',enc.encode(s),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
const configured = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(s);
async function bearerMatches(received, expected) {
  if (!configured(expected) || !received?.startsWith('Bearer ') || !configured(received.slice(7))) return false;
  const k = await key(expected);
  const signature = await crypto.subtle.sign('HMAC',k,enc.encode('provider-auth'));
  const candidate = await key(received.slice(7));
  return crypto.subtle.verify('HMAC',candidate,signature,enc.encode('provider-auth'));
}
async function limitedJSON(request) {
  if (!(request.headers.get('content-type')||'').toLowerCase().startsWith('application/json')) throw Error('content_type');
  const reader = request.body?.getReader();
  if (!reader) throw Error('invalid_json');
  let size=0; const chunks=[];
  try {
    while(true) {
      const {done,value}=await reader.read(); if(done) break;
      size+=value.byteLength; if(size>MAX_BODY) {await reader.cancel(); throw Error('body_too_large');}
      chunks.push(value);
    }
  } finally {reader.releaseLock();}
  const combined=new Uint8Array(size); let at=0;
  for(const c of chunks){combined.set(c,at);at+=c.length;}
  return JSON.parse(new TextDecoder().decode(combined));
}

export function createDelivery({products, artifacts, now=()=>Date.now()}) {
  const byId = new Map(products.map(p=>[p.id,p]));
  async function checkedBytes(p) {
    const b=bytes(artifacts[p.id]);
    if(b.length!==p.bytes || await sha(b)!==p.sha256) throw Error('artifact_integrity');
    return b;
  }
  return {async fetch(request, env) {
    try {
      const url=new URL(request.url);
      if(request.method==='GET' && url.pathname==='/health') return json({ok:true,service:'creator-os-runtime-skills',version:'0.1.1',products:products.length});
      if(request.method==='GET' && ['/', '/catalog', '/catalog.json', '/.well-known/agent-skills.json'].includes(url.pathname)) {
        // A person's browser gets the shop page at the front door; every agent path keeps its JSON.
        if(url.pathname==='/' && wantsHTML(request,url)) return html(shopPage(products));
        const q=(url.searchParams.get('q')||'').trim().toLowerCase();
        if(q.length>160) return json({error:'query_too_long'},400);
        const terms=q.split(/\s+/).filter(Boolean);
        const selected=products.filter(p=>terms.every(t=>JSON.stringify([p.id,p.name,p.summary,p.keywords]).toLowerCase().includes(t)));
        return json({schema:'mesh.skill-catalog.v1',owner:'creator-os-runtime',seller:'estate-keeper',total:products.length,count:selected.length,products:selected,
          purchase:{market:'https://market.meshtool.ai',mcp:'https://market.meshtool.ai/mcp',method:'tools/call',name:'Use the selected product.market_slug',arguments:{input:{}},cost:'MESH per successful delivery; check the live listing price before calling'},
          reuse:'Download once, verify SHA-256, install locally and reuse under MIT. Singles share engine/tests; the bundle adds all guides.'});
      }
      const info=/^\/products\/([a-z-]+)$/.exec(url.pathname);
      if(info && request.method==='GET') {
        if(!byId.has(info[1])) return json({error:'not_found'},404);
        return wantsHTML(request,url) ? html(productPage(byId.get(info[1]))) : json(byId.get(info[1]));
      }
      const route=/^\/(fulfill|download)\/([a-z-]+)\/(\d+\.\d+\.\d+)$/.exec(url.pathname);
      if(!route) return json({error:'not_found'},404);
      const [,action,id,version]=route;
      if((action==='fulfill' && request.method!=='POST') || (action==='download' && request.method!=='GET')) return json({error:'method_not_allowed'},405);
      if(!configured(env.PROVIDER_AUTH_TOKEN) || !configured(env.DOWNLOAD_HMAC_KEY)) return json({error:'delivery_unavailable'},503);
      // Authenticate before reporting package details on private routes.
      if(action==='fulfill' && !await bearerMatches(request.headers.get('authorization'),env.PROVIDER_AUTH_TOKEN)) return json({error:'unauthorized'},401);
      const p=byId.get(id);
      if(!p || p.version!==version) return json({error:'not_found'},404);
      const seconds=Math.floor(now()/1000);
      if(action==='fulfill') {
        let input;
        try {input=await limitedJSON(request);} catch(e) {return json({error:e.message==='body_too_large'?'body_too_large':'invalid_json'},e.message==='body_too_large'?413:400);}
        if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(k=>k!=='version') || ('version' in input && input.version!==version)) return json({error:'input_must_be_empty_or_matching_version'},400);
        await checkedBytes(p); // Do not let the paid proxy settle success for a corrupt package.
        const expires=seconds+TTL;
        const payload=b64url(enc.encode(JSON.stringify({id,version,sha256:p.sha256,expires,nonce:crypto.randomUUID()})));
        const signature=b64url(new Uint8Array(await crypto.subtle.sign('HMAC',await key(env.DOWNLOAD_HMAC_KEY),enc.encode(payload))));
        return json({schema:'mesh.skill-delivery.v1',product:id,version,filename:p.file,sha256:p.sha256,bytes:p.bytes,
          download_url:`${ORIGIN}/download/${id}/${version}?token=${payload}.${signature}`,
          expires_at:new Date(expires*1000).toISOString(),license:p.license,
          installation:['Download before expiry; save the ZIP for later reuse','Verify SHA-256 against this response and the public catalog','Extract into a new folder','Run python verify-package.py','Run node --test test/loop.test.mjs','Read SKILL.md and LOOP.md before connecting trusted adapters'],
          proof:p.proof,limitations:p.limitations,
          note:'This link is a temporary bearer download. Keep it private. This delivery response is not a payment receipt; MeshMarket supplies settlement separately.'});
      }
      const token=url.searchParams.get('token')||'';
      if(token.length>1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return json({error:'invalid_download'},403);
      const [payload,signature]=token.split('.');
      let claim;
      try {
        if(!await crypto.subtle.verify('HMAC',await key(env.DOWNLOAD_HMAC_KEY),unurl(signature),enc.encode(payload))) return json({error:'invalid_download'},403);
        claim=JSON.parse(new TextDecoder().decode(unurl(payload)));
      } catch {return json({error:'invalid_download'},403);}
      if(claim.id!==id || claim.version!==version || claim.sha256!==p.sha256 || !Number.isSafeInteger(claim.expires) || claim.expires<=seconds || claim.expires>seconds+TTL) return json({error:'invalid_download'},403);
      return new Response(await checkedBytes(p),{headers:{'content-type':'application/zip','content-disposition':`attachment; filename="${p.file}"`,
        'cache-control':'private, no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff','content-length':String(p.bytes),'x-content-sha256':p.sha256}});
    } catch {return json({error:'delivery_unavailable'},503);}
  }};
}
