#!/usr/bin/env node
// Validate every example manifest against its schema with a real JSON Schema
// validator (ajv). No ajv in the repo's own dependencies by design — this is
// a build-time check, not runtime code. Run it with ajv resolvable, e.g.:
//   NODE_PATH=/tmp/worlds-validate/node_modules node worlds/manifests/validate.js
// Exits 0 only when every example validates; prints PASS/FAIL per file with
// the exact ajv errors on failure.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let Ajv;
try {
  // Schemas are draft 2020-12; ajv's default export is draft-07.
  Ajv = require("ajv/dist/2020.js").default ?? require("ajv/dist/2020.js");
} catch {
  console.error("FAIL: ajv not resolvable. Install it once (scratch, never in the repo):");
  console.error("  mkdir -p /tmp/worlds-validate && cd /tmp/worlds-validate && npm init -y && npm install ajv@8");
  console.error("  NODE_PATH=/tmp/worlds-validate/node_modules node worlds/manifests/validate.js");
  process.exit(2);
}

const ajv = new Ajv({ allErrors: true, strict: true });
try {
  const addFormats = require("ajv-formats").default ?? require("ajv-formats");
  addFormats(ajv);
} catch {
  console.error("FAIL: ajv-formats not resolvable. Install it in the same scratch dir:");
  console.error("  cd /tmp/worlds-validate && npm install ajv-formats@3");
  process.exit(2);
}
const pairs = [
  ["cube.schema.json", ["examples/cube-alpha.json", "examples/cube-beta.json"]],
  ["town.schema.json", ["examples/town-one.json"]],
  ["gateway.schema.json", ["examples/gateway-to-town-one.json"]],
];

let failed = 0;
for (const [schemaFile, examples] of pairs) {
  const schema = JSON.parse(readFileSync(join(here, schemaFile), "utf8"));
  const validate = ajv.compile(schema);
  for (const ex of examples) {
    const doc = JSON.parse(readFileSync(join(here, ex), "utf8"));
    const ok = validate(doc);
    if (ok) {
      console.log(`PASS ${ex} against ${schemaFile}`);
    } else {
      failed++;
      console.log(`FAIL ${ex} against ${schemaFile}`);
      for (const e of validate.errors ?? []) console.log(`  ${e.instancePath || "/"} ${e.message}`);
    }
  }
}

// Cross-check: every cube named by town-one exists as an example and names
// town-one back; the gateway's destination town/cube must exist too.
const town = JSON.parse(readFileSync(join(here, "examples/town-one.json"), "utf8"));
for (const cubeName of town.cubes) {
  const cube = JSON.parse(readFileSync(join(here, `examples/${cubeName}.json`), "utf8"));
  if (cube.town !== town.name) {
    failed++;
    console.log(`FAIL examples/${cubeName}.json town=${cube.town} does not match town-one`);
  } else {
    console.log(`PASS examples/${cubeName}.json belongs to ${town.name}`);
  }
}
const gw = JSON.parse(readFileSync(join(here, "examples/gateway-to-town-one.json"), "utf8"));
if (gw.destination.town !== town.name || !town.cubes.includes(gw.destination.cube)) {
  failed++;
  console.log(`FAIL gateway destination ${gw.destination.town}/${gw.destination.cube} does not exist`);
} else {
  console.log(`PASS gateway destination ${gw.destination.town}/${gw.destination.cube} exists`);
}

if (failed) {
  console.log(`${failed} check(s) FAILED`);
  process.exit(1);
}
console.log("All manifest checks PASS");
