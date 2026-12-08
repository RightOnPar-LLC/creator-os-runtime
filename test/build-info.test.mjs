// /health's commit field (DevDesk #271): which commit a build came from, or null. Plain node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildCommit } from "../src/build-info.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const SHA = "a".repeat(40);

test("a plain checkout names no commit: null, never a placeholder", () => {
  assert.equal(buildCommit({}), null);
  assert.equal(buildCommit(), null);
});

test("Railway's commit is used only when it is a full 40-hex sha", () => {
  assert.equal(buildCommit({ RAILWAY_GIT_COMMIT_SHA: SHA }), SHA);
  assert.equal(buildCommit({ RAILWAY_GIT_COMMIT_SHA: ` ${SHA.toUpperCase()}\n` }), SHA);
  for (const bad of ["abc1234", "z".repeat(40), SHA + "0", "", "$Format:%H$"])
    assert.equal(buildCommit({ RAILWAY_GIT_COMMIT_SHA: bad }), null, bad);
});

test("git archive (the box deploy's build source) writes the archived commit into the build", async () => {
  const head = git("rev-parse", "HEAD");
  const out = mkdtempSync(join(tmpdir(), "build-info-"));
  try {
    // deploy/box/deploy.sh: git archive "$SHA" | tar -x  — the same path, one file.
    execFileSync("sh", ["-c", `git archive HEAD src/build-info.js | tar -x -C "${out}"`], { cwd: root });
    const archived = await import(pathToFileURL(join(out, "src", "build-info.js")).href);
    assert.equal(archived.buildCommit({}), head);
    // An archived build names its own commit even if Railway's variable disagrees.
    assert.equal(archived.buildCommit({ RAILWAY_GIT_COMMIT_SHA: SHA }), head);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
