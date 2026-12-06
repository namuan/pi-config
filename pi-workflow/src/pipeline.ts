import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Stage, StageResult } from "./contracts.ts";
import type { WorkflowDependencies, WorkflowInput } from "./orchestrator.ts";
import type { RunIdentity } from "./storage.ts";
import { writeJson } from "./storage.ts";
import { CleanupFailure } from "./cleanup.ts";
import { captureChanges, createCandidate } from "./candidate.ts";
import type { JiraAdapter, JiraIssueSnapshot } from "./jira.ts";
import type { PiRunner } from "./pi-runner.ts";
import { analyzeFailure } from "./failure-analysis.ts";
import { GitWorktreeManager, type RepositoryInfo, type WorkspaceManager, type WorkspaceSnapshot } from "./git.ts";
import { runCommand } from "./process.ts";
import { runQualityGates } from "./quality.ts";
import { validateVerificationReport, type VerificationReport } from "./verification.ts";
import { GhCliPublisher, type GitHubPublisher } from "./github.ts";
import { PublicationBlockedError, publishCandidate } from "./publish.ts";

interface AcceptanceCriterion {
  id: string;
  requirement: string;
  source: string;
  mandatory: boolean;
}

interface PrecapReport {
  schemaVersion: 1;
  verdict: string;
  objective: string;
  criteria: AcceptanceCriterion[];
  questions: Array<{ question: string; why: string; evidence: string; blocks: boolean }>;
  assumptions: string[];
  sourceFindings: Array<{ path: string; location: string; finding: string }>;
  risks: Array<{ category: string; description: string; severity: string }>;
}

interface PlanReport {
  schemaVersion: 1;
  verdict: string;
  scope: string;
  steps: Array<{ id: string; description: string; areas: string[] }>;
  criteriaVerification: Array<{ criterionId: string; method: string; scenario: string; expected: string; environment: string }>;
  qualityCommands: Array<{ id: string; argv: string[]; reason: string }>;
  risks: Array<{ description: string; mitigation: string }>;
  blockers: string[];
}

