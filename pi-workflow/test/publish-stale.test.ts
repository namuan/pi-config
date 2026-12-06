import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FixtureJiraAdapter } from "../src/jira.ts";
import { runCommand } from "../src/process.ts";
import { createPipeline } from "../src/pipeline.ts";
import { runWorkflow } from "../src/orchestrator.ts";
import type { GitHubPublisher, GitHubRepository, PullRequestRecord, RequiredCheck } from "../src/github.ts";
import type { PiRunner, PiRunMode } from "../src/pi-runner.ts";

const remoteUrl = "https://github.com/workflow-fixture/exporter.git";
const jira = { key: "PROJ-123", self: "https://jira.example.com/rest/api/3/issue/PROJ-123", fields: { summary: "Add export", description: "Export selected records" } };
const precap = { schemaVersion: 1, verdict: "READY_FOR_IMPLEMENTATION", objective: "Export selected records", criteria: [{ id: "AC-01", requirement: "Export every selected record", source: "Jira", mandatory: true }], questions: [], assumptions: [], sourceFindings: [], risks: [] };
const plan = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Implement selected record export", steps: [{ id: "STEP-01", description: "Update export logic and tests", areas: ["src/export.js", "test/export.test.js"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Test", scenario: "Multiple selected records", expected: "All records are exported", environment: "Fixtures" }], qualityCommands: [], risks: [], blockers: [] };
const implementation = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export all selected records", unresolvedBlockers: [], planDeviations: [], verificationNotes: [], testsAddedOrUpdated: ["test/export.test.js"] };

class StalePi implements PiRunner {
  private readOnlyCount = 0;
  async run(_prompt: string, cwd: string, mode: PiRunMode = "read-only"): Promise<string> {
    if (mode === "implementation") {
      await fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n");
      await fs.writeFile(path.join(cwd, "test", "export.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { exportRecords } from '../src/export.js';\ntest('exports every selected record', () => assert.deepEqual(exportRecords(['a', 'b']), ['a', 'b']));\n");
      return JSON.stringify(implementation);
    }
    if (this.readOnlyCount++ === 0) return JSON.stringify(precap);
    if (this.readOnlyCount === 2) return JSON.stringify(plan);
    const candidateSha = (await runCommand("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    return JSON.stringify({ schemaVersion: 1, verdict: "READY_FOR_HUMAN_REVIEW", candidateSha, criteria: [{ criterionId: "AC-01", status: "VERIFIED", evidence: [{ kind: "quality-test", evidenceId: "quality-command-log", description: "Fixture coverage", observedResult: "Tests passed", limitations: "No live API" }] }], findings: [], residualRisks: [], humanReviewFocus: [] });
  }
}

class MovingGitHub implements GitHubPublisher {
  readonly calls: string[] = [];
  private readonly moveBase: () => Promise<void>;
  constructor(moveBase: () => Promise<void>) { this.moveBase = moveBase; }
  async validateAccess(_repository: GitHubRepository) { this.calls.push("validate"); await this.moveBase(); }
  async listOpenPullRequests() { this.calls.push("list"); return []; }
  async createDraftPullRequest() { this.calls.push("create"); throw new Error("Unexpected PR creation"); }
  async getPullRequest(): Promise<PullRequestRecord> { throw new Error("Unexpected PR lookup"); }
  async requiredChecks(): Promise<RequiredCheck[]> { throw new Error("Unexpected CI lookup"); }
  async markReady() { throw new Error("Unexpected ready request"); }
  async markDraft() { throw new Error("Unexpected draft change"); }
}

test("Publish re-fetches the target branch immediately before pushing and blocks a stale candidate", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-stale-publish-"));
  const repositoryPath = path.join(directory, "repo");
  const remotePath = path.join(directory, "remote.git");
  const storagePath = path.join(directory, "runs");
  await runCommand("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.email", "test@example.com"]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.name", "Workflow Test"]);
  await fs.mkdir(path.join(repositoryPath, "src"));
  await fs.mkdir(path.join(repositoryPath, "test"));
  await fs.writeFile(path.join(repositoryPath, "src", "export.js"), "export function exportRecords(records) { return records.slice(0, 1); }\n");
  await fs.writeFile(path.join(repositoryPath, "test", "export.test.js"), "import test from 'node:test';\ntest('baseline test', () => {});\n");
  await fs.writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "publish-fixture", version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  await runCommand("git", ["-C", repositoryPath, "add", "."]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  await runCommand("git", ["clone", "--quiet", "--bare", repositoryPath, remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  await runCommand("git", ["-C", repositoryPath, "config", `url.${remotePath}.insteadOf`, remoteUrl]);
  const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
  let moved = false;
  const publisher = new MovingGitHub(async () => {
    if (moved) return;
    moved = true;
    await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "--allow-empty", "-m", "advance target"]);
    await runCommand("git", ["-C", repositoryPath, "push", "--quiet", "origin", "main"]);
  });
  const repository = { path: repositoryPath, remote: remoteUrl, baseBranch: "main", baseSha, repoId: "stale-publish-test" };
  const pi = new StalePi();
  const outcome = await runWorkflow({ storagePath, repoId: repository.repoId, jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "publish" }, createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository, publisher, publication: { ciTimeoutMs: 100, pollIntervalMs: 0, sleep: async () => undefined } }));
  assert.equal(outcome.exitCode, 70);
  assert.equal(outcome.stoppedAt, "publish");
  assert.ok(!publisher.calls.includes("create"));
  assert.match(JSON.parse(await fs.readFile(path.join(outcome.directory, "publish.json"), "utf8")).summary, /target branch moved during publication preflight/i);
  assert.doesNotMatch((await runCommand("git", ["ls-remote", "--heads", remotePath], { cwd: repositoryPath })).stdout, /pi-workflow\/proj-123-/);
  await fs.rm(directory, { recursive: true, force: true });
});
