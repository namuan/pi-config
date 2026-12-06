import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FixtureJiraAdapter } from "../src/jira.ts";
import { runCommand } from "../src/process.ts";
import { createPipeline } from "../src/pipeline.ts";
import { runWorkflow } from "../src/orchestrator.ts";
import { parseGitHubRemote } from "../src/github.ts";
import type { GitHubPublisher, GitHubRepository, PullRequestRecord, RequiredCheck } from "../src/github.ts";
import type { PiRunner, PiRunMode } from "../src/pi-runner.ts";

const remoteUrl = "https://github.com/workflow-fixture/exporter.git";
const jira = { key: "PROJ-123", self: "https://jira.example.com/rest/api/3/issue/PROJ-123", fields: { summary: "Add export", description: "Export selected records" } };
const precap = { schemaVersion: 1, verdict: "READY_FOR_IMPLEMENTATION", objective: "Export selected records", criteria: [{ id: "AC-01", requirement: "Export every selected record", source: "Jira", mandatory: true }], questions: [], assumptions: [], sourceFindings: [], risks: [] };
const plan = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Implement selected record export", steps: [{ id: "STEP-01", description: "Update export logic and tests", areas: ["src/export.js", "test/export.test.js"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Test", scenario: "Multiple selected records", expected: "All records are exported", environment: "Fixtures" }], qualityCommands: [], risks: [], blockers: [] };
const implementation = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export all selected records", unresolvedBlockers: [], planDeviations: [], verificationNotes: [], testsAddedOrUpdated: ["test/export.test.js"] };

class RoutingPi implements PiRunner {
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
    return JSON.stringify({ schemaVersion: 1, verdict: "READY_FOR_HUMAN_REVIEW", candidateSha, criteria: [{ criterionId: "AC-01", status: "VERIFIED", evidence: [{ kind: "quality-test", evidenceId: "quality-command-log", description: "Fixture coverage", observedResult: "The test gate passed", limitations: "No production API" }] }], findings: [], residualRisks: [], humanReviewFocus: [] });
  }
}

class RoutingGitHub implements GitHubPublisher {
  calls: string[] = [];
  private pr?: PullRequestRecord;
  private readonly remote: string;
  private readonly cwd: string;
  private readonly checks: RequiredCheck[][];
  private readonly reviewers: unknown[];
  private checkIndex = 0;

  constructor(remote: string, cwd: string, checks: RequiredCheck[][], reviewers: unknown[]) {
    this.remote = remote;
    this.cwd = cwd;
    this.checks = checks;
    this.reviewers = reviewers;
  }

  async validateAccess(_repository: GitHubRepository): Promise<void> { this.calls.push("auth"); }
  async listOpenPullRequests() { this.calls.push("existing"); return []; }
  async createDraftPullRequest(_repository: GitHubRepository, baseBranch: string, headBranch: string, title: string) {
    this.calls.push("create");
    const headSha = (await runCommand("git", ["ls-remote", "--heads", this.remote, `refs/heads/${headBranch}`], { cwd: this.cwd })).stdout.split(/\s+/)[0];
    this.pr = { number: 7, url: "https://github.com/workflow-fixture/exporter/pull/7", title, state: "OPEN", isDraft: true, headSha, baseBranch, reviewRequests: [] };
    return { number: 7, url: this.pr.url };
  }
  async getPullRequest() { this.calls.push("view"); if (!this.pr) throw new Error("No PR"); return { ...this.pr }; }
  async requiredChecks() { this.calls.push("checks"); const result = this.checks[Math.min(this.checkIndex, this.checks.length - 1)]; this.checkIndex += 1; return result; }
  async markReady() { this.calls.push("ready"); if (!this.pr) throw new Error("No PR"); this.pr.isDraft = false; this.pr.reviewRequests = this.reviewers; }
  async markDraft() { this.calls.push("draft"); if (!this.pr) throw new Error("No PR"); this.pr.isDraft = true; }
}

async function makeRun(checks: RequiredCheck[][], reviewers: unknown[]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-review-routing-"));
  const storagePath = path.join(directory, "runs");
  const repositoryPath = path.join(directory, "repo");
  const remotePath = path.join(directory, "remote.git");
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
  const repository = { path: repositoryPath, remote: remoteUrl, baseBranch: "main", baseSha, repoId: "routing-test-repo" };
  const github = new RoutingGitHub(remoteUrl, repositoryPath, checks, reviewers);
  const pi = new RoutingPi();
  const outcome = await runWorkflow({ storagePath, repoId: repository.repoId, jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "publish" }, createPipeline({ jira: new FixtureJiraAdapter(jira), pi, repository, publisher: github, publication: { ciTimeoutMs: 100, pollIntervalMs: 0, sleep: async () => undefined } }));
  return { directory, outcome, github };
}

test("GitHub remote parsing supports HTTPS, SSH and scp remotes and rejects non-GitHub shapes", () => {
  assert.deepEqual(parseGitHubRemote("https://github.com/acme/app.git"), { host: "github.com", owner: "acme", name: "app" });
  assert.deepEqual(parseGitHubRemote("ssh://git@github.example.com/acme/app.git"), { host: "github.example.com", owner: "acme", name: "app" });
  assert.deepEqual(parseGitHubRemote("git@github.com:acme/app.git"), { host: "github.com", owner: "acme", name: "app" });
  assert.throws(() => parseGitHubRemote("http://github.com/acme/app.git"), /HTTPS or SSH origin remote/);
  assert.throws(() => parseGitHubRemote("https://github.com/acme/app/extra.git"), /exactly one/);
});

test("Publish waits for pending required checks before readiness", async () => {
  const checks = [{ name: "tests", workflow: "CI", bucket: "pending", state: "IN_PROGRESS" }];
  const next = [{ name: "tests", workflow: "CI", bucket: "pass", state: "SUCCESS" }];
  const { directory, outcome, github } = await makeRun([checks, next, next], [{ login: "reviewer" }]);
  assert.equal(outcome.exitCode, 0);
  const checkPositions = github.calls.flatMap((call, index) => call === "checks" ? [index] : []);
  const readyPosition = github.calls.indexOf("ready");
  assert.equal(checkPositions.length, 3);
  assert.ok(readyPosition > checkPositions[1] && readyPosition < checkPositions[2]);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Publish restores the draft when GitHub did not route a human review", async () => {
  const passed = [{ name: "tests", workflow: "CI", bucket: "pass", state: "SUCCESS" }];
  const { directory, outcome, github } = await makeRun([passed], []);
  assert.equal(outcome.exitCode, 70);
  assert.equal(outcome.stoppedAt, "publish");
  assert.ok(github.calls.includes("ready"));
  assert.ok(github.calls.includes("draft"));
  const progress = JSON.parse(await fs.readFile(path.join(outcome.directory, "publication-progress.json"), "utf8"));
  assert.equal(progress.draftRestoredAfterFailure, true);
  assert.equal(progress.becameReady, true);
  await fs.rm(directory, { recursive: true, force: true });
});
