import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { stages, type Stage } from "./contracts.ts";

async function readJson(file: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid workflow record: ${file}`);
  return value as Record<string, unknown>;
}

function duration(result: Record<string, unknown>): number | null {
  if (typeof result.startedAt !== "string" || typeof result.endedAt !== "string") return null;
  const start = Date.parse(result.startedAt);
  const end = Date.parse(result.endedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function writeAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, file);
  await fs.chmod(file, 0o600);
}

export interface EvaluationReport {
  schemaVersion: 1;
  repositoryId: string;
  generatedAt: string;
  runs: { total: number; completed: number; failed: number; pendingRecap: number; merged: number; closedUnmerged: number };
  stages: Record<Stage, { passed: number; executed: number; passRate: number | null; meanDurationMs: number | null }>;
  acceptanceCoverage: { passedMandatoryChecks: number; totalMandatoryChecks: number; rate: number | null };
  codeChangeChurn: { observedRuns: number; agentChangedLines: number | null; postAgentNetChangedLines: number | null; filesWithoutPatch: number | null; reworkRatio: number | null };
  failureDiagnostics: { failedRuns: number; analyzed: number; fallback: number; missing: number; byStage: Record<Stage, { failed: number; analyzed: number; fallback: number; missing: number }> };
  firstPassAutonomy: { numerator: number | null; denominator: number | null; rate: number | null; pendingOutcomes: number; status: "unknown" | "partially-adjudicated" | "adjudicated"; reason: string };
  defectEscapeRate: { numerator: number | null; denominator: number | null; rate: number | null; status: "unknown" | "adjudicated"; reason: string };
  falseBlockingRate: { numerator: number | null; denominator: number | null; rate: number | null; status: "unknown" | "adjudicated"; reason: string };
  humanIntervention: { adjudicatedRuns: number; correctiveCodeChangeRuns: number; activeMinutes: number | null; status: "unknown" | "partially-adjudicated" | "adjudicated" };
  limitations: string[];
}

export async function buildEvaluationReport(storagePath: string, repositoryId: string): Promise<EvaluationReport> {
  const repositoryDirectory = path.join(storagePath, repositoryId);
  const tickets = await fs.readdir(repositoryDirectory, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const runRecords: Array<{ manifest: Record<string, unknown>; outcome: Record<string, unknown>; directory: string }> = [];
  for (const ticket of tickets) {
    if (!ticket.isDirectory() || !/^[A-Z][A-Z0-9]+-\d+$/.test(ticket.name)) continue;
    const ticketDirectory = path.join(repositoryDirectory, ticket.name);
    for (const entry of await fs.readdir(ticketDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(ticketDirectory, entry.name);
      try {
        const [manifest, outcome] = await Promise.all([readJson(path.join(directory, "manifest.json")), readJson(path.join(directory, "outcome.json"))]);
        if (manifest.repoId === repositoryId && manifest.jiraKey === ticket.name && manifest.runId === entry.name && outcome.runId === entry.name) runRecords.push({ manifest, outcome, directory });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  const stageStats = Object.fromEntries(stages.map((stage) => [stage, { passed: 0, executed: 0, durations: [] as number[] }])) as Record<Stage, { passed: number; executed: number; durations: number[] }>;
  let passedMandatoryChecks = 0;
  let totalMandatoryChecks = 0;
  let pendingRecap = 0;
  let merged = 0;
  let closedUnmerged = 0;
  let failed = 0;
  let churnObservedRuns = 0;
  let agentChangedLines = 0;
  let postAgentNetChangedLines = 0;
  let filesWithoutPatch = 0;
  let diagnosticRuns = 0;
  let analyzedDiagnostics = 0;
  let fallbackDiagnostics = 0;
  let missingDiagnostics = 0;
  const diagnosticByStage = Object.fromEntries(stages.map((stage) => [stage, { failed: 0, analyzed: 0, fallback: 0, missing: 0 }])) as EvaluationReport["failureDiagnostics"]["byStage"];
  const adjudications = new Map<string, Record<string, unknown>>();
  for (const run of runRecords) {
    if (run.outcome.exitCode !== 0) failed++;
    let recap: Record<string, unknown> | undefined;
    try {
      recap = await readJson(path.join(run.directory, "recap.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      const lifecycle = (await fs.readFile(path.join(run.directory, "lifecycle.jsonl"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const latest = lifecycle.filter((event) => event.type === "human-adjudication").sort((left, right) => Number(left.sequence) - Number(right.sequence)).at(-1);
      if (latest?.report && typeof latest.report === "object") adjudications.set(String(run.manifest.runId), latest.report as Record<string, unknown>);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const statusMap = run.manifest.stages as Record<string, unknown>;
    const failedStage = stages.find((stage) => ["FAIL", "BLOCKED", "ERROR", "CANCELLED"].includes(String(statusMap[stage])));
    if (failedStage) {
      diagnosticRuns++;
      diagnosticByStage[failedStage].failed++;
      let analysisStatus: unknown;
      try {
        analysisStatus = (await readJson(path.join(run.directory, "diagnosis.json"))).analysisStatus;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (analysisStatus === "ANALYZED") {
        analyzedDiagnostics++;
        diagnosticByStage[failedStage].analyzed++;
      } else if (analysisStatus === "UNAVAILABLE") {
        fallbackDiagnostics++;
        diagnosticByStage[failedStage].fallback++;
      } else {
        missingDiagnostics++;
        diagnosticByStage[failedStage].missing++;
      }
    }
    const successfulPublication = run.outcome.exitCode === 0 && statusMap.publish === "PASS";
    const pullRequest = recap?.pullRequest as Record<string, unknown> | undefined;
    const codeChangeMetrics = recap?.codeChangeMetrics as Record<string, unknown> | undefined;
    const agentChanges = codeChangeMetrics?.agentProducedChanges as Record<string, unknown> | null | undefined;
    const postAgentChanges = codeChangeMetrics?.postAgentNetChurn as Record<string, unknown> | null | undefined;
    if (agentChanges && postAgentChanges && Number.isFinite(agentChanges.additions) && Number.isFinite(agentChanges.deletions) && Number.isFinite(postAgentChanges.additions) && Number.isFinite(postAgentChanges.deletions) && Number.isFinite(postAgentChanges.filesWithoutPatch)) {
      churnObservedRuns++;
      agentChangedLines += Number(agentChanges.additions) + Number(agentChanges.deletions);
      postAgentNetChangedLines += Number(postAgentChanges.additions) + Number(postAgentChanges.deletions);
      filesWithoutPatch += Number(postAgentChanges.filesWithoutPatch);
    }
    if (successfulPublication && (!pullRequest || pullRequest.state === "OPEN")) pendingRecap++;
    else if (successfulPublication && pullRequest?.state === "MERGED") merged++;
    else if (successfulPublication && pullRequest?.state === "CLOSED") closedUnmerged++;

    for (const stage of stages) {
      const status = statusMap[stage];
      if (typeof status !== "string" || status === "NOT_RUN") continue;
      stageStats[stage].executed++;
      if (status === "PASS") stageStats[stage].passed++;
      try {
        const result = await readJson(path.join(run.directory, `${stage}.json`));
        const elapsed = duration(result);
        if (elapsed !== null) stageStats[stage].durations.push(elapsed);
        if (stage === "verify" && Array.isArray(result.checks)) {
          for (const check of result.checks) {
            if (!check || typeof check !== "object" || (check as Record<string, unknown>).mandatory !== true || !/^verify-AC-\d+$/.test(String((check as Record<string, unknown>).id))) continue;
            totalMandatoryChecks++;
            if ((check as Record<string, unknown>).status === "PASS") passedMandatoryChecks++;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  const adjudicatedReports = [...adjudications.values()];
  const defects = adjudicatedReports.flatMap((item) => Array.isArray(item.postVerificationDefects) ? item.postVerificationDefects as Array<Record<string, unknown>> : []);
  const blockingFindings = adjudicatedReports.flatMap((item) => Array.isArray(item.blockingFindings) ? item.blockingFindings as Array<Record<string, unknown>> : []);
  const escapedDefects = defects.filter((item) => item.shouldHaveBeenCaught === true).length;
  const falsePositives = blockingFindings.filter((item) => item.falsePositive === true).length;
  const interventionRuns = adjudicatedReports.filter((item) => item.humanIntervention && typeof item.humanIntervention === "object");
  const knownMinutes = interventionRuns.map((item) => (item.humanIntervention as Record<string, unknown>).activeMinutes).filter((item): item is number => typeof item === "number" && Number.isFinite(item));
  const correctiveRuns = interventionRuns.filter((item) => (item.humanIntervention as Record<string, unknown>).correctiveCodeChanges === true).length;
  const firstRunByTicket = new Map<string, (typeof runRecords)[number]>();
  for (const run of runRecords) {
    const key = String(run.manifest.jiraKey);
    const current = firstRunByTicket.get(key);
    const runStarted = Date.parse(String(run.manifest.startedAt ?? ""));
    const currentStarted = current ? Date.parse(String(current.manifest.startedAt ?? "")) : Number.POSITIVE_INFINITY;
    if (!current || Number.isFinite(runStarted) && (!Number.isFinite(currentStarted) || runStarted < currentStarted)) firstRunByTicket.set(key, run);
  }
  const firstAttempts = [...firstRunByTicket.values()];
  const autonomyPending = firstAttempts.filter((run) => {
    const statusMap = run.manifest.stages as Record<string, unknown>;
    const item = adjudications.get(String(run.manifest.runId));
    return run.outcome.exitCode === 0 && statusMap.publish === "PASS" && (!item || item.accepted === null);
  }).length;
  const autonomyNumerator = firstAttempts.filter((run) => {
    const item = adjudications.get(String(run.manifest.runId));
    const intervention = item?.humanIntervention as Record<string, unknown> | undefined;
    return item?.accepted === true && intervention?.correctiveCodeChanges === false;
  }).length;
  const stagesReport = Object.fromEntries(stages.map((stage) => {
    const stats = stageStats[stage];
    return [stage, { passed: stats.passed, executed: stats.executed, passRate: stats.executed ? stats.passed / stats.executed : null, meanDurationMs: stats.durations.length ? Math.round(stats.durations.reduce((sum, item) => sum + item, 0) / stats.durations.length) : null }];
  })) as EvaluationReport["stages"];
  return {
    schemaVersion: 1,
    repositoryId,
    generatedAt: new Date().toISOString(),
    runs: { total: runRecords.length, completed: runRecords.filter((run) => run.outcome.exitCode === 0).length, failed, pendingRecap, merged, closedUnmerged },
    stages: stagesReport,
    acceptanceCoverage: { passedMandatoryChecks, totalMandatoryChecks, rate: totalMandatoryChecks ? passedMandatoryChecks / totalMandatoryChecks : null },
    codeChangeChurn: { observedRuns: churnObservedRuns, agentChangedLines: churnObservedRuns ? agentChangedLines : null, postAgentNetChangedLines: churnObservedRuns ? postAgentNetChangedLines : null, filesWithoutPatch: churnObservedRuns ? filesWithoutPatch : null, reworkRatio: churnObservedRuns && agentChangedLines > 0 ? postAgentNetChangedLines / agentChangedLines : null },
    failureDiagnostics: { failedRuns: diagnosticRuns, analyzed: analyzedDiagnostics, fallback: fallbackDiagnostics, missing: missingDiagnostics, byStage: diagnosticByStage },
    firstPassAutonomy: { numerator: firstAttempts.length ? autonomyNumerator : null, denominator: firstAttempts.length || null, rate: firstAttempts.length ? autonomyNumerator / firstAttempts.length : null, pendingOutcomes: autonomyPending, status: firstAttempts.length === 0 ? "unknown" : autonomyPending ? "partially-adjudicated" : "adjudicated", reason: "A ticket counts only when its first run is explicitly adjudicated as accepted with no corrective human code changes; successful published runs without a decision remain pending." },
    defectEscapeRate: { numerator: defects.length ? escapedDefects : null, denominator: defects.length || null, rate: defects.length ? escapedDefects / defects.length : null, status: defects.length ? "adjudicated" : "unknown", reason: "Only explicitly adjudicated post-verification defects are counted." },
    falseBlockingRate: { numerator: blockingFindings.length ? falsePositives : null, denominator: blockingFindings.length || null, rate: blockingFindings.length ? falsePositives / blockingFindings.length : null, status: blockingFindings.length ? "adjudicated" : "unknown", reason: "Only explicitly adjudicated blocking findings are counted." },
    humanIntervention: { adjudicatedRuns: interventionRuns.length, correctiveCodeChangeRuns: correctiveRuns, activeMinutes: knownMinutes.length ? knownMinutes.reduce((sum, item) => sum + item, 0) : null, status: interventionRuns.length === runRecords.length && runRecords.length ? "adjudicated" : interventionRuns.length ? "partially-adjudicated" : "unknown" },
    limitations: ["Metrics describe recorded runs only; missing observations are not counted as zero.", "Pass rates are descriptive and are not estimates of correctness or quality.", "Golden-task benchmarking is not configured by this report."],
  };
}

export async function writeEvaluationReport(storagePath: string, repositoryId: string): Promise<{ report: EvaluationReport; path: string; recorded: boolean }> {
  const report = await buildEvaluationReport(storagePath, repositoryId);
  const directory = path.join(storagePath, repositoryId, "metrics");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, "evaluation.json");
  const eventsPath = path.join(directory, "runs.jsonl");
  const contentFingerprint = fingerprint({ ...report, generatedAt: undefined });
  let fingerprints = new Set<string>();
  try {
    fingerprints = new Set((await fs.readFile(eventsPath, "utf8")).split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { fingerprint?: string }).fingerprint ?? ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let recorded = false;
  if (!fingerprints.has(contentFingerprint)) {
    const file = await fs.open(eventsPath, "a", 0o600);
    try {
      await file.writeFile(`${JSON.stringify({ schemaVersion: 1, type: "evaluation-snapshot", fingerprint: contentFingerprint, generatedAt: report.generatedAt, report })}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.chmod(eventsPath, 0o600);
    recorded = true;
  }
  await writeAtomic(target, report);
  return { report, path: target, recorded };
}
