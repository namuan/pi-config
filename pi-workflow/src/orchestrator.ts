import * as fs from "node:fs/promises";
import { stages, validateStageResult, type Stage, type StageResult } from "./contracts.ts";
import { createRun, releaseRun, writeJson, type RunIdentity } from "./storage.ts";
import { fallbackFailureDiagnosis } from "./failure-analysis.ts";
import { CleanupFailure, type CleanupFailureDetail } from "./cleanup.ts";

export const exitCodes: Record<Stage, number> = { initialise: 10, precap: 20, plan: 30, implement: 40, quality: 50, verify: 60, publish: 70 };

export interface WorkflowInput {
  storagePath: string;
  repoId: string;
  jiraKey: string;
  jiraUrl: string;
  jiraHost: string;
  baseBranch: string;
  through?: Stage;
}

export interface WorkflowDependencies {
  execute(stage: Stage, identity: RunIdentity, input: WorkflowInput): Promise<StageResult>;
  diagnose?(identity: RunIdentity, failedStage: Stage, failure: unknown): Promise<unknown>;
  onStage?(stage: Stage, result: StageResult): void;
  cleanup?(identity: RunIdentity): Promise<void>;
}

export interface WorkflowOutcome {
  runId: string;
  directory: string;
  exitCode: number;
  stoppedAt?: Stage | "cleanup";
}

export async function runWorkflow(input: WorkflowInput, dependencies: WorkflowDependencies): Promise<WorkflowOutcome> {
  const identity = await createRun(input.storagePath, input.repoId, input.jiraKey);
  const startedAt = new Date().toISOString();
  let exitCode = 90;
  let stoppedAt: Stage | "cleanup" | undefined;
  let cleanupStatus: "NOT_RUN" | "PASS" | "ERROR" = "NOT_RUN";
  const stageStatuses: Record<Stage, string> = Object.fromEntries(stages.map((stage) => [stage, "NOT_RUN"])) as Record<Stage, string>;
  const writeManifest = () => writeJson(identity, "manifest.json", { schemaVersion: 1, runId: identity.runId, jiraKey: identity.jiraKey, jiraUrl: input.jiraUrl, repoId: identity.repoId, baseBranch: input.baseBranch, startedAt, stages: stageStatuses, cleanupStatus });
  try {
    await writeManifest();
    for (const stage of stages.slice(0, stages.indexOf(input.through ?? "publish") + 1)) {
      let result: StageResult;
      try {
        result = await dependencies.execute(stage, identity, input);
        validateStageResult(result, { runId: identity.runId, jiraKey: identity.jiraKey, stage });
      } catch (error) {
        stoppedAt = stage;
        stageStatuses[stage] = "ERROR";
        await writeManifest();
        const failure = { stage, status: "ERROR", message: error instanceof Error ? error.message : String(error), recordedAt: new Date().toISOString() };
        await writeJson(identity, "failure.json", failure);
        try {
          const diagnosis = dependencies.diagnose ? await dependencies.diagnose(identity, stage, error) : fallbackFailureDiagnosis(identity, stage, "ERROR", error instanceof Error ? error.message : String(error));
          await writeJson(identity, "diagnosis.json", diagnosis);
        } catch {
          await writeJson(identity, "diagnosis.json", fallbackFailureDiagnosis(identity, stage, "ERROR", error instanceof Error ? error.message : String(error)));
        }
        exitCode = exitCodes[stage];
        break;
      }
      stageStatuses[stage] = result.status;
      await writeJson(identity, `${stage}.json`, result);
      await writeManifest();
      dependencies.onStage?.(stage, result);
      if (result.status !== "PASS") {
        stoppedAt = stage;
        exitCode = result.status === "CANCELLED" ? 130 : exitCodes[stage];
        await writeJson(identity, "failure.json", { stage, status: result.status, summary: result.summary, recordedAt: new Date().toISOString() });
        try {
          const diagnosis = dependencies.diagnose ? await dependencies.diagnose(identity, stage, result) : fallbackFailureDiagnosis(identity, stage, result.status, result.summary);
          await writeJson(identity, "diagnosis.json", diagnosis);
        } catch {
          await writeJson(identity, "diagnosis.json", fallbackFailureDiagnosis(identity, stage, result.status, result.summary));
        }
        break;
      }
    }
    if (!stoppedAt) exitCode = 0;
  } finally {
    const cleanupFailures: CleanupFailureDetail[] = [];
    try {
      await dependencies.cleanup?.(identity);
      cleanupStatus = "PASS";
    } catch (error) {
      cleanupStatus = "ERROR";
      if (error instanceof CleanupFailure && error.failures.length) cleanupFailures.push(...error.failures);
      else cleanupFailures.push({ resource: "workflow-cleanup", message: error instanceof Error ? error.message : String(error) });
    }
    try {
      await releaseRun(identity);
    } catch (error) {
      cleanupStatus = "ERROR";
      let preservedPath: string | undefined;
      try {
        await fs.access(identity.lockPath);
        preservedPath = identity.lockPath;
      } catch {
      }
      cleanupFailures.push({ resource: "run-lock", path: identity.lockPath, preservedPath, message: error instanceof Error ? error.message : String(error) });
    }
    if (cleanupFailures.length) {
      cleanupStatus = "ERROR";
      if (!stoppedAt && exitCode === 0) {
        stoppedAt = "cleanup";
        exitCode = 90;
      }
      await writeJson(identity, "cleanup-failure.json", { status: "ERROR", failures: cleanupFailures, recordedAt: new Date().toISOString() });
    }
    await writeManifest();
  }
  await writeJson(identity, "outcome.json", { runId: identity.runId, exitCode, stoppedAt: stoppedAt ?? null, workflowStatus: stoppedAt ? "STOPPED" : input.through && input.through !== "publish" ? "PHASE_COMPLETE" : "READY_FOR_HUMAN_REVIEW", completedAt: new Date().toISOString() });
  return { runId: identity.runId, directory: identity.directory, exitCode, stoppedAt };
}
