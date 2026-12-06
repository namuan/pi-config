import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { captureCommand, runCommand } from "../src/process.ts";

const remoteUrl = "https://github.com/workflow-fixture/exporter.git";
const jiraKey = "PROJ-123";
const jiraUrl = "https://jira.example.com/browse/PROJ-123";
const issue = { key: jiraKey, self: "https://jira.example.com/rest/api/3/issue/PROJ-123", fields: { summary: "Export selected records", description: "Export all selected records." } };
const precap = { schemaVersion: 1, verdict: "READY_FOR_IMPLEMENTATION", objective: "Export all selected records", criteria: [{ id: "AC-01", requirement: "Export every selected record", source: "Jira acceptance criterion", mandatory: true }], questions: [], assumptions: [], sourceFindings: [], risks: [] };
const plan = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Export every selected record", steps: [{ id: "STEP-01", description: "Update export logic and its test", areas: ["src/export.js", "test/export.test.js"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Unit test", scenario: "Export multiple records", expected: "Every selected record is returned", environment: "Node test runner" }], qualityCommands: [], risks: [], blockers: [] };
const implementation = { schemaVersion: 1, status: "IMPLEMENTED", summary: "Export every selected record", unresolvedBlockers: [], planDeviations: [], verificationNotes: ["Candidate tested by the baseline quality gate"], testsAddedOrUpdated: ["test/export.test.js"] };

function executableSource(source: string): string {
  return `#!/usr/bin/env node\n${source}`;
}

async function writeExecutable(file: string, source: string): Promise<void> {
  await fs.writeFile(file, executableSource(source));
  await fs.chmod(file, 0o700);
}

