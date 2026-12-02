#!/usr/bin/env node
// Worlds on Mesh — per-cube key mint (Phase 0, Builder A).
//
// Approve-and-mint only, per the key-lifecycle skill. The scoped approval
// for this run is Dw's Phase 0 build order (2026-12-01): one fresh Ed25519
// key per example cube, stored atomically by this tool — issuance + storage
// in one step, no manual copy, no value ever printed. Fingerprints only.
//
// Layout:
//   private keys: $WORLDS_CONFIG/cubes/<cube>.key.pem  (0600, dir 0700, VM only)
//   public keys:  worlds/keys/<cube>.pub               (SPKI PEM, public, in repo)
//   registry:     worlds/keys/registry.json            (fingerprints + status, in repo)
// A revoked cube's private key is moved to $WORLDS_CONFIG/cubes/revoked/ —
// it leaves the live path but stays auditable. Revoke is at the source:
// the live path can no longer find the key, and the registry says revoked.
//
// Commands:
//   node mint.js mint <cube>     — mint a fresh key for a cube
//   node mint.js revoke <cube>   — revoke it (moves the private key away)
//   node mint.js check <cube>    — show status + fingerprint, verify pair matches
//   node mint.js gate <cube>     — the door check: ALLOWED (exit 0) or DENIED (exit 1)
//   node mint.js list             — every cube, status, fingerprint
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const configDir = process.env.WORLDS_CONFIG || "/home/meshtool/.config/worlds";
const cubesDir = join(configDir, "cubes");
const revokedDir = join(cubesDir, "revoked");
const registryPath = join(here, "registry.json");
const NAME_RE = /^[a-z][a-z0-9-]{1,63}$/;

function loadRegistry() {
  if (!existsSync(registryPath)) return { cubes: {} };
  return JSON.parse(readFileSync(registryPath, "utf8"));
}
function saveRegistry(reg) {
  writeFileSync(registryPath, JSON.stringify(reg, null, 2) + "\n");
}
function fingerprint(publicKey) {
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}
function pubPath(cube) { return join(here, `${cube}.pub`); }
function privPath(cube) { return join(cubesDir, `${cube}.key.pem`); }
function checkName(cube) {
  if (!NAME_RE.test(cube || "")) { console.error(`DENIED: bad cube name ${JSON.stringify(cube)} (lowercase kebab, 1-63 chars)`); process.exit(2); }
}
function fail(msg) { console.error(msg); process.exit(1); }

