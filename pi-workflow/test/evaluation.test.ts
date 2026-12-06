import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildEvaluationReport, writeEvaluationReport } from "../src/evaluation.ts";

const repoId = "repo-fixture";

async function makeRun(root: string, input: { jiraKey: string; runId: string; exitCode: number; stages: Record<string, string>; recapState?: string }) {
  const directory = path.join(root, repoId, input.jiraKey, input.runId);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({ runId: input.runId, jiraKey: input.jiraKey, repoId, stages: input.stages }));
  await fs.writeFile(path.join(directory, "outcome.json"), JSON.stringify({ runId: input.runId, exitCode: input.exitCode }));
  for (const [stage, status] of Object.entries(input.stages)) {
    if (status === "NOT_RUN") continue;
    await fs.writeFile(path.join(directory, `${stage}.json`), JSON.stringify({ status, startedAt: "2025-01-01T00:00:00.000Z", endedAt: "2025-01-01T00:00:02.000Z", checks: stage === "verify" ? [{ id: "verify-AC-01", mandatory: true, status: "PASS" }, { id: "verify-AC-02", mandatory: true, status: "UNVERIFIED" }] : [] }));
  }
  if (input.recapState) await fs.writeFile(path.join(directory, "recap.json"), JSON.stringify({ pullRequest: { state: input.recapState }, codeChangeMetrics: { agentProducedChanges: { additions: 10, deletions: 2 }, postAgentNetChurn: { additions: 2, deletions: 3, filesWithoutPatch: 1 } } }));
  return directory;
}

test("evaluation aggregates stage pass rates, durations, acceptance evidence, and pending outcomes without guessing unknowns", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-evaluation-"));
  await makeRun(storagePath, { jiraKey: "PROJ-123", runId: "run-merged", exitCode: 0, stages: { initialise: "PASS", precap: "PASS", plan: "PASS", implement: "PASS", quality: "PASS", verify: "PASS", publish: "PASS" }, recapState: "MERGED" });
  await makeRun(storagePath, { jiraKey: "PROJ-124", runId: "run-pending", exitCode: 0, stages: { initialise: "PASS", precap: "PASS", plan: "PASS", implement: "PASS", quality: "PASS", verify: "PASS", publish: "PASS" } });
  await makeRun(storagePath, { jiraKey: "PROJ-125", runId: "run-failed", exitCode: 50, stages: { initialise: "PASS", precap: "PASS", plan: "PASS", implement: "PASS", quality: "FAIL", verify: "NOT_RUN", publish: "NOT_RUN" } });
  const report = await buildEvaluationReport(storagePath, repoId);
  assert.equal(report.runs.total, 3);
  assert.equal(report.runs.merged, 1);
  assert.equal(report.runs.pendingRecap, 1);
  assert.equal(report.runs.failed, 1);
  assert.deepEqual({ failed: report.failureDiagnostics.failedRuns, analyzed: report.failureDiagnostics.analyzed, fallback: report.failureDiagnostics.fallback, missing: report.failureDiagnostics.missing, failedAtQuality: report.failureDiagnostics.byStage.quality.failed }, { failed: 1, analyzed: 0, fallback: 0, missing: 1, failedAtQuality: 1 });
  assert.equal(report.stages.quality.executed, 3);
  assert.equal(report.stages.quality.passed, 2);
  assert.equal(report.stages.quality.passRate, 2 / 3);
  assert.equal(report.stages.quality.meanDurationMs, 2000);
  assert.equal(report.acceptanceCoverage.passedMandatoryChecks, 2);
  assert.equal(report.acceptanceCoverage.totalMandatoryChecks, 4);
  assert.deepEqual(report.codeChangeChurn, { observedRuns: 1, agentChangedLines: 12, postAgentNetChangedLines: 5, filesWithoutPatch: 1, reworkRatio: 5 / 12 });
  assert.deepEqual({ numerator: report.firstPassAutonomy.numerator, denominator: report.firstPassAutonomy.denominator, pending: report.firstPassAutonomy.pendingOutcomes, status: report.firstPassAutonomy.status }, { numerator: 0, denominator: 3, pending: 2, status: "partially-adjudicated" });
  assert.equal(report.defectEscapeRate.numerator, null);
  const written = await writeEvaluationReport(storagePath, repoId);
  const repeated = await writeEvaluationReport(storagePath, repoId);
  assert.equal(written.recorded, true);
  assert.equal(repeated.recorded, false);
  assert.equal(JSON.parse(await fs.readFile(written.path, "utf8")).runs.total, 3);
  const history = await fs.readFile(path.join(storagePath, repoId, "metrics", "runs.jsonl"), "utf8");
  assert.equal(history.trim().split("\n").length, 1);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("empty evaluation has explicit null rates rather than zero success", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-evaluation-empty-"));
  const report = await buildEvaluationReport(storagePath, repoId);
  assert.equal(report.runs.total, 0);
  assert.equal(report.stages.publish.passRate, null);
  assert.equal(report.acceptanceCoverage.rate, null);
  assert.equal(report.firstPassAutonomy.denominator, null);
  await fs.rm(storagePath, { recursive: true, force: true });
});
