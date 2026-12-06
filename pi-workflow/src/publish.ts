import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { runCommand } from "./process.ts";
import { writeJson, writeText, type RunIdentity } from "./storage.ts";
import type { StageResult } from "./contracts.ts";
import type { JiraAdapter, JiraIssueSnapshot } from "./jira.ts";
import type { RepositoryInfo } from "./git.ts";
import { parseGitHubRemote, type GitHubPublisher, type GitHubRepository, type PullRequestRecord, type RequiredCheck } from "./github.ts";
import type { VerificationReport } from "./verification.ts";

export class PublicationBlockedError extends Error {}

export interface PublicationOptions {
  identity: RunIdentity;
  repository: RepositoryInfo;
  jira: JiraAdapter;
  jiraIssue: JiraIssueSnapshot;
  jiraKey: string;
  jiraUrl: string;
  jiraHost: string;
  baseSha: string;
  candidateSha: string;
  candidateTreeSha: string;
  bundleSha256: string;
  patchSha256: string;
  quality: StageResult;
  verification: StageResult;
  verificationReport: VerificationReport;
  publisher: GitHubPublisher;
  ciTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PublicationOutcome {
  pullRequest: PullRequestRecord;
  branch: string;
  checks: RequiredCheck[];
  reviewers: unknown[];
  summary: string;
}

function hashBytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(`${JSON.stringify(value, null, 2)}\n`).digest("hex");
}

function redact(value: string): string {
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]")
    .replace(/((?:_authToken|password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*)[^\s,;\"']+/gi, "$1[REDACTED]");
}

function publicLine(value: string, limit = 320): string {
  return redact(value).replace(/\[[^\]]*\]\([^)]*\)/g, "link omitted").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[<>`*_~|]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
  const value = JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Publication input is not a JSON object: ${path.basename(filePath)}`);
  return value as Record<string, unknown>;
}

async function verifyEvidenceArtifacts(directory: string, items: StageResult["evidence"]): Promise<void> {
  const verified = new Set<string>();
  for (const item of items) {
    if (verified.has(item.artifact)) continue;
    const data = await fs.readFile(path.join(directory, item.artifact));
    const actual = hashBytes(data);
    if (actual !== item.sha256) throw new Error(`Publication evidence hash mismatch: ${item.artifact}`);
    verified.add(item.artifact);
  }
}

async function remoteRef(repositoryPath: string, remote: string, ref: string): Promise<string | undefined> {
  const { stdout } = await runCommand("git", ["ls-remote", "--heads", remote, ref], { cwd: repositoryPath, timeoutMs: 60_000 });
  const rows = stdout.trim().split("\n").filter(Boolean);
  if (rows.length === 0) return undefined;
  if (rows.length !== 1) throw new Error(`Remote returned ambiguous ref results for ${ref}`);
  const match = rows[0].match(/^([a-f0-9]{40,64})\s+(.+)$/i);
  if (!match || match[2] !== ref) throw new Error(`Remote returned malformed ref data for ${ref}`);
  return match[1];
}

function hasRequiredChecks(checks: RequiredCheck[]): boolean {
  return checks.length > 0 && checks.every((check) => check.bucket === "pass");
}

function hasFailedChecks(checks: RequiredCheck[]): boolean {
  return checks.some((check) => ["fail", "cancel"].includes(check.bucket));
}

async function verifyPullRequest(publisher: GitHubPublisher, repository: GitHubRepository, number: number, candidateSha: string, baseBranch: string): Promise<PullRequestRecord> {
  const pullRequest = await publisher.getPullRequest(repository, number);
  if (pullRequest.state !== "OPEN" || pullRequest.headSha !== candidateSha || pullRequest.baseBranch !== baseBranch) throw new PublicationBlockedError("Pull request state, head SHA, or base branch changed during publication");
  return pullRequest;
}

async function restoreDraftIfUnchanged(publisher: GitHubPublisher, repository: GitHubRepository, number: number, candidateSha: string, baseBranch: string): Promise<boolean> {
  try {
    const current = await publisher.getPullRequest(repository, number);
    if (current.state !== "OPEN" || current.headSha !== candidateSha || current.baseBranch !== baseBranch || current.isDraft) return false;
    await publisher.markDraft(repository, number);
    return true;
  } catch {
    return false;
  }
}