async function makeCliFixtures(directory: string, realGitPath: string, remotePath: string): Promise<{ binPath: string; statePath: string }> {
  const binPath = path.join(directory, "bin");
  const statePath = path.join(directory, "github-state.json");
  await fs.mkdir(binPath);
  await fs.symlink(realGitPath, path.join(binPath, "git.real"));
  await writeExecutable(path.join(binPath, "git"), `
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") process.stdout.write(process.env.GIT_FIXTURE_REMOTE_URL + "\\n");
else {
  const mappedArgs = args.map((argument) => argument === process.env.GIT_FIXTURE_REMOTE_URL ? process.env.GIT_FIXTURE_REMOTE_PATH : argument);
  const result = spawnSync(path.join(__dirname, "git.real"), mappedArgs, { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
`);
  await writeExecutable(path.join(binPath, "acli"), `process.stdout.write(${JSON.stringify(JSON.stringify(issue))});`);
  await writeExecutable(path.join(binPath, "pi"), `
(async () => {
const prompt = process.argv.at(-1) ?? "";
const precap = ${JSON.stringify(precap)};
const plan = ${JSON.stringify(plan)};
const implementation = ${JSON.stringify(implementation)};
const respond = (value) => process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(value) }] } }) + "\\n");
if (prompt.includes("You are the read-only Precap reviewer.")) respond(precap);
else if (prompt.includes("You are the read-only technical planner.")) respond(plan);
else if (prompt.includes("You are the Implementation agent for one approved Jira ticket.")) {
  const fs = await import("node:fs/promises");
  await fs.writeFile("src/export.js", "export function exportRecords(records) { return [...records]; }\\n");
  await fs.writeFile("test/export.test.js", "import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { exportRecords } from '../src/export.js';\\ntest('exports all selected records', () => assert.deepEqual(exportRecords(['a', 'b']), ['a', 'b']));\\n");
  respond(implementation);
} else if (prompt.includes("You are the independent Definition-of-Done verifier.")) {
  const { execFileSync } = await import("node:child_process");
  const candidateSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  respond({ schemaVersion: 1, verdict: "READY_FOR_HUMAN_REVIEW", candidateSha, criteria: [{ criterionId: "AC-01", status: "VERIFIED", evidence: [{ kind: "quality-test", evidenceId: "quality-command-log", description: "The exact candidate passed the baseline test gate", observedResult: "The selected records are all returned", limitations: "Fake CLI integration only" }] }], findings: [], residualRisks: ["No live API integration"], humanReviewFocus: ["Confirm the production export behavior"] });
} else process.exit(9);
})().catch((error) => { console.error(error); process.exitCode = 1; });
`);
  await writeExecutable(path.join(binPath, "gh"), `
(async () => {
const fs = await import("node:fs/promises");
const { execFileSync } = await import("node:child_process");
const args = process.argv.slice(2);
const statePath = process.env.GH_FIXTURE_STATE;
const load = async () => JSON.parse(await fs.readFile(statePath, "utf8"));
const save = async (value) => fs.writeFile(statePath, JSON.stringify(value));
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] === "auth" && args[1] === "status") process.stdout.write("Logged in to github.com as fixture-user\\n");
else if (args[0] === "repo" && args[1] === "view") process.stdout.write(JSON.stringify({ nameWithOwner: "workflow-fixture/exporter", url: "https://github.com/workflow-fixture/exporter" }));
else if (args[0] === "pr" && args[1] === "list") process.stdout.write("[]");
else if (args[0] === "pr" && args[1] === "create") {
  const branch = flag("--head");
  const remote = execFileSync("git", ["ls-remote", "origin", "refs/heads/" + branch], { cwd: process.cwd(), encoding: "utf8" }).trim();
  const headSha = remote.split(/\\s+/)[0];
  await save({ number: 42, url: "https://github.com/workflow-fixture/exporter/pull/42", title: flag("--title"), state: "OPEN", isDraft: true, headSha, baseBranch: flag("--base"), baseSha: process.env.GH_FIXTURE_BASE_SHA, reviewRequests: [] });
  process.stdout.write("https://github.com/workflow-fixture/exporter/pull/42\\n");
} else if (args[0] === "pr" && args[1] === "view") {
  const state = await load();
  process.stdout.write(JSON.stringify({ number: state.number, url: state.url, title: state.title, state: state.state, isDraft: state.isDraft, headRefOid: state.headSha, baseRefName: state.baseBranch, baseRefOid: state.baseSha, reviewRequests: state.reviewRequests }));
}
else if (args[0] === "pr" && args[1] === "checks") process.stdout.write(JSON.stringify([{ name: "test", workflow: "CI", bucket: "pass", state: "SUCCESS" }]));
else if (args[0] === "pr" && args[1] === "ready") {
  const state = await load();
  state.isDraft = false;
  state.reviewRequests = [{ login: "fixture-reviewer" }];
  await save(state);
}
else process.exit(10);
})().catch((error) => { console.error(error); process.exitCode = 1; });
`);
  return { binPath, statePath };
}

