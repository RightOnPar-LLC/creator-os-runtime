import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const products = JSON.parse(readFileSync(path.join(root, 'products.json')));
const release = JSON.parse(readFileSync(path.join(root, 'packages', 'release.json')));
if (release.version !== '0.1.1' || products.length !== release.packages.length) throw Error('Release mismatch');
const artifacts = {};
for (const product of products) {
  const entry = release.packages.find(x => x.id === product.id);
  if (!entry || !/^[a-z-]+-0\.1\.1\.zip$/.test(entry.file)) throw Error('Invalid release entry');
  const bytes = readFileSync(path.join(root, 'packages', entry.file));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== entry.sha256 || bytes.length !== entry.bytes) throw Error(`Integrity failure: ${product.id}`);
  Object.assign(product, {version:release.version, file:entry.file, sha256, bytes:bytes.length,
    license:'MIT', delivery:'one ZIP per successful paid call; reusable after download',
    shared_engine:true, proof:{tests:29, environment:'local offline Node 24 fixtures', negative_controls:true},
    limitations:['Trusted plugins only; no hostile-code sandbox', 'No production Runtime dispatch or signed production attestation', 'No promised revenue, support SLA or automatic updates'],
    market_slug: product.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    catalog_url:`https://skills.meshtool.ai/products/${product.id}`});
  artifacts[product.id] = bytes.toString('base64');
}
mkdirSync(path.join(root, 'generated'), {recursive:true});
writeFileSync(path.join(root, 'generated', 'data.mjs'), `export const products=${JSON.stringify(products)};\nexport const artifacts=${JSON.stringify(artifacts)};\n`);
writeFileSync(path.join(root, 'generated', 'worker.mjs'), "import {createDelivery} from '../worker.mjs';\nimport {products,artifacts} from './data.mjs';\nexport default createDelivery({products,artifacts});\n");
writeFileSync(path.join(root, 'generated', 'catalog.json'), JSON.stringify(products, null, 2)+'\n');
console.log(JSON.stringify({products:products.length,version:release.version,bytes:products.reduce((n,p)=>n+p.bytes,0)}));
