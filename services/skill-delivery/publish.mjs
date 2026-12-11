import {createHash} from 'node:crypto';
const MARKET='https://market.meshtool.ai';
const DELIVERY='https://skills.meshtool.ai';
export function listingFor(p) {
  const description=`Download ${p.version}: ${p.summary} MIT source, 29 offline tests, proof manifest. Trusted adapters only; no production deployment. Singles share engine/tests. One-hour download link; save ZIP for reuse. Details: ${p.catalog_url}`;
  if(description.length>400)throw Error('Listing exceeds market description length');
  return {slug:p.market_slug,name:p.name,description,kind:'tool',category:'devtools',price:p.price_mesh,
    endpoint:`${DELIVERY}/fulfill/${p.id}/${p.version}`,
    input_schema:{type:'object',properties:{version:{type:'string',enum:[p.version],description:'Optional; fixed package version'}},additionalProperties:false}};
}
export async function publishProducts({products,request,bearer,journal,save}) {
  const plans=products.map(p=>({product:p,body:listingFor(p)}));
  const fingerprint=createHash('sha256').update(JSON.stringify(plans)).digest('hex');
  if(journal && journal.fingerprint!==fingerprint)throw Error('Launch plan changed; reconcile before publishing');
  const own=await request('/api/account/capabilities');
  if(own.handle!=='estate-keeper' || !Array.isArray(own.capabilities) || own.capabilities.length>=100)throw Error('Owner inventory cannot be treated as complete');
  for(const {body} of plans) {
    const old=own.capabilities.find(c=>c.slug===body.slug);
    if(old && (!journal || !old.active || ['name','description','kind','category','price'].some(k=>old[k]!==body[k])))
      throw Error(`Existing listing needs reconciliation: ${body.slug}`);
  }
  // Persist the exact non-secret plan BEFORE calling the market. A lost HTTP
  // response can then be reconciled to an owned slug, without another INSERT.
  journal??={fingerprint,seller:'estate-keeper',authority:'DW requested pricing, delivery and sale publication',published:[]};
  save(journal);
  for(const {product:p,body} of plans) {
    const old=own.capabilities.find(c=>c.slug===body.slug);
    let response;
    if(old) {
      // Endpoint/bearer are deliberately omitted from the owner read API. Reapply
      // the exact planned values via its owner-checked PATCH; never trust absence.
      const {slug,kind,...update}=body;
      response=await request(`/api/capabilities/${slug}`,{method:'PATCH',body:{...update,auth_bearer:bearer}});
    } else {
      response=await request('/api/capabilities',{method:'POST',body:{...body,auth_bearer:bearer}});
    }
    const slug=response.slug||response.capability?.slug;
    if(slug!==body.slug)throw Error('Unexpected publication identity; reconcile owned inventory before retry');
    const entry={id:p.id,slug,price_mesh:p.price_mesh,version:p.version,sha256:p.sha256,url:`${MARKET}/c/${slug}`,reconciled:!!old};
    journal.published=journal.published.filter(x=>x.id!==p.id).concat(entry);
    journal.utc=new Date().toISOString();save(journal);
  }
  return journal;
}
