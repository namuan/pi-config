import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AcliJiraAdapter, FixtureJiraAdapter } from "../src/jira.ts";
import { createPipeline } from "../src/pipeline.ts";
import { runWorkflow } from "../src/orchestrator.ts";
import type { WorkspaceManager } from "../src/git.ts";
import { PiCliRunner, type PiRunner } from "../src/pi-runner.ts";

const issue = { key: "PROJ-123", self: "https://jira.example.com/rest/api/3/issue/PROJ-123", fields: { summary: "Add an export", description: "As a user, I can export all matching records.", labels: ["feature"] } };
const precapReport = { schemaVersion: 1, verdict: "READY_FOR_IMPLEMENTATION", objective: "Allow users to export matching records", criteria: [{ id: "AC-01", requirement: "Export all records matching selected filters", source: "Jira acceptance criterion", mandatory: true }], questions: [], assumptions: [], sourceFindings: [{ path: "src/export.ts", location: "exportRecords", finding: "Current function reads one page" }], risks: [] };
const planReport = { schemaVersion: 1, verdict: "PLAN_READY", scope: "Add paginated export behavior", steps: [{ id: "STEP-01", description: "Reuse the existing pagination helper", areas: ["src/export.ts"] }], criteriaVerification: [{ criterionId: "AC-01", method: "Integration test", scenario: "Matching records span three API pages", expected: "Every matching record is included once", environment: "Fixture API" }], qualityCommands: [], risks: [], blockers: [] };

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-phase2-"));
}

class FakePi implements PiRunner {
  prompts: string[] = [];
  private readonly responses: string[];

  constructor(responses: string[]) {
    this.responses = responses;
  }
  async run(prompt: string): Promise<string> {
    this.prompts.push(prompt);
    const response = this.responses.shift();
    if (!response) throw new Error("Unexpected Pi invocation");
    return response;
  }
}

function phase2Input(storagePath: string) {
  return { storagePath, repoId: "repo", jiraKey: "PROJ-123", jiraUrl: "https://jira.example.com/browse/PROJ-123", jiraHost: "jira.example.com", baseBranch: "main", through: "plan" as const };
}

function fixtureWorkspace(): WorkspaceManager {
  return { create: async (_repository, destination) => ({ path: destination, baseSha: "a".repeat(40) }), createCandidate: async (_repository, destination, candidateSha) => ({ path: destination, baseSha: candidateSha }), remove: async () => undefined };
}

test("fixture-backed Jira adapter validates ticket identity and host", async () => {
  const adapter = new FixtureJiraAdapter(issue);
  const snapshot = await adapter.fetchIssue("PROJ-123", "jira.example.com", ".");
  assert.equal(snapshot.summary, "Add an export");
  await assert.rejects(adapter.fetchIssue("OTHER-1", "jira.example.com", "."), /instead of/);
  await assert.rejects(adapter.fetchIssue("PROJ-123", "wrong.example.com", "."), /not the Jira URL host/);
  await assert.rejects(new FixtureJiraAdapter({ key: "PROJ-123", fields: { summary: "No URL" } }).fetchIssue("PROJ-123", "jira.example.com", "."), /cannot be verified/);
});

test("acli adapter invokes the documented argv contract and parses its JSON output", async () => {
  const directory = await tempDir();
  const executable = path.join(directory, "acli-fake");
  await fs.writeFile(executable, `#!/usr/bin/env node\nif (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["jira", "workitem", "view", "PROJ-123", "--json"])) process.exit(9);\nprocess.stdout.write(${JSON.stringify(JSON.stringify(issue))});\n`);
  await fs.chmod(executable, 0o700);
  const snapshot = await new AcliJiraAdapter(executable).fetchIssue("PROJ-123", "jira.example.com", directory);
  assert.equal(snapshot.key, "PROJ-123");
  assert.deepEqual(snapshot.fields.labels, ["feature"]);
  await fs.rm(directory, { recursive: true, force: true });
});