function cmdMint(cube) {
  checkName(cube);
  const reg = loadRegistry();
  if (reg.cubes[cube]) fail(`refused: ${cube} already in registry (status=${reg.cubes[cube].status}); a revoked cube is re-minted under a new name, never by overwriting`);
  mkdirSync(cubesDir, { recursive: true, mode: 0o700 });
  mkdirSync(revokedDir, { recursive: true, mode: 0o700 });
  const pair = generateKeyPairSync("ed25519");
  writeFileSync(privPath(cube), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  chmodSync(privPath(cube), 0o600);
  writeFileSync(pubPath(cube), pair.publicKey.export({ type: "spki", format: "pem" }));
  const fp = fingerprint(pair.publicKey);
  reg.cubes[cube] = {
    fingerprint: `sha256:${fp}`,
    kid: `worlds-cube-${cube}-1`,
    pubkey_file: `worlds/keys/${cube}.pub`,
    private_key: `${cubesDir}/${cube}.key.pem`,
    minted_at: new Date().toISOString(),
    status: "active",
  };
  saveRegistry(reg);
  console.log(`minted ${cube}: kid=worlds-cube-${cube}-1 fingerprint=${fp.slice(0, 16)}…`);
  console.log(`  private: ${privPath(cube)} (0600, VM only, never in repo)`);
  console.log(`  public:  ${pubPath(cube)} (in repo, safe to publish)`);
}

function cmdRevoke(cube) {
  checkName(cube);
  const reg = loadRegistry();
  const entry = reg.cubes[cube];
  if (!entry) fail(`refused: ${cube} not in registry — nothing to revoke`);
  if (entry.status === "revoked") fail(`refused: ${cube} already revoked at ${entry.revoked_at}`);
  mkdirSync(revokedDir, { recursive: true, mode: 0o700 });
  if (existsSync(privPath(cube))) renameSync(privPath(cube), join(revokedDir, `${cube}.key.pem`));
  entry.status = "revoked";
  entry.revoked_at = new Date().toISOString();
  saveRegistry(reg);
  console.log(`revoked ${cube}: kid=${entry.kid} fingerprint=${entry.fingerprint.slice(7, 23)}… revoked_at=${entry.revoked_at}`);
  console.log(`  private key moved out of the live path to ${revokedDir}/${cube}.key.pem`);
  console.log(`  run 'node mint.js gate ${cube}' to prove the path refuses`);
}

function cmdCheck(cube) {
  checkName(cube);
  const reg = loadRegistry();
  const entry = reg.cubes[cube];
  if (!entry) fail(`no key: ${cube} not in registry`);
  const pub = createPublicKey(readFileSync(pubPath(cube), "utf8"));
  const fp = `sha256:${fingerprint(pub)}`;
  const fpMatch = fp === entry.fingerprint;
  const privPresent = existsSync(privPath(cube));
  let pairMatch = null;
  if (privPresent) {
    const priv = createPrivateKey(readFileSync(privPath(cube), "utf8"));
    pairMatch = fingerprint(createPublicKey(priv)) === fingerprint(pub);
  }
  console.log(`${cube}: status=${entry.status} kid=${entry.kid}`);
  console.log(`  fingerprint=${entry.fingerprint.slice(0, 23)}… (registry ${fpMatch ? "matches" : "MISMATCHES"} repo public key)`);
  console.log(`  private key present in live path: ${privPresent}${pairMatch === null ? "" : `, pair matches public key: ${pairMatch}`}`);
  if (!fpMatch || pairMatch === false) process.exit(1);
}

function cmdGate(cube) {
  // The door check. A path opens only when the cube's key is active AND the
  // private half is present AND it signs a challenge the repo public key
  // verifies. Anything else is a clean denial, exit 1, no internals leaked.
  checkName(cube);
  const reg = loadRegistry();
  const entry = reg.cubes[cube];
  if (!entry) { console.log(`DENIED: cube ${cube}: no key minted`); process.exit(1); }
  if (entry.status !== "active") {
    console.log(`DENIED: cube ${cube}: key ${entry.kid} revoked at ${entry.revoked_at} — path closed`);
    process.exit(1);
  }
  if (!existsSync(privPath(cube))) {
    console.log(`DENIED: cube ${cube}: key ${entry.kid} not found in live path — path closed`);
    process.exit(1);
  }
  try {
    const priv = createPrivateKey(readFileSync(privPath(cube), "utf8"));
    const pub = createPublicKey(readFileSync(pubPath(cube), "utf8"));
    const challenge = Buffer.from(`worlds:open:${cube}:${Date.now()}`);
    const sig = nodeSign(null, challenge, priv);
    if (!nodeVerify(null, challenge, pub, sig)) throw new Error("signature mismatch");
    console.log(`ALLOWED: cube ${cube}: key ${entry.kid} fingerprint=${entry.fingerprint.slice(7, 23)}… challenge signed + verified`);
  } catch (e) {
    console.log(`DENIED: cube ${cube}: key check failed (${e.message}) — path closed`);
    process.exit(1);
  }
}

function cmdList() {
  const reg = loadRegistry();
  const names = Object.keys(reg.cubes).sort();
  if (!names.length) { console.log("no cube keys minted yet"); return; }
  for (const n of names) {
    const e = reg.cubes[n];
    console.log(`${n}: status=${e.status} kid=${e.kid} fingerprint=${e.fingerprint.slice(0, 23)}… minted=${e.minted_at}${e.revoked_at ? ` revoked=${e.revoked_at}` : ""}`);
  }
}

const [cmd, cube] = process.argv.slice(2);
if (cmd === "mint") cmdMint(cube);
else if (cmd === "revoke") cmdRevoke(cube);
else if (cmd === "check") cmdCheck(cube);
else if (cmd === "gate") cmdGate(cube);
else if (cmd === "list") cmdList();
else {
  console.error("usage: node mint.js <mint|revoke|check|gate> <cube> | node mint.js list");
  process.exit(2);
}