export async function publishCandidate(options: PublicationOptions): Promise<PublicationOutcome> {
  const { identity, repository, jiraIssue, jiraKey, jiraUrl, baseSha, candidateSha, quality, verification } = options;
  const githubRepository = parseGitHubRemote(repository.remote);
  const branch = `pi-workflow/${jiraKey.toLowerCase()}-${identity.runId.slice(-8).toLowerCase()}`;
  const progress: Record<string, unknown> = { schemaVersion: 1, runId: identity.runId, jiraKey, githubRepository, branch, baseSha, candidateSha, branchPush: "NOT_STARTED", draftPullRequest: null, becameReady: false, lastKnownPullRequest: null, requiredChecks: [] };
  const saveProgress = async () => writeJson(identity, "publication-progress.json", progress);
  await saveProgress();

  if (quality.status !== "PASS" || verification.status !== "PASS" || quality.candidateSha !== candidateSha || verification.candidateSha !== candidateSha) throw new PublicationBlockedError("Publication requires passing Quality and Verification reports for the exact candidate SHA");
  if (!/^[a-f0-9]{40,64}$/i.test(baseSha) || !/^[a-f0-9]{40,64}$/i.test(candidateSha)) throw new Error("Publication candidate identity is malformed");
  await verifyEvidenceArtifacts(identity.directory, [...quality.evidence, ...verification.evidence]);
  const candidate = await readJson(path.join(identity.directory, "candidate.json"));
  if (candidate.jiraKey !== jiraKey || candidate.baseSha !== baseSha || candidate.candidateSha !== candidateSha || candidate.bundleSha256 !== options.bundleSha256 || candidate.patchSha256 !== options.patchSha256 || candidate.treeSha !== options.candidateTreeSha) throw new Error("Candidate manifest does not match the passing stage reports");
  const bundle = await fs.readFile(path.join(identity.directory, "candidate.bundle"));
  const patch = await fs.readFile(path.join(identity.directory, "implementation.patch"));
  if (hashBytes(bundle) !== options.bundleSha256 || hashBytes(patch) !== options.patchSha256) throw new Error("Candidate bundle or source diff hash changed before publication");
  await runCommand("git", ["bundle", "verify", path.join(identity.directory, "candidate.bundle")], { cwd: repository.path, timeoutMs: 30_000 });
  const candidateTree = (await runCommand("git", ["rev-parse", `${candidateSha}^{tree}`], { cwd: repository.path })).stdout.trim();
  if (candidateTree !== options.candidateTreeSha) throw new Error("Candidate tree does not match the captured candidate manifest");
  const storedQuality = await readJson(path.join(identity.directory, "quality.json"));
  const storedVerification = await readJson(path.join(identity.directory, "verify.json"));
  const storedReport = await readJson(path.join(identity.directory, "verification-report.json"));
  if (hashJson(storedQuality) !== hashJson(quality) || hashJson(storedVerification) !== hashJson(verification) || hashJson(storedReport) !== hashJson(options.verificationReport)) throw new Error("Stored Quality or Verification evidence differs from the validated stage results");
  if (storedQuality.status !== "PASS" || storedQuality.candidateSha !== candidateSha || storedVerification.status !== "PASS" || storedVerification.candidateSha !== candidateSha || storedReport.candidateSha !== candidateSha || storedReport.verdict !== "READY_FOR_HUMAN_REVIEW") throw new Error("Stored Quality or Verification reports do not establish readiness for this candidate");
  const criteria = Array.isArray(storedReport.criteria) ? storedReport.criteria : [];
  const mandatoryIds = verification.checks.filter((check) => check.mandatory && check.id.startsWith("verify-AC-")).map((check) => check.id.slice("verify-".length));
  const verifiedIds = new Set(criteria.filter((item) => !!item && typeof item === "object" && (item as Record<string, unknown>).status === "VERIFIED").map((item) => (item as Record<string, unknown>).criterionId));
  const totalMandatory = mandatoryIds.length;
  if (mandatoryIds.some((id) => !verifiedIds.has(id))) throw new Error("Verification report acceptance-criterion coverage does not match its trusted stage checks");
  const mandatoryCriteria = mandatoryIds.map((id) => criteria.find((item) => !!item && typeof item === "object" && (item as Record<string, unknown>).criterionId === id)).filter(Boolean);

  const jiraCurrent = await options.jira.fetchIssue(jiraKey, options.jiraHost, repository.path);
  if (hashJson(jiraCurrent) !== hashJson(jiraIssue)) throw new PublicationBlockedError("Jira issue changed after verification; start a fresh run before publishing");
  const baseRef = `refs/heads/${repository.baseBranch}`;
  const currentBase = await remoteRef(repository.path, repository.remote, baseRef);
  if (!currentBase || currentBase !== baseSha) throw new PublicationBlockedError("Target branch moved after verification; candidate is stale and was not published");
  await runCommand("git", ["check-ref-format", `refs/heads/${branch}`], { cwd: repository.path });
  await options.publisher.validateAccess(githubRepository);
  const existingPullRequests = await options.publisher.listOpenPullRequests(githubRepository, jiraKey);
  if (existingPullRequests.length) throw new PublicationBlockedError(`An open pull request already references ${jiraKey}; no duplicate PR was created`);
  const branchRef = `refs/heads/${branch}`;
  if (await remoteRef(repository.path, repository.remote, branchRef)) throw new PublicationBlockedError(`Run-owned branch ${branch} already exists; it will not be overwritten`);
  if (await remoteRef(repository.path, repository.remote, baseRef) !== baseSha) throw new PublicationBlockedError("Target branch moved during publication preflight; candidate is stale and was not pushed");

  const push = await runCommand("git", ["push", "--porcelain", `--force-with-lease=${branchRef}:`, repository.remote, `${candidateSha}:${branchRef}`], { cwd: repository.path, timeoutMs: 120_000 });
  progress.branchPush = "PUSHED";
  progress.pushSummary = publicLine(push.stderr || push.stdout, 1000);
  await saveProgress();
  if (await remoteRef(repository.path, repository.remote, branchRef) !== candidateSha) throw new PublicationBlockedError("Pushed run-owned branch does not resolve to the verified candidate SHA");

  const checksPassed = quality.checks.filter((check) => check.mandatory && check.status === "PASS");
  const residualRiskCount = options.verificationReport.residualRisks.length;
  const title = publicLine(`${jiraKey}: ${jiraIssue.summary}`, 180);
  const body = [
    `## Summary`,
    publicLine(jiraIssue.summary),
    ``,
    `Jira: ${jiraUrl}`,
    ``,
    `## Candidate`,
    `Base SHA: \`${baseSha}\``,
    `Candidate SHA: \`${candidateSha}\``,
    ``,
    `## Local quality evidence`,
    `Mandatory checks passed: ${checksPassed.map((check) => publicLine(check.id, 100)).join(", ")}`,
    ``,
    `## Independent verification`,
    `Acceptance criteria verified: ${mandatoryCriteria.length}/${totalMandatory}`,
    ``,
    `## Residual risks`,
    residualRiskCount ? `${residualRiskCount} residual risk(s) identified; details remain in private run artifacts for human review.` : "None reported.",
  ].join("\n");
  const bodyPath = path.join(identity.directory, "publication-body.md");
  await writeText(identity, "publication-body.md", body);
  const pullRequestRef = await options.publisher.createDraftPullRequest(githubRepository, repository.baseBranch, branch, title, bodyPath);
  progress.draftPullRequest = { number: pullRequestRef.number, url: pullRequestRef.url };
  await saveProgress();
  const pullRequest = await verifyPullRequest(options.publisher, githubRepository, pullRequestRef.number, candidateSha, repository.baseBranch);
  if (!pullRequest.isDraft) throw new PublicationBlockedError("New pull request was not created as a draft");
  progress.lastKnownPullRequest = pullRequest;
  await saveProgress();

  const timeoutMs = options.ciTimeoutMs ?? 30 * 60 * 1000;
  const pollIntervalMs = options.pollIntervalMs ?? 10_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  let requiredChecks: RequiredCheck[] = [];
  while (true) {
    await verifyPullRequest(options.publisher, githubRepository, pullRequest.number, candidateSha, repository.baseBranch);
    requiredChecks = await options.publisher.requiredChecks(githubRepository, pullRequest.number);
    progress.requiredChecks = requiredChecks;
    await saveProgress();
    if (hasFailedChecks(requiredChecks)) throw new PublicationBlockedError("One or more required CI checks failed or were cancelled");
    if (hasRequiredChecks(requiredChecks)) break;
    if (Date.now() >= deadline) throw new PublicationBlockedError(requiredChecks.length === 0 ? "No required CI checks were discoverable before the publication timeout" : "Timed out waiting for every required CI check to pass");
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  const jiraBeforeReady = await options.jira.fetchIssue(jiraKey, options.jiraHost, repository.path);
  if (hashJson(jiraBeforeReady) !== hashJson(jiraIssue)) throw new PublicationBlockedError("Jira issue changed while required CI was running; draft PR remains unpublished as ready");
  if (await remoteRef(repository.path, repository.remote, baseRef) !== baseSha) throw new PublicationBlockedError("Target branch moved while required CI was running; draft PR remains unpublished as ready");
  await verifyPullRequest(options.publisher, githubRepository, pullRequest.number, candidateSha, repository.baseBranch);
  try {
    progress.readyAttempted = true;
    await saveProgress();
    await options.publisher.markReady(githubRepository, pullRequest.number);
    progress.becameReady = true;
    await saveProgress();
    const readyPullRequest = await verifyPullRequest(options.publisher, githubRepository, pullRequest.number, candidateSha, repository.baseBranch);
    if (readyPullRequest.isDraft) throw new PublicationBlockedError("GitHub did not mark the pull request ready for review");
    const finalChecks = await options.publisher.requiredChecks(githubRepository, pullRequest.number);
    progress.requiredChecks = finalChecks;
    if (finalChecks.length === 0 || !hasRequiredChecks(finalChecks)) throw new PublicationBlockedError("Required CI evidence changed after the pull request became ready");
    const finalBase = await remoteRef(repository.path, repository.remote, baseRef);
    if (finalBase !== baseSha) throw new PublicationBlockedError("Target branch moved before publication completed");
    const finalJira = await options.jira.fetchIssue(jiraKey, options.jiraHost, repository.path);
    if (hashJson(finalJira) !== hashJson(jiraIssue)) throw new PublicationBlockedError("Jira issue changed before publication completed");
    const finalPullRequest = await verifyPullRequest(options.publisher, githubRepository, pullRequest.number, candidateSha, repository.baseBranch);
    if (finalPullRequest.isDraft) throw new PublicationBlockedError("Pull request returned to draft before publication completed");
    if (finalPullRequest.reviewRequests.length === 0) throw new PublicationBlockedError("No GitHub review requests remain; configure Code Owners or reviewer routing before publication");
    progress.lastKnownPullRequest = finalPullRequest;
    progress.reviewRequests = finalPullRequest.reviewRequests;
    await saveProgress();
    const publication = {
      schemaVersion: 1,
      runId: identity.runId,
      jiraKey,
      baseSha,
      candidateSha,
      branch,
      pullRequest: { number: finalPullRequest.number, url: finalPullRequest.url, title: finalPullRequest.title, state: finalPullRequest.state, isDraft: finalPullRequest.isDraft, headSha: finalPullRequest.headSha, baseBranch: finalPullRequest.baseBranch, baseSha: finalPullRequest.baseSha },
      requiredChecks: finalChecks,
      reviewRequests: finalPullRequest.reviewRequests,
      createdAt: new Date().toISOString(),
    };
    await writeJson(identity, "publication.json", publication);
    const summary = `Draft PR #${finalPullRequest.number} passed required CI, is ready for review, and requests ${finalPullRequest.reviewRequests.length} reviewer(s) at ${candidateSha}`;
    return { pullRequest: finalPullRequest, branch, checks: finalChecks, reviewers: finalPullRequest.reviewRequests, summary };
  } catch (error) {
    const restored = await restoreDraftIfUnchanged(options.publisher, githubRepository, pullRequest.number, candidateSha, repository.baseBranch);
    progress.draftRestoredAfterFailure = restored;
    progress.postReadyFailure = error instanceof Error ? redact(error.message) : redact(String(error));
    await saveProgress();
    throw error;
  }
}
