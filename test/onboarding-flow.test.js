// The onboarding receipt flow (deploy/aws-anchor/onboard*.mjs, runbook docs/runbooks/onboard-seat-receipt.md).
// One onboarding in -> one signed receipt -> anchored -> proven offline. Run against the REAL runtime
// (throwaway PGlite database, test keys only). The anchor signer is a local Ed25519 test key standing
// in for KMS; every bundle says so. Nothing here touches AWS.
//
// Own file, own bun process (test/run.mjs): the harness boots a whole runtime when it is imported.
import { describe, test, expect, afterAll } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { req, admin, shutdown, BASE, ADMIN_KEY } from "./harness.js";
import { FlowError, checkFacts, fingerprintOf, localSink, localTestSigner, onboard, verifyBundle } from "../deploy/aws-anchor/onboard-lib.mjs";

afterAll(shutdown);
const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const kit = resolve(here, "../deploy/aws-anchor");
const http = { getJson: (p) => req("GET", p), postJson: (p, body) => admin("POST", p, { body }) };

// Test identities: a throwaway public key per seat, never a real one. Only the PUBLIC half is written.
function testSeat(dir, id) {
  const { publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const pubFile = join(dir, id + ".pub.pem");
  const cardFile = join(dir, id + ".card.json");
  writeFileSync(pubFile, pem);
  writeFileSync(cardFile, JSON.stringify({ seat: id, can: ["mesh.read"] }));
  return { pubFile, cardFile, fingerprint: fingerprintOf(pem), cardSha: createHash("sha256").update(readFileSync(cardFile)).digest("hex") };
}
const factsFor = (id, s) => ({
  seat_id: id, seat_kind: "seat", approved_by: "dw", approved_at: "2026-12-02T18:00:00Z",
  key_fingerprint: s.fingerprint, capability_card: `seats/${id}/capability-card.json`, inbox: `nats:inbox.${id}`, card_sha256: s.cardSha,
});

let keys;
const work = mkdtempSync(join(tmpdir(), "onboard-"));
const fixed = () => new Date("2026-12-02T18:00:05Z");

describe("onboarding flow: library, twice, against the real runtime", () => {
  const a = testSeat(work, "test-seat-one");
  const b = testSeat(work, "test-seat-two");
  const signer = localTestSigner(join(work, "lib"));
  const sink = localSink(join(work, "lib"));
  let one, two;

  test("first onboarding: one receipt, anchored, offline proof passes", async () => {
    keys = (await req("GET", "/.well-known/receipt-keys.json")).json;
    one = await onboard({ facts: factsFor("test-seat-one", a), http, signer, sink, receiptKeys: keys, now: fixed });
    const r = one.bundle.receipt.receipt;
    expect(r.kind).toBe("onboarding.seat");
    expect(r.subject).toBe("seat:test-seat-one");
    expect(r.result.who).toEqual({ seat_id: "test-seat-one", seat_kind: "seat", approved_by: "dw", approved_at: "2026-12-02T18:00:00.000Z", approval: "tap" });
    expect(r.result.issued.key_fingerprint).toBe(a.fingerprint);
    expect(r.result.issued.capability_card).toBe("seats/test-seat-one/capability-card.json");
    expect(r.result.issued.inbox).toBe("nats:inbox.test-seat-one");
    expect(r.result.flow.entry).toBe("cli:deploy/aws-anchor/onboard.mjs");
    expect(r.evidence).toEqual([{ kind: "capability_card", ref: "seats/test-seat-one/capability-card.json", sha256: a.cardSha }]);
    expect(r.issued_at).toMatch(/^2026|^20/);
    expect(typeof r.seq).toBe("number");
    expect(one.offline.valid).toBe(true);
    expect(one.bundle.online_verify.valid).toBe(true);
    expect(one.bundle.head).toEqual({ seq: r.seq, hash: one.bundle.receipt.hash, kid: "cos-rcpt-1" });
    expect(one.bundle.signer.kind).toBe("local-test");
    expect(one.bundle.anchor.body.prev_anchor).toBeNull();
  });

  test("second onboarding reuses the same flow: new receipt chains to the first, new anchor chains to the first anchor", async () => {
    two = await onboard({ facts: factsFor("test-seat-two", b), http, signer, sink, receiptKeys: keys, now: () => new Date("2026-12-02T18:05:05Z") });
    const r1 = one.bundle.receipt, r2 = two.bundle.receipt;
    expect(r2.receipt.seq).toBe(r1.receipt.seq + 1);
    expect(r2.receipt.prev).toBe(r1.hash);
    expect(r2.receipt.result.anchor_target.prev_anchor).toBe(one.bundle.anchor_hash);
    expect(two.bundle.anchor.body.prev_anchor).toBe(one.bundle.anchor_hash);
    expect(two.offline.valid).toBe(true);
    expect(two.bundle.online_verify.valid).toBe(true);
    expect(r2.receipt.result.issued.key_fingerprint).not.toBe(r1.receipt.result.issued.key_fingerprint);
  });

  test("both proofs still verify offline with no runtime (keys + anchor public key only)", () => {
    for (const x of [one, two]) {
      const v = verifyBundle(JSON.parse(JSON.stringify(x.bundle)), keys, signer.publicDerB64);
      expect(v.valid).toBe(true);
    }
    expect(verifyBundle(two.bundle, keys, signer.publicDerB64, one.bundle.anchor_hash).checks.anchor_link).toBe(true);
    expect(verifyBundle(two.bundle, keys, signer.publicDerB64, "0".repeat(64)).valid).toBe(false);
  });

  test("the ledger agrees: the head is the second receipt and the audit walks clean", async () => {
    const h = (await req("GET", "/api/receipts/head")).json;
    expect(h.hash).toBe(two.bundle.receipt.hash);
    expect(h.seq).toBe(two.bundle.receipt.receipt.seq);
    const audit = (await admin("GET", "/api/admin/receipts/audit")).json;
    expect(audit.intact).toBe(true);
  });
});

describe("onboarding flow: tampering and unsafe input are caught", () => {
  const s = testSeat(work, "test-seat-three");
  const signer = localTestSigner(join(work, "tamper"));
  const sink = localSink(join(work, "tamper"));
  let good;

  test("setup", async () => {
    keys = (await req("GET", "/.well-known/receipt-keys.json")).json;
    good = (await onboard({ facts: factsFor("test-seat-three", s), http, signer, sink, receiptKeys: keys })).bundle;
    expect(verifyBundle(good, keys, signer.publicDerB64).valid).toBe(true);
  });

  const mutate = (fn) => { const c = JSON.parse(JSON.stringify(good)); fn(c); return verifyBundle(c, keys, signer.publicDerB64); };
  test("changing who approved it breaks the receipt", () => {
    const v = mutate((c) => { c.receipt.receipt.result.who.approved_by = "mallory"; });
    expect(v.valid).toBe(false);
    expect(v.checks.receipt_hash).toBe(false);
    expect(v.checks.receipt_signature).toBe(false);
  });
  test("changing the issued fingerprint breaks the receipt", () => {
    expect(mutate((c) => { c.receipt.receipt.result.issued.key_fingerprint = "SHA256:" + "f".repeat(64); }).valid).toBe(false);
  });
  test("pointing the anchor at a different head breaks the anchor", () => {
    const v = mutate((c) => { c.anchor.body.head_hash = "e".repeat(64); });
    expect(v.valid).toBe(false);
    expect(v.checks.anchor_signature).toBe(false);
  });
  test("a head that is not this receipt is refused", () => {
    expect(mutate((c) => { c.head.hash = "d".repeat(64); }).checks.head_is_receipt).toBe(false);
  });
  test("an anchor signed by some other key does not verify", () => {
    const other = localTestSigner(join(work, "other"));
    expect(verifyBundle(good, keys, other.publicDerB64).valid).toBe(false);
  });
  test("a bundle carrying private key material is refused", () => {
    expect(mutate((c) => { c.note = "-----BEGIN PRIVATE KEY-----"; }).checks.no_private_material).toBe(false);
  });

  test("private key material in any fact is refused before anything is issued", async () => {
    const before = (await req("GET", "/api/receipts/head")).json;
    const bad = { ...factsFor("test-seat-four", s), inbox: "-----BEGIN PRIVATE KEY-----" };
    await expect(onboard({ facts: bad, http, signer, sink, receiptKeys: keys })).rejects.toMatchObject({ code: "private_material_refused" });
    expect(() => fingerprintOf("-----BEGIN PRIVATE KEY-----\nMC4CAQ==\n-----END PRIVATE KEY-----")).toThrow(FlowError);
    expect((await req("GET", "/api/receipts/head")).json).toEqual(before);
  });
  test("bad facts are named, not guessed", () => {
    const f = factsFor("test-seat-five", s);
    expect(() => checkFacts({ ...f, seat_id: "Bad Id" })).toThrow(/bad_seat_id/);
    expect(() => checkFacts({ ...f, key_fingerprint: "abc" })).toThrow(/bad_fingerprint/);
    expect(() => checkFacts({ ...f, capability_card: "../../etc/passwd" })).toThrow(/bad_capability_card/);
    expect(() => checkFacts({ ...f, approved_by: "" })).toThrow(/bad_approved_by/);
    expect(() => checkFacts({ ...f, approved_at: "not a time" })).toThrow(/bad_approved_at/);
  });

  test("if another receipt lands before the head is read, the flow fails closed and anchors nothing", async () => {
    const t = localTestSigner(join(work, "race")), k = localSink(join(work, "race"));
    let first = true;
    const racy = {
      postJson: http.postJson,
      getJson: async (p) => {
        if (first && p === "/api/receipts/head") { first = false; await admin("POST", "/api/admin/receipts", { body: { kind: "test.other", subject: "x" } }); }
        return http.getJson(p);
      },
    };
    await expect(onboard({ facts: factsFor("test-seat-six", s), http: racy, signer: t, sink: k, receiptKeys: keys, headRetries: 0 })).rejects.toMatchObject({ code: "head_moved" });
    expect(await k.latest()).toBeNull();
  });
});

describe("onboarding flow: the CLI, twice, then the offline verifier CLI", () => {
  const out = join(work, "cli");
  const env = { ...process.env, RUNTIME_URL: BASE, RUNTIME_ADMIN_KEY: ADMIN_KEY };
  const cli = async (file, argv, e = env) => run(process.execPath, [join(kit, file), ...argv], { env: e });
  const results = [];

  for (const id of ["test-seat-cli-one", "test-seat-cli-two"]) {
    test(`onboard.mjs ${id}`, async () => {
      const s = testSeat(work, id);
      const { stdout } = await cli("onboard.mjs", [
        "--seat-id", id, "--seat-kind", "agent", "--approved-by", "dw", "--approved-at", "2026-12-02T18:10:00Z",
        "--pubkey-file", s.pubFile, "--capability-card", `seats/${id}/capability-card.json`, "--inbox", `nats:inbox.${id}`,
        "--card-file", s.cardFile, "--out", out, "--signer", "local-test",
      ]);
      const r = JSON.parse(stdout);
      expect(r.ok).toBe(true);
      expect(r.key_fingerprint).toBe(s.fingerprint);
      expect(r.offline && Object.values(r.offline).every(Boolean)).toBe(true);
      expect(r.online_valid).toBe(true);
      results.push({ id, ...r });
    });
    test(`verify-onboarding.mjs ${id} (no network, no AWS)`, async () => {
      const { stdout } = await cli("verify-onboarding.mjs", [join(out, `onboarding-${id}.json`), join(out, "receipt-keys.json"), join(out, "anchor-public-key.b64")], { PATH: process.env.PATH });
      const v = JSON.parse(stdout);
      expect(v.valid).toBe(true);
      expect(Object.values(v.checks).every(Boolean)).toBe(true);
      expect(v.signer).toBe("local-test");
      if (process.env.EXAMPLES_OUT) appendFileSync(process.env.EXAMPLES_OUT, JSON.stringify({ onboard: results.find((x) => x.id === id), verifier: v }) + "\n");
    });
  }

  test("the CLI refuses to run without the admin key in the environment", async () => {
    await expect(cli("onboard.mjs", ["--seat-id", "x"], { PATH: process.env.PATH })).rejects.toBeTruthy();
  });
  test("no file the flow wrote holds the admin key or any private key", () => {
    for (const id of ["test-seat-cli-one", "test-seat-cli-two"]) {
      const t = readFileSync(join(out, `onboarding-${id}.json`), "utf8");
      expect(t.includes(ADMIN_KEY)).toBe(false);
      expect(t.includes("PRIVATE KEY")).toBe(false);
    }
  });
});