interface ImplementationReport {
  schemaVersion: 1;
  status: string;
  summary: string;
  unresolvedBlockers: string[];
  planDeviations: Array<{ stepId: string; reason: string }>;
  verificationNotes: string[];
  testsAddedOrUpdated: string[];
}

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseReport<T>(text: string, stage: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${stage} returned malformed JSON; expected one JSON object and no prose`);
  }
  if (!record(parsed)) throw new Error(`${stage} returned a non-object report`);
  return parsed as T;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(`${JSON.stringify(value, null, 2)}\n`).digest("hex");
}

function evidence(id: string, artifact: string, value: unknown, description: string, kind: "jira" | "source" | "observation" = "observation") {
  return { id, kind, artifact, sha256: hashJson(value), description };
}

function result(identity: RunIdentity, input: WorkflowInput, stage: Stage, status: StageResult["status"], summary: string, checks: StageResult["checks"], findings: StageResult["findings"] = [], evidenceItems: StageResult["evidence"] = [], baseSha?: string, candidateSha?: string): StageResult {
  const now = new Date().toISOString();
  return { schemaVersion: 1, runId: identity.runId, jiraKey: input.jiraKey, stage, status, summary, startedAt: now, endedAt: new Date().toISOString(), baseSha, candidateSha, checks, findings, improvements: [], evidence: evidenceItems, artifacts: [] };
}

function template(name: "precap" | "plan" | "implement" | "verify", data: unknown): Promise<string> {
  return fs.readFile(path.join(moduleDirectory, "..", "prompts", `${name}.md`), "utf8").then((text) => text.replace(name === "precap" ? "{{JIRA}}" : "{{CONTEXT}}", JSON.stringify(data, null, 2)));
}

function validatePrecap(report: PrecapReport): void {
  const allowed = ["READY_FOR_IMPLEMENTATION", "REQUIREMENTS_CLARIFICATION_REQUIRED", "TECHNICAL_INVESTIGATION_REQUIRED", "ARCHITECTURAL_APPROVAL_REQUIRED", "TICKET_DECOMPOSITION_REQUIRED", "BLOCKED_BY_DEPENDENCY"];
  if (report.schemaVersion !== 1 || !allowed.includes(report.verdict) || typeof report.objective !== "string" || !Array.isArray(report.criteria) || !Array.isArray(report.questions) || !Array.isArray(report.assumptions) || !Array.isArray(report.sourceFindings) || !Array.isArray(report.risks)) throw new Error("Precap report does not match schema version 1");
  const ids = new Set<string>();
  for (const criterion of report.criteria) {
    if (!/^AC-\d{2,}$/.test(criterion.id) || ids.has(criterion.id) || !criterion.requirement.trim() || !criterion.source.trim() || typeof criterion.mandatory !== "boolean") throw new Error("Precap acceptance criteria must have unique AC IDs, provenance, and non-empty requirements");
    ids.add(criterion.id);
  }
  for (const question of report.questions) if (typeof question.question !== "string" || typeof question.blocks !== "boolean") throw new Error("Precap question is malformed");
  if (report.verdict === "READY_FOR_IMPLEMENTATION" && (!report.objective.trim() || !report.criteria.some((criterion) => criterion.mandatory) || report.questions.some((question) => question.blocks))) throw new Error("Precap cannot be ready without an objective, mandatory criterion, and no blocking questions");
}

function validateImplementation(report: ImplementationReport, plan: PlanReport): void {
  if (report.schemaVersion !== 1 || !["IMPLEMENTED", "BLOCKED"].includes(report.status) || typeof report.summary !== "string" || !Array.isArray(report.unresolvedBlockers) || !Array.isArray(report.planDeviations) || !Array.isArray(report.verificationNotes) || !Array.isArray(report.testsAddedOrUpdated)) throw new Error("Implementation report does not match schema version 1");
  if (!report.summary.trim() || [...report.unresolvedBlockers, ...report.verificationNotes, ...report.testsAddedOrUpdated].some((item) => typeof item !== "string")) throw new Error("Implementation report contains malformed text fields");
  const stepIds = new Set(plan.steps.map((step) => step.id));
  for (const deviation of report.planDeviations) if (!deviation.stepId || !stepIds.has(deviation.stepId) || !deviation.reason?.trim()) throw new Error("Implementation deviations must refer to an approved plan step and explain the reason");
}

function validatePlan(report: PlanReport, criteria: AcceptanceCriterion[]): string[] {
  const allowed = ["PLAN_READY", "BLOCKED"];
  if (report.schemaVersion !== 1 || !allowed.includes(report.verdict) || typeof report.scope !== "string" || !Array.isArray(report.steps) || !Array.isArray(report.criteriaVerification) || !Array.isArray(report.qualityCommands) || !Array.isArray(report.risks) || !Array.isArray(report.blockers)) throw new Error("Plan report does not match schema version 1");
  const stepIds = new Set<string>();
  for (const step of report.steps) {
    if (!/^STEP-\d{2,}$/.test(step.id) || stepIds.has(step.id) || !step.description.trim() || !Array.isArray(step.areas) || step.areas.some((area) => typeof area !== "string" || !area.trim())) throw new Error("Plan steps must have unique IDs, descriptions, and valid affected areas");
    stepIds.add(step.id);
  }
  for (const item of report.criteriaVerification) {
    if (typeof item.criterionId !== "string" || typeof item.method !== "string" || typeof item.scenario !== "string" || typeof item.expected !== "string" || typeof item.environment !== "string") throw new Error("Plan criterion verification entries are malformed");
  }
  for (const command of report.qualityCommands) {
    if (!command.id?.trim() || !Array.isArray(command.argv) || command.argv.length === 0 || command.argv.some((argument) => typeof argument !== "string" || !argument.trim())) throw new Error("Plan quality commands must use non-empty argv arrays");
  }
  const byId = new Map<string, number>();
  for (const item of report.criteriaVerification) byId.set(item.criterionId, (byId.get(item.criterionId) ?? 0) + 1);
  const missing = criteria.filter((criterion) => criterion.mandatory && (byId.get(criterion.id) !== 1 || !report.criteriaVerification.find((item) => item.criterionId === criterion.id && item.method.trim() && item.scenario.trim() && item.expected.trim()))).map((criterion) => `${criterion.id} has no complete verification method`);
  const unknown = report.criteriaVerification.filter((item) => !criteria.some((criterion) => criterion.id === item.criterionId)).map((item) => `${item.criterionId} is not in frozen requirements`);
  return [...missing, ...unknown];
}

export interface CleanupWorkspace {
  resource: string;
  snapshot?: WorkspaceSnapshot;
  discard: boolean;
}

export async function removeOwnedWorkspaces(manager: WorkspaceManager, repository: RepositoryInfo, runDirectory: string, workspaces: CleanupWorkspace[]): Promise<{ removed: string[]; failures: Array<{ resource: string; message: string; path?: string; preservedPath?: string }> }> {
  const removed: string[] = [];
  const failures: Array<{ resource: string; message: string; path?: string; preservedPath?: string }> = [];
  for (const workspace of workspaces) {
    if (!workspace.snapshot) continue;
    const target = path.resolve(workspace.snapshot.path);
    const relative = path.relative(path.resolve(runDirectory), target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      failures.push({ resource: workspace.resource, path: target, message: "Workspace is outside the run-owned directory; it was not removed" });
      continue;
    }
    try {
      await manager.remove(repository, workspace.snapshot.path, workspace.discard);
      removed.push(workspace.resource);
    } catch (error) {
      let preservedPath: string | undefined;
      try {
        await fs.access(target);
        preservedPath = target;
      } catch {
      }
      failures.push({ resource: workspace.resource, path: target, preservedPath, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { removed, failures };
}

export interface PipelineOptions {
  jira: JiraAdapter;
  pi: PiRunner;
  repository: RepositoryInfo;
  workspace?: WorkspaceManager;
  publisher?: GitHubPublisher;
  publication?: { ciTimeoutMs?: number; pollIntervalMs?: number; sleep?: (ms: number) => Promise<void> };
}

export function createPipeline(options: PipelineOptions): WorkflowDependencies {
  let issue: JiraIssueSnapshot | undefined;
  let precap: PrecapReport | undefined;
  let approvedPlan: PlanReport | undefined;
  let planEvidence: ReturnType<typeof evidence> | undefined;
  let jiraEvidence: ReturnType<typeof evidence> | undefined;
  let precapEvidence: ReturnType<typeof evidence> | undefined;
  let discardWorkspaceChanges = false;
  let workspaceSnapshot: WorkspaceSnapshot | undefined;
  let qualityWorkspaceSnapshot: WorkspaceSnapshot | undefined;
  let candidateSnapshot: { baseSha: string; candidateSha: string; treeSha: string; bundleSha256: string; patchSha256: string; changedFiles: string[] } | undefined;
  let qualityStageResult: StageResult | undefined;
  let verificationStageResult: StageResult | undefined;
  let verificationWorkspaceSnapshot: WorkspaceSnapshot | undefined;
  let repositoryEvidence: ReturnType<typeof evidence> | undefined;
  const workspaceManager = options.workspace ?? new GitWorktreeManager();

  return {
    diagnose: async (identity, failedStage, failure) => {
      const status = failure && typeof failure === "object" && "status" in failure && ["FAIL", "BLOCKED", "ERROR", "CANCELLED"].includes(String(failure.status)) ? failure.status as StageResult["status"] : "ERROR";
      const ownedWorkspace = path.join(identity.directory, "worktree");
      const cwd = workspaceSnapshot && path.resolve(workspaceSnapshot.path) === path.resolve(ownedWorkspace) ? ownedWorkspace : options.repository.path;
      return analyzeFailure({ identity, stage: failedStage, status, failure, pi: options.pi, cwd });
    },
    execute: async (stage, identity, input) => {
      if (stage === "initialise") {
        workspaceSnapshot = await workspaceManager.create(options.repository, path.join(identity.directory, "worktree"));
        const repositorySnapshot = { path: options.repository.path, remote: options.repository.remote, baseBranch: options.repository.baseBranch, baseSha: workspaceSnapshot.baseSha, workspace: workspaceSnapshot.path };
        repositoryEvidence = evidence("repository", "repository.json", repositorySnapshot, "Fresh detached worktree created from the fetched origin default branch");
        issue = await options.jira.fetchIssue(input.jiraKey, input.jiraHost, workspaceSnapshot.path);
        await writeJson(identity, "jira.json", issue);
        await writeJson(identity, "repository.json", repositorySnapshot);
        jiraEvidence = evidence("jira-snapshot", "jira.json", issue, "Jira issue snapshot returned by the Jira adapter", "jira");
        const check = { id: "inputs-resolved", description: "Repository, default branch, and Jira issue resolved", mandatory: true, status: "PASS" as const, evidenceIds: ["repository", "jira-snapshot"] };
        return result(identity, input, stage, "PASS", `Read-only inputs captured for ${issue.key}: ${issue.summary}`, [check], [], [repositoryEvidence, jiraEvidence], workspaceSnapshot.baseSha);
      }

      if (stage === "precap") {
        if (!issue || !jiraEvidence || !workspaceSnapshot || !repositoryEvidence) throw new Error("Initialise must pass before Precap");
        const prompt = await template("precap", issue);
        precap = parseReport<PrecapReport>(await options.pi.run(prompt, workspaceSnapshot.path), "Precap");
        validatePrecap(precap);
        await writeJson(identity, "precap-report.json", precap);
        if (precap.verdict === "READY_FOR_IMPLEMENTATION") {
          const requirements = { schemaVersion: 1, jiraKey: input.jiraKey, jiraSnapshotHash: jiraEvidence.sha256, baseSha: workspaceSnapshot.baseSha, criteria: precap.criteria };
          await writeJson(identity, "requirements.json", requirements);
        }
        precapEvidence = evidence("precap-report", "precap-report.json", precap, "Structured Precap report from a fresh read-only Pi session", "observation");
        const status = precap.verdict === "READY_FOR_IMPLEMENTATION" ? "PASS" : "BLOCKED";
        const check = { id: "definition-of-ready", description: "Ticket has testable mandatory acceptance criteria and no blocking questions", mandatory: true, status: status === "PASS" ? "PASS" as const : "UNVERIFIED" as const, evidenceIds: ["jira-snapshot", "precap-report"] };
        const findings = precap.questions.filter((question) => question.blocks).map((question, index) => ({ id: `PRECAP-${index + 1}`, severity: "high" as const, category: "requirements", description: question.question, blocking: true, evidenceIds: ["precap-report"] }));
        return result(identity, input, stage, status, `${precap.verdict}: ${precap.objective || "Precap did not establish a clear objective"}`, [check], findings, [jiraEvidence, repositoryEvidence, precapEvidence], workspaceSnapshot.baseSha);
      }

      if (stage === "plan") {
        if (!issue || !precap || !precapEvidence || !jiraEvidence || !repositoryEvidence || !workspaceSnapshot) throw new Error("Precap must pass before Plan");
        const prompt = await template("plan", { jira: issue, requirements: precap.criteria, precap });
        approvedPlan = parseReport<PlanReport>(await options.pi.run(prompt, workspaceSnapshot.path), "Plan");
        const coverageFailures = validatePlan(approvedPlan, precap.criteria);
        await writeJson(identity, "plan-report.json", approvedPlan);
        const blockers = [...approvedPlan.blockers, ...coverageFailures];
        const status = approvedPlan.verdict === "PLAN_READY" && blockers.length === 0 && approvedPlan.steps.length > 0 ? "PASS" : "BLOCKED";
        planEvidence = evidence("plan-report", "plan-report.json", approvedPlan, "Structured Plan report from a fresh read-only Pi session", "observation");
        const check = { id: "verification-plan-complete", description: "Every mandatory acceptance criterion has a feasible planned verification", mandatory: true, status: status === "PASS" ? "PASS" as const : "UNVERIFIED" as const, evidenceIds: ["jira-snapshot", "precap-report", "plan-report"] };
        const findings = blockers.map((description, index) => ({ id: `PLAN-${index + 1}`, severity: "high" as const, category: "planning", description, blocking: true, evidenceIds: ["plan-report"] }));
        return result(identity, input, stage, status, status === "PASS" ? `Plan ready: ${approvedPlan.steps.length} steps cover all ${precap.criteria.filter((criterion) => criterion.mandatory).length} mandatory criteria` : "Plan is blocked or does not cover every mandatory criterion", [check], findings, [jiraEvidence, repositoryEvidence, precapEvidence, planEvidence], workspaceSnapshot.baseSha);
      }

      if (stage === "implement") {
        if (!issue || !precap || !approvedPlan || !precapEvidence || !planEvidence || !jiraEvidence || !repositoryEvidence || !workspaceSnapshot) throw new Error("Precap and Plan must pass before Implementation");
        discardWorkspaceChanges = true;
        const prompt = await template("implement", { jira: issue, requirements: precap.criteria, plan: approvedPlan });
        let response: string;
        try {
          response = await options.pi.run(prompt, workspaceSnapshot.path, "implementation");
        } catch (error) {
          await captureChanges(workspaceSnapshot.path, workspaceSnapshot.baseSha, identity);
          throw error;
        }
        const captured = await captureChanges(workspaceSnapshot.path, workspaceSnapshot.baseSha, identity);
        const implementation = parseReport<ImplementationReport>(response, "Implementation");
        validateImplementation(implementation, approvedPlan);
        await writeJson(identity, "implementation-report.json", implementation);
        const blockers = [...implementation.unresolvedBlockers, ...implementation.planDeviations.map((deviation) => `${deviation.stepId}: ${deviation.reason}`)];
        const canCreateCandidate = implementation.status === "IMPLEMENTED" && blockers.length === 0 && captured.files.length > 0;
        const candidate = canCreateCandidate ? await createCandidate(options.repository.path, workspaceSnapshot.path, workspaceSnapshot.baseSha, identity) : undefined;
        if (candidate) {
          candidateSnapshot = { baseSha: workspaceSnapshot.baseSha, candidateSha: candidate.candidateSha, treeSha: candidate.treeSha, bundleSha256: candidate.bundleSha256, patchSha256: captured.patchSha256, changedFiles: captured.files };
          await writeJson(identity, "candidate.json", { schemaVersion: 1, jiraKey: input.jiraKey, baseSha: workspaceSnapshot.baseSha, candidateSha: candidate.candidateSha, treeSha: candidate.treeSha, patchSha256: captured.patchSha256, bundleSha256: candidate.bundleSha256, changedFiles: captured.files });
        }
        const reportEvidence = evidence("implementation-report", "implementation-report.json", implementation, "Structured implementation completion report from a fresh write-enabled Pi session", "observation");
        const changedEvidence = captured.files.length ? { id: "implementation-patch", kind: "source" as const, artifact: "implementation.patch", sha256: captured.patchSha256, description: "Binary-safe diff of all staged candidate changes against the fetched base" } : undefined;
        const candidateEvidence = candidate ? { id: "candidate-bundle", kind: "observation" as const, artifact: "candidate.bundle", sha256: candidate.bundleSha256, candidateSha: candidate.candidateSha, description: "Verified Git bundle containing the immutable candidate commit" } : undefined;
        const evidenceItems = [jiraEvidence, repositoryEvidence, precapEvidence, planEvidence, reportEvidence, changedEvidence, candidateEvidence].filter((item) => item !== undefined);
        const failures = [...blockers];
        if (implementation.status !== "IMPLEMENTED") failures.push("Implementation reported BLOCKED");
        if (captured.files.length === 0) failures.push("Implementation produced no candidate changes");
        const status = canCreateCandidate ? "PASS" : "BLOCKED";
        const check = { id: "implementation-candidate-captured", description: "Scoped implementation matches the approved plan and is captured as an immutable candidate", mandatory: true, status: status === "PASS" ? "PASS" as const : "UNVERIFIED" as const, evidenceIds: evidenceItems.map((item) => item.id) };
        const findings = failures.map((description, index) => ({ id: `IMPLEMENT-${index + 1}`, severity: "high" as const, category: "implementation", description, blocking: true, evidenceIds: ["implementation-report"] }));
        const stageResult = result(identity, input, stage, status, status === "PASS" ? implementation.summary : "Implementation is blocked; inspect the report and preserved patch", [check], findings, evidenceItems, workspaceSnapshot.baseSha, candidate?.candidateSha);
        stageResult.artifacts = ["implementation-report.json", ...(captured.files.length ? ["implementation.patch"] : []), ...(candidate ? ["candidate.json", "candidate.bundle"] : [])];
        return stageResult;
      }

      if (stage === "quality") {
        if (!workspaceSnapshot || !candidateSnapshot || !approvedPlan) throw new Error("A passing Implementation candidate and approved Plan are required before Quality gates");
        const bundlePath = path.join(identity.directory, "candidate.bundle");
        const bundle = await fs.readFile(bundlePath);
        if (createHash("sha256").update(bundle).digest("hex") !== candidateSnapshot.bundleSha256) throw new Error("Candidate bundle hash does not match the captured implementation snapshot");
        await runCommand("git", ["bundle", "verify", bundlePath], { cwd: options.repository.path, timeoutMs: 30_000 });
        qualityWorkspaceSnapshot = await workspaceManager.createCandidate(options.repository, path.join(identity.directory, "quality-worktree"), candidateSnapshot.candidateSha);
        try {
          const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: qualityWorkspaceSnapshot.path })).stdout.trim();
          if (head !== candidateSnapshot.candidateSha) throw new Error("Quality workspace HEAD does not match the immutable candidate SHA");
          const quality = await runQualityGates(options.repository.path, qualityWorkspaceSnapshot.path, candidateSnapshot.baseSha, candidateSnapshot.candidateSha, approvedPlan.qualityCommands, identity);
          const bundleEvidence = { id: "quality-candidate", kind: "observation" as const, artifact: "candidate.bundle", sha256: candidateSnapshot.bundleSha256, candidateSha: candidateSnapshot.candidateSha, description: "Quality gates executed in a detached worktree at this immutable candidate" };
          const patchEvidence = { id: "implementation-patch", kind: "source" as const, artifact: "implementation.patch", sha256: candidateSnapshot.patchSha256, candidateSha: candidateSnapshot.candidateSha, description: "Binary-safe implementation diff examined by the independent verifier" };
          const stageResult = result(identity, input, stage, quality.status, quality.summary, quality.checks, quality.findings, [...quality.evidence, bundleEvidence, patchEvidence], candidateSnapshot.baseSha, candidateSnapshot.candidateSha);
          stageResult.artifacts = [...quality.artifacts, "candidate.bundle", "implementation.patch"];
          qualityStageResult = stageResult;
          return stageResult;
        } finally {
          await workspaceManager.remove(options.repository, qualityWorkspaceSnapshot.path, true);
          qualityWorkspaceSnapshot = undefined;
        }
      }

      if (stage === "verify") {
        if (!issue || !precap || !approvedPlan || !planEvidence || !candidateSnapshot || !qualityStageResult || qualityStageResult.status !== "PASS") throw new Error("A passing Quality stage and frozen requirements are required before independent verification");
        if (qualityStageResult.candidateSha !== candidateSnapshot.candidateSha) throw new Error("Quality evidence is not bound to the implementation candidate");
        const bundlePath = path.join(identity.directory, "candidate.bundle");
        const patchPath = path.join(identity.directory, "implementation.patch");
        const commandsPath = path.join(identity.directory, "quality-commands.json");
        const qualityReportPath = path.join(identity.directory, "quality-report.json");
        const artifactHashes = new Map<string, string>();
        for (const artifact of ["candidate.bundle", "implementation.patch", "quality-commands.json", "quality-report.json"]) {
          const data = await fs.readFile(path.join(identity.directory, artifact));
          artifactHashes.set(artifact, createHash("sha256").update(data).digest("hex"));
        }
        for (const item of qualityStageResult.evidence) {
          if (artifactHashes.get(item.artifact) !== item.sha256) throw new Error(`Verification input artifact hash mismatch: ${item.artifact}`);
        }
        const requirementsPath = path.join(identity.directory, "requirements.json");
        const requirements = JSON.parse(await fs.readFile(requirementsPath, "utf8"));
        const storedJira = JSON.parse(await fs.readFile(path.join(identity.directory, "jira.json"), "utf8"));
        const storedPlan = JSON.parse(await fs.readFile(path.join(identity.directory, "plan-report.json"), "utf8"));
        if (requirements.baseSha !== candidateSnapshot.baseSha || requirements.jiraKey !== input.jiraKey || requirements.jiraSnapshotHash !== jiraEvidence?.sha256 || hashJson(requirements.criteria) !== hashJson(precap.criteria) || hashJson(storedJira) !== jiraEvidence?.sha256 || hashJson(storedPlan) !== planEvidence.sha256) throw new Error("Frozen Jira, requirements, or Plan evidence does not match its stored hash or candidate identity");
        const context = {
          schemaVersion: 1,
          jiraSnapshot: issue,
          requirements,
          plan: approvedPlan,
          planHash: planEvidence.sha256,
          candidate: { baseSha: candidateSnapshot.baseSha, candidateSha: candidateSnapshot.candidateSha, changedFiles: candidateSnapshot.changedFiles, patchPath, patchSha256: candidateSnapshot.patchSha256 },
          quality: { status: qualityStageResult.status, candidateSha: qualityStageResult.candidateSha, checks: qualityStageResult.checks, evidence: qualityStageResult.evidence, commandsPath, reportPath: qualityReportPath },
          trustedEvidence: qualityStageResult.evidence.map(({ id, artifact, sha256, candidateSha: evidenceCandidateSha, description }) => ({ id, artifact, sha256, candidateSha: evidenceCandidateSha, description })),
        };
        await writeJson(identity, "verification-context.json", context);
        const contextEvidence = { id: "verification-context", kind: "observation" as const, artifact: "verification-context.json", sha256: hashJson(context), candidateSha: candidateSnapshot.candidateSha, description: "Frozen Jira requirements, Plan, candidate identity, and trusted Quality evidence supplied to a fresh read-only verifier" };
        verificationWorkspaceSnapshot = await workspaceManager.createCandidate(options.repository, path.join(identity.directory, "verification-worktree"), candidateSnapshot.candidateSha);
        try {
          const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: verificationWorkspaceSnapshot.path })).stdout.trim();
          if (head !== candidateSnapshot.candidateSha) throw new Error("Verification workspace HEAD does not match the immutable candidate SHA");
          const prompt = await template("verify", context);
          const response = await options.pi.run(prompt, verificationWorkspaceSnapshot.path, "read-only");
          const verification = parseReport<VerificationReport>(response, "Independent verification");
          validateVerificationReport(verification, precap.criteria, candidateSnapshot.candidateSha, qualityStageResult.evidence.map((item) => item.id), qualityStageResult.checks);
          const workspaceChanges = (await runCommand("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: verificationWorkspaceSnapshot.path })).stdout.trim();
          if (workspaceChanges) throw new Error("Read-only verification modified its candidate worktree");
          await writeJson(identity, "verification-report.json", verification);
          const verificationEvidence = { ...evidence("verification-report", "verification-report.json", verification, "Validated independent read-only verification report", "observation"), candidateSha: candidateSnapshot.candidateSha };
          const stageEvidence = [...qualityStageResult.evidence, contextEvidence, verificationEvidence];
          const verifiedById = new Map(verification.criteria.map((item) => [item.criterionId, item]));
          const checks: StageResult["checks"] = [{ id: "quality-gates-remain-passing", description: "Trusted quality gates passed for the exact immutable candidate", mandatory: true, status: "PASS", evidenceIds: ["quality-report", "quality-command-log", "quality-candidate"] }];
          for (const criterion of precap.criteria) {
            const item = verifiedById.get(criterion.id)!;
            checks.push({ id: `verify-${criterion.id}`, description: criterion.requirement, mandatory: criterion.mandatory, status: item.status === "VERIFIED" ? "PASS" : item.status === "FAILED" ? "FAIL" : "UNVERIFIED", evidenceIds: [...new Set([...item.evidence.map((entry) => entry.evidenceId), "verification-report"])] });
          }
          const findings: StageResult["findings"] = verification.findings.map((finding) => ({ ...finding }));
          for (const criterion of precap.criteria.filter((item) => item.mandatory && verifiedById.get(item.id)?.status !== "VERIFIED")) {
            if (!findings.some((finding) => finding.blocking && finding.description.includes(criterion.id))) findings.push({ id: `VERIFY-UNRESOLVED-${criterion.id}`, severity: "high", category: "verification", description: `${criterion.id} is not independently verified`, blocking: true, evidenceIds: ["verification-report"] });
          }
          if (verification.verdict === "VERIFICATION_BLOCKED" && !findings.some((finding) => finding.blocking)) findings.push({ id: "VERIFY-BLOCKED", severity: "high", category: "verification", description: "Independent verification could not establish readiness", blocking: true, evidenceIds: ["verification-report"] });
          const status: StageResult["status"] = verification.verdict === "READY_FOR_HUMAN_REVIEW" && !findings.some((finding) => finding.blocking) ? "PASS" : verification.verdict === "CHANGES_REQUIRED" ? "FAIL" : "BLOCKED";
          const summary = status === "PASS" ? `Independent verifier covered ${precap.criteria.filter((criterion) => criterion.mandatory).length} mandatory criteria for candidate ${candidateSnapshot.candidateSha}` : `${verification.verdict}: independent verification did not establish readiness`;
          const stageResult = result(identity, input, stage, status, summary, checks, findings, stageEvidence, candidateSnapshot.baseSha, candidateSnapshot.candidateSha);
          stageResult.artifacts = ["verification-report.json", "verification-context.json", "quality-report.json", "quality-commands.json", "candidate.bundle", "implementation.patch"];
          verificationStageResult = stageResult;
          return stageResult;
        } finally {
          await workspaceManager.remove(options.repository, verificationWorkspaceSnapshot.path, true);
          verificationWorkspaceSnapshot = undefined;
        }
      }

      if (stage === "publish") {
        if (!issue || !candidateSnapshot || !qualityStageResult || !verificationStageResult || qualityStageResult.status !== "PASS" || verificationStageResult.status !== "PASS") throw new Error("Publication requires passing Quality and Verification stages for an immutable candidate");
        try {
          const verificationReport = parseReport<VerificationReport>(await fs.readFile(path.join(identity.directory, "verification-report.json"), "utf8"), "Independent verification");
          const publication = await publishCandidate({
            identity,
            repository: options.repository,
            jira: options.jira,
            jiraIssue: issue,
            jiraKey: input.jiraKey,
            jiraUrl: input.jiraUrl,
            jiraHost: input.jiraHost,
            baseSha: candidateSnapshot.baseSha,
            candidateSha: candidateSnapshot.candidateSha,
            candidateTreeSha: candidateSnapshot.treeSha,
            bundleSha256: candidateSnapshot.bundleSha256,
            patchSha256: candidateSnapshot.patchSha256,
            quality: qualityStageResult,
            verification: verificationStageResult,
            verificationReport,
            publisher: options.publisher ?? new GhCliPublisher(options.repository.path),
            ...options.publication,
          });
          const progressData = JSON.parse(await fs.readFile(path.join(identity.directory, "publication-progress.json"), "utf8"));
          const publicationData = JSON.parse(await fs.readFile(path.join(identity.directory, "publication.json"), "utf8"));
          const progressEvidence = evidence("publication-progress", "publication-progress.json", progressData, "Run-owned publication side-effect and reconciliation record", "observation");
          const publicationEvidence = evidence("publication-report", "publication.json", publicationData, "Draft PR, exact verified head, required CI, and review-routing result", "observation");
          const stageEvidence = [...verificationStageResult.evidence, progressEvidence, publicationEvidence];
          const checks: StageResult["checks"] = [
            { id: "candidate-identity-validated", description: "Jira revision, target branch, candidate bundle, and all passing stage evidence remain exact", mandatory: true, status: "PASS", evidenceIds: ["quality-candidate", "verification-report", "publication-report"] },
            { id: "draft-pull-request-created", description: "Run-owned draft PR points to the exact immutable candidate and approved base", mandatory: true, status: "PASS", evidenceIds: ["publication-report", "publication-progress"] },
            { id: "required-ci-passed", description: "Every discoverable required CI check passed for the exact PR head", mandatory: true, status: "PASS", evidenceIds: ["publication-report"] },
            { id: "review-routing-confirmed", description: "PR is ready for human review and GitHub has at least one review request", mandatory: true, status: "PASS", evidenceIds: ["publication-report"] },
          ];
          const stageResult = result(identity, input, stage, "PASS", publication.summary, checks, [], stageEvidence, candidateSnapshot.baseSha, candidateSnapshot.candidateSha);
          stageResult.artifacts = ["publication.json", "publication-progress.json", "publication-body.md", "candidate.bundle", "implementation.patch"];
          return stageResult;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const progressPath = path.join(identity.directory, "publication-progress.json");
          const artifacts: string[] = ["candidate.bundle", "implementation.patch"];
          const stageEvidence = [...verificationStageResult.evidence];
          try {
            const progressData = JSON.parse(await fs.readFile(progressPath, "utf8"));
            stageEvidence.push(evidence("publication-progress", "publication-progress.json", progressData, "Run-owned publication side-effect and reconciliation record", "observation"));
            artifacts.push("publication-progress.json");
          } catch {
          }
          try {
            await fs.access(path.join(identity.directory, "publication-body.md"));
            artifacts.push("publication-body.md");
          } catch {
          }
          const status: StageResult["status"] = error instanceof PublicationBlockedError ? "BLOCKED" : "ERROR";
          const check = { id: "publication-ready", description: "Exact verified candidate is published with required CI and human review routing", mandatory: true, status: "UNVERIFIED" as const, evidenceIds: stageEvidence.some((item) => item.id === "publication-progress") ? ["verification-report", "publication-progress"] : ["verification-report"], reason: message };
          const finding = { id: "PUBLISH-01", severity: "high" as const, category: "publication", description: message, blocking: true, evidenceIds: check.evidenceIds };
          const stageResult = result(identity, input, stage, status, message, [check], [finding], stageEvidence, candidateSnapshot.baseSha, candidateSnapshot.candidateSha);
          stageResult.artifacts = artifacts;
          return stageResult;
        }
      }

      throw new Error(`Phase 6 implements deterministic publication only; ${stage} is not enabled`);
    },
    cleanup: async (identity) => {
      const workspaces: CleanupWorkspace[] = [
        { resource: "verification-worktree", snapshot: verificationWorkspaceSnapshot, discard: true },
        { resource: "quality-worktree", snapshot: qualityWorkspaceSnapshot, discard: true },
        { resource: "implementation-worktree", snapshot: workspaceSnapshot, discard: discardWorkspaceChanges },
      ];
      const outcome = await removeOwnedWorkspaces(workspaceManager, options.repository, identity.directory, workspaces);
      if (outcome.removed.includes("verification-worktree")) verificationWorkspaceSnapshot = undefined;
      if (outcome.removed.includes("quality-worktree")) qualityWorkspaceSnapshot = undefined;
      if (outcome.removed.includes("implementation-worktree")) workspaceSnapshot = undefined;
      if (outcome.failures.length) throw new CleanupFailure(outcome.failures);
    },
  };
}
