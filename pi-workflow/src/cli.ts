import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseJiraUrl, defaultStoragePath } from "./config.ts";
import { runWorkflow } from "./orchestrator.ts";
import { AcliJiraAdapter } from "./jira.ts";
import { PiCliRunner } from "./pi-runner.ts";
import { resolveRepository } from "./git.ts";
import { createPipeline } from "./pipeline.ts";
import { collectOutcomes } from "./outcome-collector.ts";
import { GhCliPublisher, parseGitHubRemote } from "./github.ts";
import { writeEvaluationReport } from "./evaluation.ts";
import { recordAdjudication } from "./adjudication.ts";

function usage(): never {
  console.error("Usage: pi-workflow <jira-issue-url> | pi-workflow collect-outcomes | pi-workflow report | pi-workflow adjudicate-outcome <JIRA-KEY> <RUN-ID> <JSON-FILE>");
  process.exit(2);
}

const command = process.argv[2];
if (command === "collect-outcomes") {
  if (process.argv.length !== 3) usage();
  try {
    const repository = await resolveRepository(process.cwd());
    const githubRepository = parseGitHubRemote(repository.remote);
    const github = new GhCliPublisher(repository.path);
    await github.validateAccess(githubRepository);
    const result = await collectOutcomes({ storagePath: defaultStoragePath(), repoId: repository.repoId, repository: githubRepository, github });
    console.log(`Outcome collection: scanned ${result.scanned}, updated ${result.updated}, unchanged ${result.unchanged}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 10;
  }
} else if (command === "adjudicate-outcome") {
  if (process.argv.length !== 6) usage();
  try {
    const repository = await resolveRepository(process.cwd());
    const value = JSON.parse(await fs.readFile(path.resolve(process.argv[5]), "utf8")) as unknown;
    const result = await recordAdjudication({ storagePath: defaultStoragePath(), repoId: repository.repoId, jiraKey: process.argv[3], runId: process.argv[4], value });
    console.log(`Adjudication ${result.unchanged ? "already recorded" : `recorded as revision ${result.sequence}`}: ${result.path}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 10;
  }
} else if (command === "report") {
  if (process.argv.length !== 3) usage();
  try {
    const repository = await resolveRepository(process.cwd());
    const result = await writeEvaluationReport(defaultStoragePath(), repository.repoId);
    console.log(`Evaluation report: ${result.path}`);
    console.log(`Runs: ${result.report.runs.total}; merged: ${result.report.runs.merged}; recap pending: ${result.report.runs.pendingRecap}`);
    console.log(`Metrics history: ${result.recorded ? "appended" : "unchanged"}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 10;
  }
} else {
  const url = command;
  if (!url || process.argv.length !== 3) usage();

try {
  const { jiraKey, host } = parseJiraUrl(url);
  const repository = await resolveRepository(process.cwd());
  const outcome = await runWorkflow({
    storagePath: defaultStoragePath(),
    repoId: repository.repoId,
    jiraKey,
    jiraUrl: url,
    jiraHost: host,
    baseBranch: repository.baseBranch,
    through: "publish",
  }, createPipeline({ jira: new AcliJiraAdapter(), pi: new PiCliRunner(), repository }));
  console.log(`Run ${outcome.runId}: ${outcome.stoppedAt ? `stopped at ${outcome.stoppedAt}` : "ready for human review"}`);
  console.log(`Report: ${outcome.directory}`);
  if (outcome.stoppedAt) console.log(`Failure report: ${path.join(outcome.directory, outcome.stoppedAt === "cleanup" ? "cleanup-failure.json" : "diagnosis.json")}`);
  if (!outcome.stoppedAt) {
    const publication = JSON.parse(await fs.readFile(path.join(outcome.directory, "publication.json"), "utf8"));
    console.log(`PR #${publication.pullRequest.number}: ${publication.pullRequest.url}`);
    console.log(`Verified head: ${publication.candidateSha}`);
    console.log(`Required CI checks: ${publication.requiredChecks.length}; review requests: ${publication.reviewRequests.length}`);
  }
  process.exitCode = outcome.exitCode;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 10;
}
}
