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
const implementation = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export all selected records", unresolvedBlockers: [], planDeviations: [], verificationNotes: ["not provided to publish"], testsAddedOrUpdated: ["test/export.test.js"] };

class PublishPi implements PiRunner {
  private readOnlyCount = 0;
  private readonly edit: (cwd: string) => Promise<void>;

  constructor(edit: (cwd: string) => Promise<void>) {
    this.edit = edit;
  }

  async run(_prompt: string, cwd: string, mode: PiRunMode = "read-only"): Promise<string> {
    if (mode === "implementation") {
      await this.edit(cwd);
      return JSON.stringify(implementation);
    }
    if (this.readOnlyCount++ === 0) return JSON.stringify(precap);
    if (this.readOnlyCount === 2) return JSON.stringify(plan);
    const candidateSha = (await runCommand("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
    return JSON.stringify({ schemaVersion: 1, verdict: "READY_FOR_HUMAN_REVIEW", candidateSha, criteria: [{ criterionId: "AC-01", status: "VERIFIED", evidence: [{ kind: "quality-test", evidenceId: "quality-command-log", description: "Fixture test covers all records", observedResult: "The required npm test gate passed", limitations: "No live API" }] }], findings: [], residualRisks: ["No live API integration"], humanReviewFocus: ["Confirm production pagination"] });
  }
}

class FakeGitHub implements GitHubPublisher {
  readonly calls: string[] = [];
  private pr?: PullRequestRecord;
  private readonly remote: string;
  private readonly cwd: string;
  private readonly checks: RequiredCheck[][];
  private checkIndex = 0;
  private readonly existing: boolean;
  private readonly reviewers: unknown[];
  private readonly onValidate?: () => Promise<void>;

  constructor(remote: string, cwd: string, options: { checks?: RequiredCheck[] | RequiredCheck[][]; existing?: boolean; reviewers?: unknown[]; onValidate?: () => Promise<void> } = {}) {
    this.remote = remote;
    this.cwd = cwd;
    const checks = options.checks ?? [{ name: "test", workflow: "CI", bucket: "pass", state: "SUCCESS" }];
    this.checks = Array.isArray(checks[0]) ? checks as RequiredCheck[][] : [checks as RequiredCheck[]];
    this.existing = options.existing ?? false;
    this.reviewers = options.reviewers ?? [{ login: "codeowner" }];
    this.onValidate = options.onValidate;
  }

  async validateAccess(repository: GitHubRepository): Promise<void> {
    this.calls.push("validateAccess");
    assert.deepEqual(repository, { host: "github.com", owner: "workflow-fixture", name: "exporter" });
    await this.onValidate?.();
  }

  async listOpenPullRequests(_repository: GitHubRepository, _jiraKey: string) {
    this.calls.push("listOpenPullRequests");
    return this.existing ? [{ number: 9, title: "PROJ-123: existing", url: "https://github.com/workflow-fixture/exporter/pull/9", headSha: "a".repeat(40), isDraft: true }] : [];
  }

  async createDraftPullRequest(_repository: GitHubRepository, baseBranch: string, headBranch: string, title: string, bodyPath: string) {
    this.calls.push("createDraftPullRequest");
    assert.equal(baseBranch, "main");
    assert.match(headBranch, /^pi-workflow\/proj-123-/);
    const body = await fs.readFile(bodyPath, "utf8");
    assert.match(body, /Acceptance criteria verified: 1\/1/);
    const sha = (await runCommand("git", ["ls-remote", "--heads", this.remote, `refs/heads/${headBranch}`], { cwd: this.cwd })).stdout.split(/\s+/)[0];
    this.pr = { number: 42, url: "https://github.com/workflow-fixture/exporter/pull/42", title, state: "OPEN", isDraft: true, headSha: sha, baseBranch, reviewRequests: [] };
    return { number: 42, url: this.pr.url };
  }

  async getPullRequest(): Promise<PullRequestRecord> {
    this.calls.push("getPullRequest");
    if (!this.pr) throw new Error("No pull request exists");
    return { ...this.pr, reviewRequests: [...this.pr.reviewRequests] };
  }

  async requiredChecks(): Promise<RequiredCheck[]> {
    this.calls.push("requiredChecks");
    const checks = this.checks[Math.min(this.checkIndex, this.checks.length - 1)];
    this.checkIndex += 1;
    return checks;
  }

  async markReady(): Promise<void> {
    this.calls.push("markReady");
    if (!this.pr) throw new Error("No pull request exists");
    this.pr.isDraft = false;
    this.pr.reviewRequests = [...this.reviewers];
  }

  async markDraft(): Promise<void> {
    this.calls.push("markDraft");
    if (!this.pr) throw new Error("No pull request exists");
    this.pr.isDraft = true;
  }
}

async function temporaryDirectory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-publish-"));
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
  await fs.writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "publish-fixture", version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  await runCommand("git", ["-C", repositoryPath, "add", "."]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  await runCommand("git", ["clone", "--quiet", "--bare", repositoryPath, remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  await runCommand("git", ["-C", repositoryPath, "config", `url.${remotePath}.insteadOf`, remoteUrl]);
  const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
  return { repository: { path: repositoryPath, remote: remoteUrl, baseBranch: "main", baseSha, repoId: "publish-test-repo" }, baseSha, remotePath };
}

function workflowInput(storagePath: string) {
  return { storagePath, repoId: "publish-test-repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "publish" as const };
}

function makePi() {
  return new PublishPi(async (cwd) => {
    await fs.writeFile(path.join(cwd, "src", "export.js"), "export function exportRecords(records) { return [...records]; }\n");
    await fs.writeFile(path.join(cwd, "test", "export.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { exportRecords } from '../src/export.js';\ntest('exports every selected record', () => assert.deepEqual(exportRecords(['a', 'b']), ['a', 'b']));\n");
  });
}

function pipeline(repository: Awaited<ReturnType<typeof makeRepository>>["repository"], github: FakeGitHub) {
  return createPipeline({ jira: new FixtureJiraAdapter(jira), pi: makePi(), repository, publisher: github, publication: { ciTimeoutMs: 2000, pollIntervalMs: 0, sleep: async () => undefined } });
}

test("Publish waits for required checks to appear and pass on the exact head before marking the PR ready", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository, baseSha, remotePath } = await makeRepository(directory);
  const github = new FakeGitHub(remoteUrl, repository.path, {
    checks: [
      [],
      [{ name: "test", workflow: "CI", bucket: "pending", state: "IN_PROGRESS" }],
      [{ name: "test", workflow: "CI", bucket: "pass", state: "SUCCESS" }],
    ],
  });
  const outcome = await runWorkflow(workflowInput(storagePath), pipeline(repository, github));
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stoppedAt, undefined);
  assert.deepEqual(github.calls.filter((call) => call === "requiredChecks" || call === "markReady"),
    ["requiredChecks", "requiredChecks", "requiredChecks", "markReady", "requiredChecks"]);
  assert.ok(!github.calls.includes("markDraft"));
  const publication = JSON.parse(await fs.readFile(path.join(outcome.directory, "publication.json"), "utf8"));
  const publishResult = JSON.parse(await fs.readFile(path.join(outcome.directory, "publish.json"), "utf8"));
  assert.equal(publishResult.status, "PASS");
  assert.equal(publication.pullRequest.isDraft, false);
  assert.equal(publication.pullRequest.headSha, publishResult.candidateSha);
  assert.equal(publication.pullRequest.baseBranch, "main");
  assert.equal(publication.requiredChecks.length, 1);
  assert.equal(publication.reviewRequests.length, 1);
  assert.equal((await runCommand("git", ["ls-remote", "--heads", remotePath, `refs/heads/${publication.branch}`], { cwd: repository.path })).stdout.split(/\s+/)[0], publishResult.candidateSha);
  assert.equal((await runCommand("git", ["ls-remote", "--heads", remotePath, "refs/heads/main"], { cwd: repository.path })).stdout.split(/\s+/)[0], baseSha);
  const body = await fs.readFile(path.join(outcome.directory, "publication-body.md"), "utf8");
  assert.match(body, /1 residual risk\(s\) identified/);
  assert.doesNotMatch(body, /No live API integration|implementation report|local run logs/i);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Publish leaves a draft PR when required CI fails", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository, remotePath } = await makeRepository(directory);
  const github = new FakeGitHub(remoteUrl, repository.path, { checks: [{ name: "test", workflow: "CI", bucket: "fail", state: "FAILURE" }] });
  const outcome = await runWorkflow(workflowInput(storagePath), pipeline(repository, github));
  assert.equal(outcome.exitCode, 70);
  assert.equal(outcome.stoppedAt, "publish");
  assert.ok(!github.calls.includes("markReady"));
  const progress = JSON.parse(await fs.readFile(path.join(outcome.directory, "publication-progress.json"), "utf8"));
  assert.equal(progress.branchPush, "PUSHED");
  assert.ok(progress.draftPullRequest);
  assert.equal(progress.becameReady, false);
  const publication = JSON.parse(await fs.readFile(path.join(outcome.directory, "publish.json"), "utf8"));
  assert.equal(publication.status, "BLOCKED");
  assert.match(publication.summary, /required CI checks failed/);
  assert.match((await runCommand("git", ["ls-remote", "--heads", remotePath], { cwd: repository.path })).stdout, /pi-workflow\/proj-123-/);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Publish stops before pushing when an open PR already references the Jira issue", async () => {
  const directory = await temporaryDirectory();
  const storagePath = path.join(directory, "runs");
  const { repository, remotePath } = await makeRepository(directory);
  const github = new FakeGitHub(remoteUrl, repository.path, { existing: true });
  const outcome = await runWorkflow(workflowInput(storagePath), pipeline(repository, github));
  assert.equal(outcome.exitCode, 70);
  assert.equal(outcome.stoppedAt, "publish");
  assert.ok(!github.calls.includes("createDraftPullRequest"));
  assert.doesNotMatch((await runCommand("git", ["ls-remote", "--heads", remotePath], { cwd: repository.path })).stdout, /pi-workflow\/proj-123-/);
  const progress = JSON.parse(await fs.readFile(path.join(outcome.directory, "publication-progress.json"), "utf8"));
  assert.equal(progress.branchPush, "NOT_STARTED");
  await fs.rm(directory, { recursive: true, force: true });
});
