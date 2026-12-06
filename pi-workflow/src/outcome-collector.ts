import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { GitHubRepository, GitHubPublisher, PullRequestOutcome, CommitComparison } from "./github.ts";

interface Publication {
  candidateSha: string;
  pullRequest: { number: number; url: string };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid workflow record: ${file}`);
  return value as Record<string, unknown>;
}

function validatePublication(value: Record<string, unknown>): Publication {
  const pr = value.pullRequest;
  if (typeof value.candidateSha !== "string" || !/^[a-f0-9]{40,64}$/i.test(value.candidateSha) || !pr || typeof pr !== "object" || Array.isArray(pr)) throw new Error("Published run has malformed candidate or pull request identity");
  const record = pr as Record<string, unknown>;
  if (!Number.isSafeInteger(record.number) || typeof record.url !== "string") throw new Error("Published run has malformed pull request metadata");
  return { candidateSha: value.candidateSha, pullRequest: { number: record.number as number, url: record.url } };
}

function isSuccessfulPublishedRun(manifest: Record<string, unknown>, outcome: Record<string, unknown>): boolean {
  const stages = manifest.stages;
  return outcome.exitCode === 0 && stages !== null && typeof stages === "object" && (stages as Record<string, unknown>).publish === "PASS";
}

function comparison(value: CommitComparison | null): Record<string, unknown> | null {
  if (!value || !value.complete) return null;
  return { status: value.status, aheadBy: value.aheadBy, behindBy: value.behindBy, files: value.totalFiles, additions: value.additions, deletions: value.deletions, filesWithoutPatch: value.filesWithoutPatch };
}

function recap(run: Record<string, unknown>, publication: Publication, current: PullRequestOutcome, reviews: PullRequestOutcome["reviews"], observedAt: string, codeChangeMetrics: Record<string, unknown>) {
  const hasChangesRequested = reviews.some((review) => review.state.toUpperCase() === "CHANGES_REQUESTED");
  const hasApproval = reviews.some((review) => review.state.toUpperCase() === "APPROVED");
  return {
    schemaVersion: 1,
    runId: run.runId,
    jiraKey: run.jiraKey,
    observedAt,
    pullRequest: { number: current.number, url: current.url, state: current.state, isDraft: current.isDraft, candidateSha: publication.candidateSha, observedHeadSha: current.headSha, mergedAt: current.mergedAt, closedAt: current.closedAt, mergeCommitSha: current.mergeCommitSha, commits: current.commits },
    codeChangeMetrics,
    reviews,
    humanReview: hasChangesRequested ? "changes-requested-observed" : hasApproval ? "approval-observed" : "no-submitted-review-observed",
    intervention: current.headSha === publication.candidateSha ? "no-head-change-observed" : "head-change-observed-authorship-unknown",
    finalPreMergeHead: current.state.toUpperCase() === "MERGED" ? current.headSha : null,
    verificationAppliesToObservedHead: current.headSha === publication.candidateSha,
    findings: [
      ...(current.headSha !== publication.candidateSha ? [{ category: "candidate-drift", severity: "observation", detail: "The PR head differs from the verified candidate; this collector does not infer who changed it or whether the changed head was re-verified." }] : []),
      ...(current.state.toUpperCase() === "MERGED" ? [] : [{ category: "outcome-pending", severity: "observation", detail: "No merged outcome is recorded yet." }]),
      { category: "defect-adjudication", severity: "unknown", detail: "No missed verification defects or lessons are inferred automatically; add human-adjudicated findings through a future approved workflow." },
    ],
    limitations: ["Git commit author metadata is not used to infer human intervention.", "GitHub review accounts are recorded as observed review events, not classified as human or bot.", "A merge commit SHA is not treated as the PR pre-merge head SHA."],
  };
}

export async function collectOutcomes(input: { storagePath: string; repoId: string; repository: GitHubRepository; github: GitHubPublisher }): Promise<{ scanned: number; updated: number; unchanged: number }> {
  const repositoryDirectory = path.join(input.storagePath, input.repoId);
  const lockPath = path.join(repositoryDirectory, ".outcome-collector.lock");
  await fs.mkdir(repositoryDirectory, { recursive: true, mode: 0o700 });
  let lock: fs.FileHandle;
  try {
    lock = await fs.open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another outcome collector is already running for this repository");
    throw error;
  }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const jiraDirectories = await fs.readdir(repositoryDirectory, { withFileTypes: true });
    let scanned = 0;
    let updated = 0;
    let unchanged = 0;
    for (const jiraEntry of jiraDirectories) {
      if (!jiraEntry.isDirectory() || !/^[A-Z][A-Z0-9]+-\d+$/.test(jiraEntry.name)) continue;
      const jiraDirectory = path.join(repositoryDirectory, jiraEntry.name);
      const runEntries = await fs.readdir(jiraDirectory, { withFileTypes: true });
      for (const runEntry of runEntries) {
        if (!runEntry.isDirectory()) continue;
        const directory = path.join(jiraDirectory, runEntry.name);
        let manifest: Record<string, unknown>;
        let outcome: Record<string, unknown>;
        let publicationValue: Record<string, unknown>;
        try {
          [manifest, outcome, publicationValue] = await Promise.all([readJson(path.join(directory, "manifest.json")), readJson(path.join(directory, "outcome.json")), readJson(path.join(directory, "publication.json"))]);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (!isSuccessfulPublishedRun(manifest, outcome) || manifest.repoId !== input.repoId || manifest.jiraKey !== jiraEntry.name || manifest.runId !== runEntry.name) continue;
        scanned++;
        const publication = validatePublication(publicationValue);
        const current = await input.github.getPullRequestOutcome(input.repository, publication.pullRequest.number);
        if (current.url !== publication.pullRequest.url || current.number !== publication.pullRequest.number) throw new Error(`GitHub PR identity mismatch for run ${runEntry.name}`);
        const observedAt = new Date().toISOString();
        let codeChangeMetrics: Record<string, unknown> = { snapshots: { baselineSha: null, agentCandidateSha: publication.candidateSha, finalPreMergeHeadSha: current.state.toUpperCase() === "MERGED" ? current.headSha : null }, agentProducedChanges: null, postAgentNetChurn: null, reworkRatio: null, attribution: "unknown", reason: "Implementation baseline evidence is unavailable." };
        try {
          const implementation = await readJson(path.join(directory, "implement.json"));
          const baseSha = implementation.baseSha;
          if (typeof baseSha !== "string" || !/^[a-f0-9]{40,64}$/i.test(baseSha) || implementation.candidateSha !== publication.candidateSha) throw new Error("implementation snapshot identity is unavailable");
          const baselineToCandidate = await input.github.compareCommits(input.repository, baseSha, publication.candidateSha);
          const candidateToFinal = current.headSha === publication.candidateSha ? { status: "identical", aheadBy: 0, behindBy: 0, totalFiles: 0, additions: 0, deletions: 0, filesWithoutPatch: 0, complete: true } : await input.github.compareCommits(input.repository, publication.candidateSha, current.headSha);
          const agentProducedChanges = comparison(baselineToCandidate);
          const postAgentNetChurn = comparison(candidateToFinal);
          const agentLines = baselineToCandidate.additions + baselineToCandidate.deletions;
          const churnLines = candidateToFinal.additions + candidateToFinal.deletions;
          const comparable = agentProducedChanges !== null && postAgentNetChurn !== null;
          codeChangeMetrics = { snapshots: { baselineSha: baseSha, agentCandidateSha: publication.candidateSha, finalPreMergeHeadSha: current.state.toUpperCase() === "MERGED" ? current.headSha : null }, agentProducedChanges, postAgentNetChurn, reworkRatio: comparable && agentLines > 0 ? churnLines / agentLines : null, attribution: "unattributed-net-churn", reason: comparable ? null : "GitHub commit comparisons were incomplete or the candidate and final head are not directly comparable." };
        } catch {
          codeChangeMetrics.reason = "Commit comparison evidence could not be retrieved or validated.";
        }
        const report = recap(manifest, publication, current, current.reviews, observedAt, codeChangeMetrics);
        const reportHash = hash({ ...report, observedAt: undefined });
        const eventPath = path.join(directory, "lifecycle.jsonl");
        let priorHashes = new Set<string>();
        try {
          const contents = await fs.readFile(eventPath, "utf8");
          priorHashes = new Set(contents.split("\n").filter(Boolean).map((line) => {
            const event = JSON.parse(line) as { fingerprint?: string };
            return event.fingerprint ?? "";
          }));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (priorHashes.has(reportHash)) unchanged++;
        else {
          const handle = await fs.open(eventPath, "a", 0o600);
          try {
            await handle.writeFile(`${JSON.stringify({ schemaVersion: 1, type: "pull-request-observation", fingerprint: reportHash, observedAt, report })}\n`, "utf8");
            await handle.sync();
          } finally {
            await handle.close();
          }
          await fs.chmod(eventPath, 0o600);
          updated++;
        }
        const temporary = path.join(directory, `recap.json.${process.pid}.tmp`);
        await fs.writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
        await fs.rename(temporary, path.join(directory, "recap.json"));
        await fs.chmod(path.join(directory, "recap.json"), 0o600);
      }
    }
    return { scanned, updated, unchanged };
  } finally {
    await lock.close();
    await fs.unlink(lockPath).catch(() => undefined);
  }
}