async function makeRepository(directory: string, remotePath: string): Promise<string> {
  const repositoryPath = path.join(directory, "repo");
  await fs.mkdir(repositoryPath);
  await runCommand("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.email", "fixture@example.com"]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.name", "Workflow Fixture"]);
  await fs.mkdir(path.join(repositoryPath, "src"));
  await fs.mkdir(path.join(repositoryPath, "test"));
  await fs.writeFile(path.join(repositoryPath, "src", "export.js"), "export function exportRecords(records) { return records.slice(0, 1); }\n");
  await fs.writeFile(path.join(repositoryPath, "test", "export.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { exportRecords } from '../src/export.js';\ntest('baseline export returns the first selected record', () => assert.deepEqual(exportRecords(['a', 'b']), ['a']));\n");
  await fs.writeFile(path.join(repositoryPath, "package.json"), JSON.stringify({ name: "workflow-cli-fixture", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  await runCommand("git", ["-C", repositoryPath, "add", "."]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
  await runCommand("git", ["init", "--quiet", "--bare", "--initial-branch=main", remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  await runCommand("git", ["-C", repositoryPath, "push", "--quiet", "origin", "main"]);
  assert.match(baseSha, /^[a-f0-9]{40,64}$/i);
  return repositoryPath;
}

test("CLI completes the workflow against fake Jira, GitHub, and Pi CLIs", { timeout: 120_000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-cli-e2e-"));
  const home = path.join(directory, "home");
  const remotePath = path.join(directory, "remote.git");
  await fs.mkdir(home);
  try {
    const repositoryPath = await makeRepository(directory, remotePath);
    const baseSha = (await runCommand("git", ["-C", repositoryPath, "rev-parse", "HEAD"])).stdout.trim();
    const realGitPath = (await runCommand("which", ["git"])).stdout.trim();
    const fixtures = await makeCliFixtures(directory, realGitPath, remotePath);
    const env = { ...process.env, HOME: home, PATH: `${fixtures.binPath}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`, GH_FIXTURE_STATE: fixtures.statePath, GH_FIXTURE_BASE_SHA: baseSha, GIT_FIXTURE_REMOTE_URL: remoteUrl, GIT_FIXTURE_REMOTE_PATH: remotePath, GIT_TERMINAL_PROMPT: "0" };
    const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const result = await captureCommand(process.execPath, ["--experimental-strip-types", cliPath, jiraUrl], { cwd: repositoryPath, env, timeoutMs: 90_000, maxBuffer: 1024 * 1024 });
    const reportDirectory = result.stdout.match(/Report: (.+)/)?.[1];
    const failure = reportDirectory ? await fs.readFile(path.join(reportDirectory, "failure.json"), "utf8").catch(() => "") : "";
    const publicationProgress = reportDirectory ? await fs.readFile(path.join(reportDirectory, "publication-progress.json"), "utf8").catch(() => "") : "";
    assert.equal(result.exitCode, 0, `${result.stdout}\n${failure}\n${publicationProgress}\n${result.stderr}`);
    assert.match(result.stdout, /ready for human review/);
    assert.match(result.stdout, /PR #42: https:\/\/github\.com\/workflow-fixture\/exporter\/pull\/42/);
    const repoId = createHash("sha256").update(`${remoteUrl}\0${path.resolve(repositoryPath)}`).digest("hex").slice(0, 20);
    const runsRoot = path.join(home, ".pi-workflow", "runs", repoId, jiraKey);
    const runIds = await fs.readdir(runsRoot);
    assert.equal(runIds.length, 1);
    const runDirectory = path.join(runsRoot, runIds[0]);
    const outcome = JSON.parse(await fs.readFile(path.join(runDirectory, "outcome.json"), "utf8"));
    const manifest = JSON.parse(await fs.readFile(path.join(runDirectory, "manifest.json"), "utf8"));
    const publication = JSON.parse(await fs.readFile(path.join(runDirectory, "publication.json"), "utf8"));
    const githubState = JSON.parse(await fs.readFile(fixtures.statePath, "utf8"));
    assert.equal(outcome.workflowStatus, "READY_FOR_HUMAN_REVIEW");
    assert.equal(outcome.exitCode, 0);
    assert.ok(Object.values(manifest.stages).every((status) => status === "PASS"));
    assert.equal(manifest.cleanupStatus, "PASS");
    assert.equal(publication.pullRequest.isDraft, false);
    assert.equal(publication.pullRequest.headSha, JSON.parse(await fs.readFile(path.join(runDirectory, "candidate.json"), "utf8")).candidateSha);
    assert.equal(githubState.isDraft, false);
    assert.deepEqual(githubState.reviewRequests, [{ login: "fixture-reviewer" }]);
    const pushed = await runCommand("git", ["ls-remote", "--heads", remotePath], { cwd: repositoryPath });
    assert.match(pushed.stdout, /refs\/heads\/pi-workflow\/proj-123-/);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
