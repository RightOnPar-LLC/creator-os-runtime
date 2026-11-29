// Gauntlet receipts (DevDesk #237): one public, signed, hash-chained receipt per gauntlet run.
//
// A gauntlet run tests one lane of one product (voice, money, market, build, ops) and reports how
// many cells passed and how many planted failures ("negative controls") it caught. This module turns
// that report into a receipt anyone can check, with three rules the caller cannot bend:
//
//   1. The runtime computes the score, not the caller: the Wilson lower bound (95%) of passed/total,
//      in basis points. 9 of 10 scores far below 900 of 1000, so a thin sample cannot pass the gate.
//   2. A run with no planted controls, or that missed one, never passes: a gauntlet that cannot catch
//      a known failure has not shown it can catch anything ("test the tester").
//   3. The grader is never the builder: a report whose grader model equals its builder model is refused.
//
// Gauntlet receipts are PUBLIC by design and carry no tenant, grant or customer data: the report is
// an allow-list of counts and ids, and any other field is refused. (Paid mesh.call receipts stay
// private; see mesh-call.js.)
import { sql } from "./db.js";
import { HttpError } from "./util.js";
import { issueReceipt } from "./receipts.js";

export const GATE_BP = 9000;
export const LANES = Object.freeze(["voice", "money", "market", "build", "ops"]);
const LANE_SET = new Set(LANES);
const ID_RE = /^[a-z0-9][a-z0-9.:-]{0,79}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const MAX_CELLS = 1_000_000;
const MAX_CONTROLS = 100_000;
const KIND = "gauntlet.run";

/** Wilson score lower bound (z = 1.96) of passed/total, floored to basis points. 0 when total is 0. */
export function wilsonLowerBp(passed, total) {
  if (total <= 0) return 0;
  const z = 1.96;
  const p = passed / total;
  const z2 = z * z;
  const centre = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  const lower = (centre - margin) / (1 + z2 / total);
  return Math.max(0, Math.min(10000, Math.floor(lower * 10000)));
}

const bad = (code, hint) => new HttpError(400, code, hint ? { hint } : undefined);

function onlyKeys(obj, keys, where) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw bad(`bad_${where}`, "an object");
  for (const k of Object.keys(obj)) {
    if (!keys.includes(k)) throw bad("unknown_field", `${where}.${k} is not allowed (gauntlet receipts are public; only counts and ids)`);
  }
}

function id(v, code) {
  v = String(v ?? "");
  if (!ID_RE.test(v)) throw bad(code, "lowercase a-z 0-9 . : - , 1-80 chars");
  return v;
}

function count(v, max, code) {
  if (!Number.isInteger(v) || v < 0 || v > max) throw bad(code, `a whole number from 0 to ${max}`);
  return v;
}

/** Validate a run report and compute its score. Pure: no I/O. */
export function scoreReport(b) {
  onlyKeys(b, ["product", "lane", "run_id", "commit", "cells", "controls", "grader", "builder", "evidence"], "report");
  const product = id(b.product, "bad_product");
  const lane = String(b.lane ?? "");
  if (!LANE_SET.has(lane)) throw bad("bad_lane", LANES.join(", "));
  const run_id = id(b.run_id, "bad_run_id");
  const commit = String(b.commit ?? "");
  if (!COMMIT_RE.test(commit)) throw bad("bad_commit", "the full 40-hex commit the run tested");

  onlyKeys(b.cells, ["total", "passed"], "cells");
  const total = count(b.cells.total, MAX_CELLS, "bad_cells");
  const passed = count(b.cells.passed, MAX_CELLS, "bad_cells");
  if (total === 0 || passed > total) throw bad("bad_cells", "0 < total and passed <= total");

  onlyKeys(b.controls, ["planted", "caught"], "controls");
  const planted = count(b.controls.planted, MAX_CONTROLS, "bad_controls");
  const caught = count(b.controls.caught, MAX_CONTROLS, "bad_controls");
  if (planted === 0) throw bad("no_negative_controls", "plant at least one known failure the run must catch");
  if (caught > planted) throw bad("bad_controls", "caught <= planted");

  onlyKeys(b.grader, ["model"], "grader");
  onlyKeys(b.builder, ["model"], "builder");
  const grader = id(b.grader.model, "bad_grader");
  const builder = id(b.builder.model, "bad_builder");
  if (grader === builder) throw bad("grader_is_builder", "a different model must grade the work");

  const score_bp = wilsonLowerBp(passed, total);
  const controls_ok = caught === planted;
  return {
    product,
    lane,
    run_id,
    commit,
    cells: { total, passed },
    controls: { planted, caught },
    grader: { model: grader },
    builder: { model: builder },
    score_bp,
    gate_bp: GATE_BP,
    passed_gate: score_bp >= GATE_BP && controls_ok,
  };
}

const subjectOf = (r) => `${r.product}:${r.lane}:${r.run_id}`;

async function findBySubject(subject) {
  const row = (await sql`SELECT body, hash, sig, kid FROM signed_receipts
    WHERE kind = ${KIND} AND public = true AND (body::jsonb)->>'subject' = ${subject}
    ORDER BY seq DESC LIMIT 1`)[0];
  return row ? { receipt: JSON.parse(row.body), hash: row.hash, sig: row.sig, kid: row.kid, alg: "EdDSA" } : null;
}

/**
 * Issue the receipt for one run. A replayed run_id (same product and lane) returns the receipt
 * already issued and issues nothing new, so a retried report can never double-count.
 */
export async function issueGauntletReceipt(report, { issuer } = {}) {
  const result = scoreReport(report);
  const subject = subjectOf(result);
  const existing = await findBySubject(subject);
  if (existing) return { ...existing, replayed: true };
  const out = await issueReceipt({
    kind: KIND,
    subject,
    result,
    evidence: report.evidence ?? [],
    tenant: null,
    grant: null,
    isPublic: true,
    issuer,
  });
  return { ...out, replayed: false };
}

/** The newest public gauntlet receipt for one product and lane, or null. Read by the trust page and the deploy gate. */
export async function latestGauntlet(product, lane) {
  product = id(product, "bad_product");
  if (!LANE_SET.has(String(lane ?? ""))) throw bad("bad_lane", LANES.join(", "));
  const row = (await sql`SELECT body, hash, sig, kid FROM signed_receipts
    WHERE kind = ${KIND} AND public = true
      AND (body::jsonb)->'result'->>'product' = ${product}
      AND (body::jsonb)->'result'->>'lane' = ${lane}
    ORDER BY seq DESC LIMIT 1`)[0];
  return row ? { receipt: JSON.parse(row.body), hash: row.hash, sig: row.sig, kid: row.kid, alg: "EdDSA" } : null;
}
