import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { preflightCli } from "./cli.mjs";

const head = "3d421216fa494555f17019bb634d1083cdec8ee5";
const entry = fileURLToPath(new URL("./cli.mjs", import.meta.url));

test("the reviewed source establishes a blocker, not a passing run", () => {
  const result = spawnSync(process.execPath, [entry, head], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "blocked");
  assert.equal(report.head, head);
  assert.equal(report.evidence, "source-only");
  assert.equal(report.reason, "cli-loopback-has-no-code-mode-projection");
  assert.deepEqual(Object.keys(report.routes), ["claude-cli", "google-gemini-cli", "custom-cli"]);
  assert.equal(report.eligible, false);
  assert.equal(report.proof, false);
  assert.equal(report.config, undefined);
});

test("neither a branch nor a partial or stale SHA may authorize a CLI", () => {
  for (const revision of [
    undefined,
    "HEAD",
    head.slice(0, 12),
    "01cd38ba16174ebbab60514881918d5b0aac1847",
  ]) {
    const report = preflightCli({ head: revision });
    assert.equal(report.status, "unverified");
    assert.equal(report.reason, "exact-head-required");
    assert.equal(report.eligible, false);
    assert.equal(report.proof, false);
  }
});

test("unavailable source does not confirm the blocker or echo paths", () => {
  const report = preflightCli({ head, repoRoot: entry });
  assert.deepEqual(report, {
    status: "unverified",
    gate: "revision",
    reason: "source-unavailable",
    eligible: false,
    proof: false,
    evidence: "source-only",
  });
});

test("reject purported launch options and never echo caller text", () => {
  const report = preflightCli({ head, command: "untrusted-input" });
  assert.equal(report.reason, "invalid-options");
  assert.equal(report.eligible, false);
  const result = spawnSync(process.execPath, [entry, head, "untrusted-input"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).reason, "exact-head-required");
  assert.ok(!result.stdout.includes("untrusted-input"));
});
