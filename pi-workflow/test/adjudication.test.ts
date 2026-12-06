import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { recordAdjudication } from "../src/adjudication.ts";
import { buildEvaluationReport } from "../src/evaluation.ts";

const repoId = "repo-fixture";
const jiraKey = "PROJ-123";
const runId = "run-fixture";

const adjudication = {
  schemaVersion: 1,
  adjudicator: "reviewer@example.test",
  accepted: true,
  postVerificationDefects: [
    { id: "BUG-1", shouldHaveBeenCaught: true, evidence: ["incident-42", "test-failure"] },
    { id: "BUG-2", shouldHaveBeenCaught: false, evidence: ["incident-43"] },
  ],
  blockingFindings: [{ id: "VERIFY-7", falsePositive: true, evidence: ["review-note-3"] }],
  humanIntervention: { correctiveCodeChanges: true, activeMinutes: 25, evidence: ["commit-comparison", "review-log"] },
  lessons: ["Add a boundary test for empty filters"],
};

test("human adjudication is validated, append-only, idempotent, and feeds evaluation metrics", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-adjudication-"));
  const directory = path.join(storagePath, repoId, jiraKey, runId);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({ repoId, jiraKey, runId, stages: { verify: "PASS", publish: "PASS" } }));
  await fs.writeFile(path.join(directory, "outcome.json"), JSON.stringify({ runId, exitCode: 0 }));
  await fs.writeFile(path.join(directory, "recap.json"), JSON.stringify({ pullRequest: { state: "MERGED" } }));
  const first = await recordAdjudication({ storagePath, repoId, jiraKey, runId, value: adjudication });
  const repeated = await recordAdjudication({ storagePath, repoId, jiraKey, runId, value: adjudication });
  assert.deepEqual({ sequence: first.sequence, unchanged: first.unchanged }, { sequence: 1, unchanged: false });
  assert.deepEqual({ sequence: repeated.sequence, unchanged: repeated.unchanged }, { sequence: 1, unchanged: true });
  const amended = await recordAdjudication({ storagePath, repoId, jiraKey, runId, value: { ...adjudication, lessons: [...adjudication.lessons, "Add an integration fixture"] } });
  assert.equal(amended.sequence, 2);
  const events = (await fs.readFile(first.path, "utf8")).trim().split("\n");
  assert.equal(events.length, 2);
  const report = await buildEvaluationReport(storagePath, repoId);
  assert.deepEqual(report.defectEscapeRate, { numerator: 1, denominator: 2, rate: 0.5, status: "adjudicated", reason: "Only explicitly adjudicated post-verification defects are counted." });
  assert.equal(report.falseBlockingRate.rate, 1);
  assert.equal(report.humanIntervention.correctiveCodeChangeRuns, 1);
  assert.equal(report.humanIntervention.activeMinutes, 25);
  assert.equal(report.firstPassAutonomy.rate, 0);
  assert.equal(report.firstPassAutonomy.pendingOutcomes, 0);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("adjudication rejects unsupported or unaudited decisions", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-adjudication-invalid-"));
  const directory = path.join(storagePath, repoId, jiraKey, runId);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({ repoId, jiraKey, runId }));
  await assert.rejects(recordAdjudication({ storagePath, repoId, jiraKey, runId, value: { ...adjudication, postVerificationDefects: [{ id: "BUG-1", shouldHaveBeenCaught: true, evidence: [] }] } }), /requires an ID, a catchability decision, and evidence/);
  await assert.rejects(recordAdjudication({ storagePath, repoId, jiraKey: "OTHER-1", runId, value: adjudication }), /manifest\.json/);
  await fs.rm(storagePath, { recursive: true, force: true });
});
