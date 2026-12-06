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
const plan = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Implement selected record export", steps: [{ id: "STEP-01", description: "Update export logic and tests", areas: ["src/export.ts", "test/export.test.js"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Test", scenario: "Multiple selected records", expected: "All records are exported", environment: "Fixtures" }], qualityCommands: [], risks: [], blockers: [] };
const implemented = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export all selected records", unresolvedBlockers: [], planDeviations: [], verificationNotes: ["Added coverage for multiple records"], testsAddedOrUpdated: ["test/export.test.js"] };

class QualityPi implements PiRunner {
  private responseIndex = 0;
  private readonly responses: string[];
  private readonly edit: (cwd: string) => Promise<void>;

  constructor(responses: string[], edit: (cwd: string) => Promise<void>) {
    this.responses = responses;
    this.edit = edit;
  }

  async run(_prompt: string, cwd: string, mode: PiRunMode = "read-only"): Promise<string> {
    if (mode === "implementation") await this.edit(cwd);
    return this.responses[this.responseIndex++];
  }
}

async function temporaryDirectory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-quality-"));
}

async function makeNpmRepository(directory: string, testContents = "import test from 'node:test';\ntest('baseline test', () => {});\n") {
  const repositoryPath = path.join(directory, "repo");
  const remotePath = path.join(directory, "remote.git");
  await runCommand("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.email", "test@example.com"]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.name", "Workflow Test"]);
  await fs.mkdir(path.join(repositoryPath, "src"));
  await fs.mkdir(path.join(repositoryPath, "test"));
  await fs.writeFile(path.join(repositoryPath, "src", "export.js"), "export function exportRecords(records) { return records.slice(0, 1); }\n");
  await fs.writeFile(path.join(repositoryPath, "test", "export.test.js"), testContents);
  await fs.writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "quality-fixture", version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  await runCommand("git", ["-C", repositoryPath, "add", "."]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  await runCommand("git", ["clone", "--quiet", "--bare", repositoryPath, remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
  return { repository: { path: repositoryPath, remote: remotePath, baseBranch: "main", baseSha, repoId: "quality-test-repo" }, baseSha };
}

function makePi(edit: (cwd: string) => Promise<void>, plannedCommands: Array<{ id: string; argv: string[]; reason: string }> = []) {
  return new QualityPi([JSON.stringify(precap), JSON.stringify({ ...plan, qualityCommands: plannedCommands }), JSON.stringify(implemented)], edit);
}

function workflowInput(storagePath: string) {
  return { storagePath, repoId: "quality-test-repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "quality" as const };
}

test("Quality runs the frozen baseline test script against the exact candidate in a fresh worktree", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository, baseSha } = await makeNpmRepository(directory);
  const pi = makePi(async (cwd) => {
    await fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n");
    await fs.writeFile(path.join(cwd, "test", "export.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { exportRecords } from '../src/export.js';\ntest('exports every selected record', () => assert.deepEqual(exportRecords(['a', 'b']), ['a', 'b']));\n");
  });
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 0);
  const quality = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality.json"), "utf8"));
  assert.equal(quality.status, "PASS");
  assert.equal(quality.baseSha, baseSha);
  assert.match(quality.candidateSha, /^[a-f0-9]{40}$/);
  assert.equal(quality.checks.find((check: { id: string }) => check.id === "quality-test").status, "PASS");
  const commandLog = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality-commands.json"), "utf8"));
  assert.equal(commandLog.commands[0].argv.join(" "), "npm run test");
  assert.equal(commandLog.commands[0].testCount, 1);
  assert.ok(commandLog.commands[0].stdout.includes("tests 1"));
  assert.equal((await runCommand("git", ["-C", repository.path, "rev-parse", "HEAD"])).stdout.trim(), baseSha);
  assert.doesNotMatch((await runCommand("git", ["-C", repository.path, "worktree", "list", "--porcelain"])).stdout, /quality-worktree|\/worktree\n/);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Quality blocks candidate changes to baseline test scripts", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeNpmRepository(directory);
  const pi = makePi(async (cwd) => {
    const manifest = JSON.parse(await fs.readFile(path.join(cwd, "package.json"), "utf8"));
    manifest.scripts.test = "node -e \"process.exit(0)\"";
    await fs.writeFile(path.join(cwd, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    await fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n");
  });
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 50);
  assert.equal(outcome.stoppedAt, "quality");
  const quality = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality.json"), "utf8"));
  assert.equal(quality.status, "BLOCKED");
  assert.equal(quality.checks[0].status, "UNVERIFIED");
  assert.match(quality.checks[0].reason, /changed package scripts/);
  const commandLog = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality-commands.json"), "utf8"));
  assert.deepEqual(commandLog.commands, []);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Quality blocks planned commands outside the trusted baseline npm gates", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeNpmRepository(directory);
  const pi = makePi(async (cwd) => fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n"), [{ id: "integration-check", argv: ["node", "scripts/integration.js"], reason: "Integration test" }]);
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 50);
  const quality = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality.json"), "utf8"));
  assert.equal(quality.status, "BLOCKED");
  assert.match(quality.checks[0].reason, /not covered by a recognized baseline npm gate/);
  const commandLog = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality-commands.json"), "utf8"));
  assert.deepEqual(commandLog.commands, []);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Quality fails when the test runner reports zero executed tests", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeNpmRepository(directory, "");
  const pi = makePi(async (cwd) => fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n"));
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 50, await fs.readFile(path.join(outcome.directory, "quality-commands.json"), "utf8"));
  const quality = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality.json"), "utf8"));
  assert.equal(quality.status, "FAIL");
  const testCheck = quality.checks.find((check: { id: string }) => check.id === "quality-test");
  assert.equal(testCheck.status, "FAIL");
  assert.match(testCheck.reason, /No test registrations found/);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Quality fails when the test command exits unsuccessfully", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeNpmRepository(directory, "import test from 'node:test';\ntest('baseline failure', () => { throw new Error('expected failure'); });\n");
  const pi = makePi(async (cwd) => fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n"));
  const outcome = await runWorkflow(workflowInput(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 50);
  const quality = JSON.parse(await fs.readFile(path.join(outcome.directory, "quality.json"), "utf8"));
  assert.equal(quality.status, "FAIL");
  assert.equal(quality.checks.find((check: { id: string }) => check.id === "quality-test").status, "FAIL");
  await fs.rm(directory, { recursive: true, force: true });
});
