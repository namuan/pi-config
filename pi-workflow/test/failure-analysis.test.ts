import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { analyzeFailure } from "../src/failure-analysis.ts";
import type { RunIdentity } from "../src/storage.ts";

async function setup(): Promise<{ root: string; identity: RunIdentity }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-failure-analysis-"));
  const identity: RunIdentity = { runId: "PROJ-123-20250101-a1b2c3d4", jiraKey: "PROJ-123", repoId: "repo", directory: root, lockPath: path.join(root, ".run.lock") };
  await fs.writeFile(path.join(root, "failure.json"), JSON.stringify({ stage: "quality", status: "FAIL", message: "Authorization: Bearer github_pat_123456789012345678901234" }));
  await fs.writeFile(path.join(root, "quality.json"), JSON.stringify({ status: "FAIL", summary: "Tests failed", stderr: "password=super-secret" }));
  await fs.writeFile(path.join(root, ".env.local"), "API_KEY=must-not-be-read");
  return { root, identity };
}

function response(identity: RunIdentity) {
  return JSON.stringify({
    schemaVersion: 1,
    analysisStatus: "ANALYZED",
    runId: identity.runId,
    jiraKey: identity.jiraKey,
    stage: "quality",
    status: "FAIL",
    reason: "The test gate failed.",
    expected: "All frozen test gates pass.",
    actual: "One assertion failed.",
    evidence: [{ artifact: "quality.json", observation: "One assertion failed." }],
    likelyRootCause: "The implementation changed a boundary condition.",
    confidence: "medium",
    blockingQuestions: [],
    proposals: [{ target: "implementation", recommendedChange: "Add a boundary-case test.", why: "The failure is reproducible at the lower boundary.", validation: "Run the frozen test gate.", approvalRequired: false }],
    ownerTarget: "Implementation",
    transientFailure: "unlikely",
    limitations: ["No live service was available."],
  });
}

test("failure analysis uses a fresh read-only report, bounded artifacts, and redacted evidence", async () => {
  const { root, identity } = await setup();
  let observedPrompt = "";
  let observedMode = "";
  const pi = { run: async (prompt: string, cwd: string, mode: string) => { observedPrompt = prompt; observedMode = mode; assert.equal(cwd, root); return response(identity); } } as never;
  const diagnosis = await analyzeFailure({ identity, stage: "quality", status: "FAIL", failure: new Error("test failure"), pi, cwd: root });
  assert.equal(diagnosis.analysisStatus, "ANALYZED");
  assert.equal(observedMode, "read-only");
  assert.match(observedPrompt, /\[REDACTED\]/);
  assert.doesNotMatch(observedPrompt, /github_pat_|super-secret|must-not-be-read/);
  assert.equal(diagnosis.proposals.length, 1);
  await fs.rm(root, { recursive: true, force: true });
});

test("invalid or unavailable diagnosis produces a uniform fallback without changing the stage result", async () => {
  const { root, identity } = await setup();
  const pi = { run: async () => "not json" } as never;
  const diagnosis = await analyzeFailure({ identity, stage: "quality", status: "FAIL", failure: new Error("original test failure"), pi, cwd: root });
  assert.equal(diagnosis.analysisStatus, "UNAVAILABLE");
  assert.equal(diagnosis.status, "FAIL");
  assert.match(diagnosis.actual, /original test failure/);
  assert.match(diagnosis.evidence[0].observation, /\[REDACTED\]/);
  await fs.rm(root, { recursive: true, force: true });
});
