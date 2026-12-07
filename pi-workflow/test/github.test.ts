import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GhCliPublisher } from "../src/github.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";
const repository = { host: "github.example.com", owner: "acme", name: "exporter" };

function fakeGhScript(callsPath: string): string {
  return `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n');
if (args[0] === 'repo') process.stdout.write(JSON.stringify({ nameWithOwner: 'acme/exporter', url: 'https://github.example.com/acme/exporter' }));
else if (args[0] === 'pr' && args[1] === 'list') process.stdout.write('[]');
else if (args[0] === 'pr' && args[1] === 'create') process.stdout.write('https://github.example.com/acme/exporter/pull/17\\n');
else if (args[0] === 'pr' && args[1] === 'view') process.stdout.write(JSON.stringify({ number: 17, url: 'https://github.example.com/acme/exporter/pull/17', title: 'PROJ-123: Export', state: 'OPEN', isDraft: true, headRefOid: '${sha}', baseRefName: 'main', baseRefOid: '${sha}', reviewRequests: [], mergedAt: null, closedAt: null, mergeCommit: null, reviews: [{ author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2025-01-01T00:00:00Z' }], commits: [{ oid: '${sha}' }] }));
else if (args[0] === 'pr' && args[1] === 'checks') process.stdout.write(JSON.stringify([{ name: 'tests', workflow: 'CI', bucket: 'pass', state: 'SUCCESS', link: 'https://github.example.com/checks/1' }]));
else if (args[0] === 'api') process.stdout.write(JSON.stringify({ status: 'ahead', ahead_by: 1, behind_by: 0, files: [{ additions: 3, deletions: 1, patch: '@@' }] }));
`;
}

test("GitHub CLI adapter uses explicit repository, draft mode, required checks, and ready routing", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-gh-cli-"));
  const executable = path.join(directory, "gh-fake.mjs");
  const callsPath = path.join(directory, "calls.jsonl");
  const bodyPath = path.join(directory, "publication-body.md");
  await fs.writeFile(executable, fakeGhScript(callsPath), { mode: 0o700 });
  await fs.writeFile(bodyPath, "safe body\n");
  await fs.chmod(executable, 0o700);
  const publisher = new GhCliPublisher(directory, executable);
  await publisher.validateAccess(repository);
  assert.deepEqual(await publisher.listOpenPullRequests(repository, "PROJ-123"), []);
  assert.deepEqual(await publisher.createDraftPullRequest(repository, "main", "pi-workflow/proj-123-abc12345", "PROJ-123: Export", bodyPath), { number: 17, url: "https://github.example.com/acme/exporter/pull/17" });
  const pr = await publisher.getPullRequest(repository, 17);
  assert.equal(pr.headSha, sha);
  const outcome = await publisher.getPullRequestOutcome(repository, 17);
  assert.deepEqual(outcome.reviews, [{ author: "reviewer", state: "APPROVED", submittedAt: "2025-01-01T00:00:00Z" }]);
  assert.deepEqual(outcome.commits, [sha]);
  assert.equal(outcome.baseSha, sha);
  assert.deepEqual(await publisher.compareCommits(repository, sha, '1123456789abcdef0123456789abcdef01234567'), { status: 'ahead', aheadBy: 1, behindBy: 0, totalFiles: 1, additions: 3, deletions: 1, filesWithoutPatch: 0, complete: true });
  assert.deepEqual(await publisher.requiredChecks(repository, 17), [{ name: "tests", workflow: "CI", bucket: "pass", state: "SUCCESS", link: "https://github.example.com/checks/1" }]);
  await publisher.markReady(repository, 17);
  await publisher.markDraft(repository, 17);
  const calls = (await fs.readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const create = calls.find((args) => args[0] === "pr" && args[1] === "create")!;
  assert.ok(create.includes("--draft"));
  assert.ok(create.includes("--no-maintainer-edit"));
  assert.ok(create.includes("--head"));
  assert.ok(create.includes("--body-file"));
  const check = calls.find((args) => args[0] === "pr" && args[1] === "checks")!;
  assert.ok(check.includes("--required"));
  assert.ok(calls.some((args) => args[0] === "pr" && args[1] === "ready"));
  assert.ok(calls.some((args) => args[0] === "pr" && args[1] === "ready" && args.includes("--undo")));
  await fs.rm(directory, { recursive: true, force: true });
});

test("GitHub CLI required-check polling handles only known empty-result diagnostics", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-gh-checks-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "gh-fake.mjs");
  const publisher = new GhCliPublisher(directory, executable);
  const branch = "pi-workflow/proj-123-abc12345";
  const noChecks = `no checks reported on the '${branch}' branch\n`;
  const noRequiredChecks = `no required checks reported on the '${branch}' branch\n`;
  async function respond(exitCode: number, stdout: string, stderr: string) {
    await fs.writeFile(executable, `#!/usr/bin/env node
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = ${exitCode};
`, { mode: 0o700 });
  }

  for (const diagnostic of [noChecks, noRequiredChecks]) {
    await respond(1, "", diagnostic);
    assert.deepEqual(await publisher.requiredChecks(repository, 17), []);
  }

  for (const [exitCode, stdout, stderr] of [
    [1, "", "HTTP 401: Bad credentials\n"],
    [1, "", noChecks + "another error\n"],
    [1, "not JSON", noRequiredChecks],
    [8, "", noChecks],
  ] as const) {
    await respond(exitCode, stdout, stderr);
    await assert.rejects(publisher.requiredChecks(repository, 17), /malformed JSON for required CI checks/);
  }

  for (const [exitCode, bucket, state] of [[8, "pending", "IN_PROGRESS"], [1, "fail", "FAILURE"]] as const) {
    const checks = [{ name: "tests", workflow: "CI", bucket, state }];
    await respond(exitCode, JSON.stringify(checks), "");
    assert.deepEqual(await publisher.requiredChecks(repository, 17), checks);
  }
});
