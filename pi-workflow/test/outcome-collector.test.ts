import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectOutcomes } from "../src/outcome-collector.ts";
import type { PullRequestOutcome } from "../src/github.ts";

const candidateSha = "0123456789abcdef0123456789abcdef01234567";
const changedSha = "1123456789abcdef0123456789abcdef01234567";
const repoId = "repo-fixture";
const repository = { host: "github.com", owner: "acme", name: "exporter" };

function pullRequest(headSha = candidateSha): PullRequestOutcome {
  return { number: 17, url: "https://github.com/acme/exporter/pull/17", state: "MERGED", isDraft: false, headSha, baseBranch: "main", baseSha: candidateSha, mergedAt: "2025-01-02T00:00:00Z", closedAt: "2025-01-02T00:00:00Z", mergeCommitSha: "2123456789abcdef0123456789abcdef01234567", reviews: [{ author: "reviewer", state: "APPROVED", submittedAt: "2025-01-01T00:00:00Z" }], commits: [headSha] };
}

async function fixture() {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-recap-"));
  const directory = path.join(storagePath, repoId, "PROJ-123", "run-fixture");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({ schemaVersion: 1, runId: "run-fixture", jiraKey: "PROJ-123", repoId, stages: { publish: "PASS" } }));
  await fs.writeFile(path.join(directory, "outcome.json"), JSON.stringify({ runId: "run-fixture", exitCode: 0 }));
  await fs.writeFile(path.join(directory, "publication.json"), JSON.stringify({ candidateSha, pullRequest: { number: 17, url: "https://github.com/acme/exporter/pull/17" } }));
  await fs.writeFile(path.join(directory, "implement.json"), JSON.stringify({ baseSha: "3123456789abcdef0123456789abcdef01234567", candidateSha }));
  return { storagePath, directory };
}

test("outcome collection records review and merge observations append-only and deduplicates repeat polls", async () => {
  const { storagePath, directory } = await fixture();
  const github = { getPullRequestOutcome: async () => pullRequest() } as never;
  const first = await collectOutcomes({ storagePath, repoId, repository, github });
  const second = await collectOutcomes({ storagePath, repoId, repository, github });
  assert.deepEqual(first, { scanned: 1, updated: 1, unchanged: 0 });
  assert.deepEqual(second, { scanned: 1, updated: 0, unchanged: 1 });
  const recap = JSON.parse(await fs.readFile(path.join(directory, "recap.json"), "utf8"));
  assert.equal(recap.finalPreMergeHead, candidateSha);
  assert.equal(recap.humanReview, "approval-observed");
  assert.equal(recap.intervention, "no-head-change-observed");
  assert.equal(recap.verificationAppliesToObservedHead, true);
  assert.match(recap.limitations.join(" "), /not used to infer human intervention/);
  const events = (await fs.readFile(path.join(directory, "lifecycle.jsonl"), "utf8")).trim().split("\n");
  assert.equal(events.length, 1);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("code snapshot comparisons report net churn without attributing its author", async () => {
  const { storagePath, directory } = await fixture();
  const github = {
    getPullRequestOutcome: async () => pullRequest(changedSha),
    compareCommits: async (_repository: unknown, base: string, head: string) => base === candidateSha && head === changedSha
      ? { status: "ahead", aheadBy: 1, behindBy: 0, totalFiles: 2, additions: 2, deletions: 3, filesWithoutPatch: 1, complete: true }
      : { status: "ahead", aheadBy: 1, behindBy: 0, totalFiles: 4, additions: 10, deletions: 2, filesWithoutPatch: 0, complete: true },
  } as never;
  await collectOutcomes({ storagePath, repoId, repository, github });
  const recap = JSON.parse(await fs.readFile(path.join(directory, "recap.json"), "utf8"));
  assert.equal(recap.codeChangeMetrics.snapshots.baselineSha, "3123456789abcdef0123456789abcdef01234567");
  assert.equal(recap.codeChangeMetrics.snapshots.finalPreMergeHeadSha, changedSha);
  assert.equal(recap.codeChangeMetrics.reworkRatio, 5 / 12);
  assert.equal(recap.codeChangeMetrics.attribution, "unattributed-net-churn");
  assert.equal(recap.codeChangeMetrics.postAgentNetChurn.filesWithoutPatch, 1);
  await fs.rm(storagePath, { recursive: true, force: true });
});

test("changed PR head is recorded with unknown authorship and does not imply re-verification", async () => {
  const { storagePath, directory } = await fixture();
  const github = { getPullRequestOutcome: async () => pullRequest(changedSha) } as never;
  await collectOutcomes({ storagePath, repoId, repository, github });
  const recap = JSON.parse(await fs.readFile(path.join(directory, "recap.json"), "utf8"));
  assert.equal(recap.intervention, "head-change-observed-authorship-unknown");
  assert.equal(recap.verificationAppliesToObservedHead, false);
  assert.equal(recap.findings[0].category, "candidate-drift");
  await fs.rm(storagePath, { recursive: true, force: true });
});
