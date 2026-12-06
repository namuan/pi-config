import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FixtureJiraAdapter } from "../src/jira.ts";
import { runCommand } from "../src/process.ts";
import { createPipeline } from "../src/pipeline.ts";
import { runWorkflow } from "../src/orchestrator.ts";
import type { PiRunner, PiRunMode } from "../src/pi-runner.ts";

const jira = { key: "PROJ-123", self: "https://jira.example.com/rest/api/3/issue/PROJ-123", fields: { summary: "Add export", description: "Export selected records" } };
const precap = { schemaVersion: 1, verdict: "READY_FOR_IMPLEMENTATION", objective: "Export selected records", criteria: [{ id: "AC-01", requirement: "Export every selected record", source: "Jira", mandatory: true }], questions: [], assumptions: [], sourceFindings: [], risks: [] };
const plan = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Implement selected record export", steps: [{ id: "STEP-01", description: "Update export logic and tests", areas: ["src/export.js", "test/export.test.js"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Test", scenario: "Multiple selected records", expected: "All records are exported", environment: "Fixtures" }], qualityCommands: [], risks: [], blockers: [] };
const implementation = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export all selected records", unresolvedBlockers: [], planDeviations: [], verificationNotes: ["implementation reasoning that must not reach verifier"], testsAddedOrUpdated: ["test/export.test.js"] };

class VerificationPi implements PiRunner {
  private readOnlyCount = 0;
  readonly modes: PiRunMode[] = [];
  readonly prompts: string[] = [];
  private readonly edit: (cwd: string) => Promise<void>;
  private readonly omitCriteria: boolean;

  constructor(edit: (cwd: string) => Promise<void>, omitCriteria = false) {
    this.edit = edit;
    this.omitCriteria = omitCriteria;
  }

  async run(prompt: string, cwd: string, mode: PiRunMode = "read-only"): Promise<string> {
    this.modes.push(mode);
    this.prompts.push(prompt);
    if (mode === "implementation") {
      await this.edit(cwd);
      return JSON.stringify(implementation);
    }
    if (this.readOnlyCount++ === 0) return JSON.stringify(precap);
    if (this.readOnlyCount === 2) return JSON.stringify(plan);
    const candidateSha = (await runCommand("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    const criteria = [{ criterionId: "AC-01", status: "VERIFIED", evidence: [{ kind: "quality-test", evidenceId: "quality-command-log", description: "The fixture test asserts every selected record is returned", observedResult: "The frozen npm test gate passed with one registered test", limitations: "No live API or browser environment was available" }] }];
    return JSON.stringify({ schemaVersion: 1, verdict: "READY_FOR_HUMAN_REVIEW", candidateSha, criteria: this.omitCriteria ? [] : criteria, findings: [], residualRisks: ["Live API behavior was not exercised"], humanReviewFocus: ["Confirm export behavior against production pagination"] });
  }
}

async function temporaryDirectory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-verification-"));
}

async function makeRepository(directory: string) {
  const repositoryPath = path.join(directory, "repo");
  const remotePath = path.join(directory, "remote.git");
  await runCommand("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.email", "test@example.com"]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.name", "Workflow Test"]);
  await fs.mkdir(path.join(repositoryPath, "src"));
  await fs.mkdir(path.join(repositoryPath, "test"));
  await fs.writeFile(path.join(repositoryPath, "src", "export.js"), "export function exportRecords(records) { return records.slice(0, 1); }\n");
  await fs.writeFile(path.join(repositoryPath, "test", "export.test.js"), "import test from 'node:test';\ntest('baseline test', () => {});\n");
  await fs.writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "verification-fixture", version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  await runCommand("git", ["-C", repositoryPath, "add", "."]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  await runCommand("git", ["clone", "--quiet", "--bare", repositoryPath, remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
  return { repository: { path: repositoryPath, remote: remotePath, baseBranch: "main", baseSha, repoId: "verification-test-repo" }, baseSha };
}

function workflowInput(storagePath: string) {
  return { storagePath, repoId: "verification-test-repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "verify" as const };
}

function makeVerifier(omitCriteria = false) {
  return new VerificationPi(async (cwd) => {
    await fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n");
    await fs.writeFile(path.join(cwd, "test", "export.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { exportRecords } from '../src/export.js';\ntest('exports every selected record', () => assert.deepEqual(exportRecords(['a', 'b']), ['a', 'b']));\n");
  }, omitCriteria);
}

test("Verify starts a fresh read-only session on the exact candidate and requires full criterion coverage", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository, baseSha } = await makeRepository(directory);
  const pi = makeVerifier();
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stoppedAt, undefined);
  assert.deepEqual(pi.modes, ["read-only", "read-only", "implementation", "read-only"]);
  assert.doesNotMatch(pi.prompts[3], /implementation reasoning that must not reach verifier|verificationNotes|testsAddedOrUpdated/);
  const quality = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality.json"), "utf8"));
  const verification = JSON.parse(await fs.readFile(path.join(outcome.directory, "verify.json"), "utf8"));
  assert.equal(verification.status, "PASS");
  assert.equal(verification.candidateSha, quality.candidateSha);
  assert.equal(verification.checks.find((check: { id: string }) => check.id === "verify-AC-01").status, "PASS");
  const context = JSON.parse(await fs.readFile(path.join(outcome.directory, "verification-context.json"), "utf8"));
  assert.equal(context.candidate.candidateSha, quality.candidateSha);
  assert.equal(context.plan.scope, plan.scope);
  assert.equal((await runCommand("git", ["-C", repository.path, "rev-parse", "HEAD"])).stdout.trim(), baseSha);
  assert.doesNotMatch((await runCommand("git", ["-C", repository.path, "worktree", "list", "--porcelain"])).stdout, /verification-worktree|quality-worktree/);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Verify rejects an otherwise-ready report that omits a frozen criterion", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeRepository(directory);
  const pi = makeVerifier(true);
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 60);
  assert.equal(outcome.stoppedAt, "verify");
  const failure = JSON.parse(await fs.readFile(path.join(outcome.directory, "failure.json"), "utf8"));
  assert.match(failure.message, /every frozen acceptance criterion/);
  assert.doesNotMatch((await runCommand("git", ["-C", repository.path, "worktree", "list", "--porcelain"])).stdout, /verification-worktree|quality-worktree/);
  await fs.rm(directory, { recursive: true, force: true });
});
