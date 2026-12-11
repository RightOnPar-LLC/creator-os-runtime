import test from 'node:test';
import assert from 'node:assert/strict';
import {publishProducts,listingFor} from '../publish.mjs';
const products=['one','two','three','four'].map(id=>({id,name:id,market_slug:id,version:'0.1.1',summary:'Bounded fixture.',price_mesh:12,sha256:'abc',catalog_url:'https://skills.meshtool.ai/products/'+id}));
test('partial publication resumes from owned identity without duplicate listing',async()=>{
  let journal,fail=true;const owned=[];const calls=[];
  const save=x=>{journal=structuredClone(x);};
  const request=async(path,init)=>{
    if(path==='/api/account/capabilities')return {handle:'estate-keeper',capabilities:structuredClone(owned)};
    calls.push({path,method:init.method});
    if(init.method==='POST'){
      if(owned.length===1 && fail){fail=false;throw Error('temporary transport failure');}
      assert.ok(!owned.some(x=>x.slug===init.body.slug));owned.push({...init.body,active:true});return {slug:init.body.slug};
    }
    assert.equal(init.method,'PATCH');const slug=path.split('/').at(-1);Object.assign(owned.find(x=>x.slug===slug),init.body);return {slug};
  };
  await assert.rejects(publishProducts({products,request,bearer:'private-fixture',save}),/temporary/);
  assert.equal(owned.length,1);assert.equal(journal.published.length,1);
  await publishProducts({products,request,bearer:'private-fixture',save,journal});
  assert.equal(owned.length,4);assert.equal(journal.published.length,4);
  assert.equal(calls.filter(x=>x.method==='PATCH').length,1);
  assert.ok(journal.published.every(x=>x.url.includes('/c/')));
  assert.ok(!JSON.stringify(journal).includes('private-fixture'));
});
test('lost create response is reconciled using saved plan and authoritative owner inventory',async()=>{
  let journal,created;const save=x=>{journal=structuredClone(x);};let lose=true;
  const request=async(path,init)=>{
    if(!init)return {handle:'estate-keeper',capabilities:created?[created]:[]};
    if(init.method==='POST'){created={...init.body,active:true};if(lose){lose=false;throw Error('response lost');}}
    else assert.equal(init.method,'PATCH');
    return {slug:'one'};
  };
  await assert.rejects(publishProducts({products:products.slice(0,1),request,bearer:'fixture',save}),/lost/);
  const result=await publishProducts({products:products.slice(0,1),request,bearer:'fixture',save,journal});
  assert.equal(result.published[0].reconciled,true);
});
test('unowned, changed or capped inventory cannot authorize an overwrite',async()=>{
  for(const own of [{handle:'different',capabilities:[]},{handle:'estate-keeper',capabilities:Array(100).fill({})},{handle:'estate-keeper',capabilities:[{...listingFor(products[0]),active:true}]}]) {
    let writes=0;await assert.rejects(publishProducts({products,request:async(p,init)=>{if(init)writes++;return own;},bearer:'fixture',save:()=>{}}));assert.equal(writes,0);
  }
});