test("Pi CLI runner parses JSON events and uses separate read-only and implementation tool allowlists", async () => {
  const directory = await tempDir();
  const executable = path.join(directory, "pi-fake");
  await fs.writeFile(executable, `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nconst tools = args[args.indexOf("--tools") + 1];\nif (!args.includes("--no-extensions") || !args.includes("--no-mcp") || !["read,grep,find,ls", "read,grep,find,ls,write,edit"].includes(tools) || tools.includes("bash")) process.exit(8);\nprocess.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "{\\\"ok\\\":true}" }] } }) + "\\n");\n`);
  await fs.chmod(executable, 0o700);
  const runner = new PiCliRunner(executable, 5000);
  const output = await runner.run("Return JSON", directory);
  const implementationOutput = await runner.run("Return JSON", directory, "implementation");
  assert.equal(output, JSON.stringify({ ok: true }));
  assert.equal(implementationOutput, JSON.stringify({ ok: true }));
  await fs.rm(directory, { recursive: true, force: true });
});

test("Precap and Plan pass with fresh structured Pi reports and stop before delivery", async () => {
  const storagePath = await tempDir();
  const pi = new FakePi([JSON.stringify(precapReport), JSON.stringify(planReport)]);
  const outcome = await runWorkflow(phase2Input(storagePath), createPipeline({
    jira: new FixtureJiraAdapter(issue),
    pi,
    repository: { path: "/repo", remote: "git@example.com:team/project.git", baseBranch: "main", baseSha: "abc123", repoId: "repo" },
    workspace: fixtureWorkspace(),
  }));
  assert.equal(outcome.exitCode, 0);
  assert.equal(pi.prompts.length, 2);
  assert.match(pi.prompts[0], /READY_FOR_IMPLEMENTATION/);
  assert.match(pi.prompts[1], /AC-01/);
  const manifest = JSON.parse(await fs.readFile(path.join(outcome.directory, "manifest.json"), "utf8"));
  assert.equal(manifest.stages.initialise, "PASS");
  assert.equal(manifest.stages.precap, "PASS");
  assert.equal(manifest.stages.plan, "PASS");
  assert.equal(manifest.stages.implement, "NOT_RUN");
  assert.ok(JSON.parse(await fs.readFile(path.join(outcome.directory, "requirements.json"), "utf8")).criteria.length === 1);
  assert.ok(JSON.parse(await fs.readFile(path.join(outcome.directory, "plan-report.json"), "utf8")).criteriaVerification.length === 1);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("Plan blocks when a mandatory acceptance criterion has no verification", async () => {
  const storagePath = await tempDir();
  const invalidPlan = { ...planReport, criteriaVerification: [] };
  const outcome = await runWorkflow(phase2Input(storagePath), createPipeline({
    jira: new FixtureJiraAdapter(issue),
    pi: new FakePi([JSON.stringify(precapReport), JSON.stringify(invalidPlan)]),
    repository: { path: "/repo", remote: "git@example.com:team/project.git", baseBranch: "main", baseSha: "abc123", repoId: "repo" },
    workspace: fixtureWorkspace(),
  }));
  assert.equal(outcome.exitCode, 30);
  assert.equal(outcome.stoppedAt, "plan");
  const planResult = JSON.parse(await fs.readFile(path.join(outcome.directory, "plan.json"), "utf8"));
  assert.equal(planResult.status, "BLOCKED");
  assert.match(planResult.findings[0].description, /AC-01/);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("Precap ambiguity blocks and Plan is not invoked", async () => {
  const storagePath = await tempDir();
  const blocked = { ...precapReport, verdict: "REQUIREMENTS_CLARIFICATION_REQUIRED", questions: [{ question: "Which records are in scope?", why: "Export scope is unclear", evidence: "Ticket has no filter statement", blocks: true }] };
  const pi = new FakePi([JSON.stringify(blocked)]);
  const outcome = await runWorkflow(phase2Input(storagePath), createPipeline({
    jira: new FixtureJiraAdapter(issue),
    pi,
    repository: { path: "/repo", remote: "git@example.com:team/project.git", baseBranch: "main", baseSha: "abc123", repoId: "repo" },
    workspace: fixtureWorkspace(),
  }));
  assert.equal(outcome.exitCode, 20);
  assert.equal(pi.prompts.length, 2);
  assert.match(pi.prompts[1], /read-only failure analysis/);
  assert.doesNotMatch(pi.prompts[1], /Plan prompt/);
  assert.equal(outcome.stoppedAt, "precap");
  await fs.rm(storagePath, { recursive: true, force: true });
});
