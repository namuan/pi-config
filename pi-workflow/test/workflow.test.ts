import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseJiraUrl } from "../src/config.ts";
import { stages, type Stage, type StageResult, validateStageResult } from "../src/contracts.ts";
import { CleanupFailure } from "../src/cleanup.ts";
import { exitCodes, runWorkflow } from "../src/orchestrator.ts";

function result(runId: string, stage: Stage, status: StageResult["status"] = "PASS"): StageResult {
  const now = new Date().toISOString();
  return { schemaVersion: 1, runId, jiraKey: "PROJ-123", stage, status, summary: `${stage} ${status}`, startedAt: now, endedAt: now, checks: [], findings: [], improvements: [], evidence: [], artifacts: [] };
}

async function temporaryDirectory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-test-"));
}

test("Jira URL validation accepts any HTTPS Jira host and rejects unsafe URLs", () => {
  assert.deepEqual(parseJiraUrl("https://jira.example.com/browse/PROJ-123"), { jiraKey: "PROJ-123", host: "jira.example.com" });
  for (const url of ["http://jira.example.com/browse/PROJ-123", "https://jira.example.com/browse/PROJ-123?x=1", "https://user@jira.example.com/browse/PROJ-123"]) {
    assert.throws(() => parseJiraUrl(url));
  }
});

test("stage contracts reject identity mismatch and failed mandatory checks", () => {
  assert.throws(() => validateStageResult(result("wrong", "precap"), { runId: "run", jiraKey: "PROJ-123", stage: "precap" }));
  const invalid = result("run", "precap");
  invalid.checks.push({ id: "ready", description: "Readiness", mandatory: true, status: "UNVERIFIED", evidenceIds: [] });
  assert.throws(() => validateStageResult(invalid, { runId: "run", jiraKey: "PROJ-123", stage: "precap" }));
});

test("workflow stops on first non-pass, records later stages as not run, and releases lock", async () => {
  const storagePath = await temporaryDirectory();
  const called: Stage[] = [];
  const outcome = await runWorkflow({ storagePath, repoId: "repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "plan" }, {
    execute: async (stage, identity) => { called.push(stage); return result(identity.runId, stage, stage === "plan" ? "BLOCKED" : "PASS"); },
  });
  assert.deepEqual(called, ["initialise", "precap", "plan"]);
  assert.equal(outcome.exitCode, exitCodes.plan);
  const manifest = JSON.parse(await fs.readFile(path.join(outcome.directory, "manifest.json"), "utf8"));
  assert.equal(manifest.stages.verify, "NOT_RUN");
  assert.equal(JSON.parse(await fs.readFile(path.join(outcome.directory, "plan.json"), "utf8")).status, "BLOCKED");
  await assert.rejects(fs.access(path.join(path.dirname(outcome.directory), ".run.lock")));
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("cleanup failure stops an otherwise successful workflow and preserves quarantine details", async () => {
  const storagePath = await temporaryDirectory();
  const outcome = await runWorkflow({ storagePath, repoId: "repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "plan" }, {
    execute: async (stage, identity) => result(identity.runId, stage),
    cleanup: async (identity) => { throw new CleanupFailure([{ resource: "implementation-worktree", path: path.join(identity.directory, "worktree"), preservedPath: path.join(identity.directory, "worktree"), message: "worktree is busy" }]); },
  });
  assert.equal(outcome.exitCode, 90);
  assert.equal(outcome.stoppedAt, "cleanup");
  const manifest = JSON.parse(await fs.readFile(path.join(outcome.directory, "manifest.json"), "utf8"));
  assert.equal(manifest.cleanupStatus, "ERROR");
  const report = JSON.parse(await fs.readFile(path.join(outcome.directory, "outcome.json"), "utf8"));
  assert.equal(report.workflowStatus, "STOPPED");
  assert.equal(report.stoppedAt, "cleanup");
  const cleanupFailure = JSON.parse(await fs.readFile(path.join(outcome.directory, "cleanup-failure.json"), "utf8"));
  assert.equal(cleanupFailure.failures[0].preservedPath, path.join(outcome.directory, "worktree"));
  await assert.rejects(fs.access(path.join(outcome.directory, "failure.json")));
  await assert.rejects(fs.access(path.join(path.dirname(outcome.directory), ".run.lock")));
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("cleanup failure does not replace an earlier stage failure or exit code", async () => {
  const storagePath = await temporaryDirectory();
  const outcome = await runWorkflow({ storagePath, repoId: "repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "plan" }, {
    execute: async (stage, identity) => result(identity.runId, stage, stage === "plan" ? "BLOCKED" : "PASS"),
    cleanup: async () => { throw new CleanupFailure([{ resource: "verification-worktree", message: "busy" }]); },
  });
  assert.equal(outcome.exitCode, exitCodes.plan);
  assert.equal(outcome.stoppedAt, "plan");
  assert.equal(JSON.parse(await fs.readFile(path.join(outcome.directory, "failure.json"), "utf8")).stage, "plan");
  assert.equal(JSON.parse(await fs.readFile(path.join(outcome.directory, "manifest.json"), "utf8")).cleanupStatus, "ERROR");
  assert.equal(JSON.parse(await fs.readFile(path.join(outcome.directory, "outcome.json"), "utf8")).workflowStatus, "STOPPED");
  assert.equal(JSON.parse(await fs.readFile(path.join(outcome.directory, "cleanup-failure.json"), "utf8")).failures[0].resource, "verification-worktree");
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("workflow preserves an invalid agent result and never runs later stages", async () => {
  const storagePath = await temporaryDirectory();
  let diagnoseCalls = 0;
  const outcome = await runWorkflow({ storagePath, repoId: "repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "plan" }, {
    execute: async (stage, identity) => stage === "initialise" ? result("wrong-id", stage) : result(identity.runId, stage),
    diagnose: async () => { diagnoseCalls++; throw new Error("diagnoser unavailable"); },
  });
  assert.equal(outcome.exitCode, exitCodes.initialise);
  assert.equal(outcome.stoppedAt, "initialise");
  assert.equal(diagnoseCalls, 1);
  assert.match(await fs.readFile(path.join(outcome.directory, "failure.json"), "utf8"), /does not match/);
  const diagnosis = JSON.parse(await fs.readFile(path.join(outcome.directory, "diagnosis.json"), "utf8"));
  assert.equal(diagnosis.analysisStatus, "UNAVAILABLE");
  assert.match(diagnosis.likelyRootCause, /original stage failure remains authoritative/);
  assert.match(diagnosis.actual, /does not match/);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("all stage IDs have explicit failure exit codes", () => {
  assert.deepEqual(Object.keys(exitCodes), [...stages]);
});
