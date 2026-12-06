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
const plan = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Implement selected record export", steps: [{ id: "STEP-01", description: "Update export logic and tests", areas: ["src/export.ts", "test/export.test.ts"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Test", scenario: "Multiple selected records", expected: "All records are exported", environment: "Fixtures" }], qualityCommands: [], risks: [], blockers: [] };
const implemented = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export all selected records", unresolvedBlockers: [], planDeviations: [], verificationNotes: ["Added coverage for multiple records"], testsAddedOrUpdated: ["test/export.test.ts"] };

async function temporaryDirectory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-implementation-"));
}

async function makeRepository(directory: string) {
  const repositoryPath = path.join(directory, "repo");
  const remotePath = path.join(directory, "remote.git");
  await runCommand("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.email", "test@example.com"]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.name", "Workflow Test"]);
  await fs.mkdir(path.join(repositoryPath, "src"));
  await fs.writeFile(path.join(repositoryPath, "src", "export.ts"), "export function exportRecords(records: string[]) { return records.slice(0, 1); }\n");
  await runCommand("git", ["-C", repositoryPath, "add", "."]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  await runCommand("git", ["clone", "--quiet", "--bare", repositoryPath, remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
  return { repository: { path: repositoryPath, remote: remotePath, baseBranch: "main", baseSha, repoId: "test-repo" }, baseSha };
}

class ImplementationPi implements PiRunner {
  private responseIndex = 0;
  private readonly responses: string[];
  private readonly edit?: (cwd: string) => Promise<void>;

  constructor(responses: string[], edit?: (cwd: string) => Promise<void>) {
    this.responses = responses;
    this.edit = edit;
  }
  async run(_prompt: string, cwd: string, mode: PiRunMode = "read-only"): Promise<string> {
    if (mode === "implementation" && this.edit) await this.edit(cwd);
    return this.responses[this.responseIndex++];
  }
}

function input(storagePath: string) {
  return { storagePath, repoId: "test-repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "implement" as const };
}

test("Implementation captures a verified candidate bundle without changing the developer checkout", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository, baseSha } = await makeRepository(directory);
  const pi = new ImplementationPi([JSON.stringify(precap), JSON.stringify(plan), JSON.stringify(implemented)], async (cwd) => {
    await fs.writeFile(path.join(cwd, "src", "export.ts"), "export function exportRecords(records: string[]) { return [...records]; }\n");
    await fs.mkdir(path.join(cwd, "test"));
    await fs.writeFile(path.join(cwd, "test", "export.test.ts"), "assert.deepEqual(exportRecords(['a', 'b']), ['a', 'b']);\n");
  });
  const outcome = await runWorkflow(input(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 0);
  const result = JSON.parse(await fs.readFile(path.join(outcome.directory, "implement.json"), "utf8"));
  assert.equal(result.status, "PASS");
  assert.equal(result.baseSha, baseSha);
  assert.match(result.candidateSha, /^[a-f0-9]{40}$/);
  assert.ok(result.evidence.some((item: { id: string }) => item.id === "candidate-bundle"));
  assert.ok((await fs.readFile(path.join(outcome.directory, "implementation.patch"), "utf8")).includes("return [...records]"));
  assert.ok((await fs.stat(path.join(outcome.directory, "candidate.bundle"))).size > 0);
  assert.ok((await runCommand("git", ["-C", repository.path, "show", `${result.candidateSha}:src/export.ts`])).stdout.includes("return [...records]"));
  assert.equal((await runCommand("git", ["-C", repository.path, "rev-parse", "HEAD"])).stdout.trim(), baseSha);
  assert.equal((await runCommand("git", ["-C", repository.path, "status", "--porcelain"])).stdout, "");
  assert.doesNotMatch((await runCommand("git", ["-C", repository.path, "worktree", "list", "--porcelain"])).stdout, /\/worktree\n/);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Implementation blocks plan deviations and preserves the diff without a candidate", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeRepository(directory);
  const deviated = { ...implemented, planDeviations: [{ stepId: "STEP-01", reason: "Required API behavior was unavailable" }] };
  const pi = new ImplementationPi([JSON.stringify(precap), JSON.stringify(plan), JSON.stringify(deviated)], async (cwd) => {
    await fs.writeFile(path.join(cwd, "src", "export.ts"), "export function exportRecords(records: string[]) { return [...records]; }\n");
  });
  const outcome = await runWorkflow(input(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 40);
  assert.equal(outcome.stoppedAt, "implement");
  const result = JSON.parse(await fs.readFile(path.join(outcome.directory, "implement.json"), "utf8"));
  assert.equal(result.status, "BLOCKED");
  assert.match(result.findings[0].description, /Required API behavior/);
  assert.ok((await fs.readFile(path.join(outcome.directory, "implementation.patch"), "utf8")).includes("return [...records]"));
  await assert.rejects(fs.access(path.join(outcome.directory, "candidate.bundle")));
  await fs.rm(directory, { recursive: true, force: true });
});

test("Implementation rejects sensitive paths without archiving their contents", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository } = await makeRepository(directory);
  const pi = new ImplementationPi([JSON.stringify(precap), JSON.stringify(plan), JSON.stringify(implemented)], async (cwd) => {
    await fs.writeFile(path.join(cwd, ".env.local"), "PRIVATE_TOKEN=do-not-copy\n");
  });
  const outcome = await runWorkflow(input(storagePath), createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository }));
  assert.equal(outcome.exitCode, 40);
  const failure = await fs.readFile(path.join(outcome.directory, "failure.json"), "utf8");
  assert.match(failure, /\.env\.local/);
  assert.doesNotMatch(failure, /do-not-copy/);
  await assert.rejects(fs.access(path.join(outcome.directory, "implementation.patch")));
  await assert.rejects(fs.access(path.join(outcome.directory, "candidate.bundle")));
  await fs.rm(directory, { recursive: true, force: true });
});
