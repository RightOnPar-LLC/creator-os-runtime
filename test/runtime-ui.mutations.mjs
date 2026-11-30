// Each mutation restores one confirmed defect; its own browser assertion must reject it.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
export const UI_MUTATIONS = {
  copyScope: {expected:'copy is bound to the displayed workspace', edits:[
    ['data-copy="${esc(JSON.stringify([x.tenant,x.id]))}"','data-copy="${esc(x.id)}"'],
    ['JSON.stringify([j.tenant,j.id]) === b.dataset.copy','j.id === b.dataset.copy']]},
  staleFocus: {expected:'completed task removes its stale action', edits:[
    ['const rows = agentRows({ jobs: R.jobs','if (board.contains(document.activeElement)) return;\n  const rows = agentRows({ jobs: R.jobs']]},
  staleAction: {expected:'detached old task action cannot copy obsolete instructions', edits:[
    ['agentRows({jobs:R.jobs || [],grants:S.grants,world:S.world,query:S.q,time:now()}).find','rows.find']]},
  approvalStatus: {expected:'same-length approval status change updates pending view', edits:[
    ['const before = JSON.stringify(S.approvals);','const before = S.approvals.length;'],
    ['JSON.stringify(S.approvals) !== before','S.approvals.length !== before']]},
  privateCache: {expected:'auth loss clears private cache', edits:[
    ['S.signed = false; S.overview = null; S.tenants = []; S.grants = []; S.approvals = []; S.events = []; S.sel = null;','S.signed = false;'],
    ['R.jobs = null; R.at = 0; R.attempt = 0; R.error = false;','R.attempt = 0;']]},
  routeScope: {expected:'workspace switch removes conflicting task route', edits:[
    ['params.delete("tenant");','/* keep obsolete tenant */']]},
  collapse: {expected:'polling respects deliberate collapse', edits:[
    ['if (compactSelections.get(key) !== identity) {','if (true) {']]},
  agentFilter: {expected:'new agent filter starts with four tasks', edits:[
    ['typeof R === "undefined" ? "" : R.agent, typeof R === "undefined" ? "" : R.tenant','"", ""']]},
  approvalFocus: {expected:'same request keeps approval focus after child rendering', edits:[
    ['if (!approval || request === element.querySelector(\'[data-ap][aria-current="true"]\')?.dataset.ap) focus?.focus','if (!approval) focus?.focus']]},
  memoryLimit: {expected:'memory uses the same visible limit', edits:[
    ['compactList(rows, entry, "memory-" + JSON.stringify([M.tenant,M.fam,M.gone]), "memories")','rows.map(entry).join("")']]},
  lateRead: {expected:'late private response cannot repopulate a signed-out view', edits:[
    ['if (epoch !== privateEpoch && !opts.headers?.authorization)','if (false)']]},
  hiddenAgent: {expected:'selected extra agent stays visible', edits:[
    ['revealSelection("history-agents", R.agent, ["all", ...agents].indexOf(R.agent) >= 4);','/* lose selected filter */']]},
};
if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [name, mutation] of Object.entries(UI_MUTATIONS)) {
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('./runtime-ui.browser.mjs',import.meta.url))],{encoding:'utf8',env:{...process.env,UI_MUTATION:name},timeout:45000,windowsHide:true});
    const output=result.stdout+result.stderr;
    if(result.status===0 || !output.includes(mutation.expected)){console.error(name+' did not fail at its intended control\n'+output);process.exit(1);}
    console.log('CAUGHT '+name+': '+mutation.expected);
  }
}
