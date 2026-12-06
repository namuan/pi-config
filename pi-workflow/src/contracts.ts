export const stages = ["initialise", "precap", "plan", "implement", "quality", "verify", "publish"] as const;

export type Stage = (typeof stages)[number];
export type StageStatus = "PASS" | "FAIL" | "BLOCKED" | "ERROR" | "CANCELLED" | "NOT_RUN";
export type CheckStatus = "PASS" | "FAIL" | "UNVERIFIED" | "NOT_APPLICABLE";

export interface StageCheck {
  id: string;
  description: string;
  mandatory: boolean;
  status: CheckStatus;
  evidenceIds: string[];
  reason?: string;
}

export interface StageResult {
  schemaVersion: 1;
  runId: string;
  jiraKey: string;
  stage: Stage;
  status: StageStatus;
  summary: string;
  startedAt: string;
  endedAt: string;
  baseSha?: string;
  candidateSha?: string;
  checks: StageCheck[];
  findings: Array<{ id: string; severity: "critical" | "high" | "medium" | "low"; category: string; description: string; blocking: boolean; evidenceIds: string[] }>;
  improvements: Array<{ target: string; reason: string; proposedChange: string; requiresApproval: boolean; validation: string }>;
  evidence: Array<{ id: string; kind: "command" | "test" | "source" | "jira" | "ci" | "observation"; artifact: string; sha256: string; candidateSha?: string; description: string }>;
  artifacts: string[];
}

export function validateStageResult(result: StageResult, identity: { runId: string; jiraKey: string; stage: Stage }): void {
  if (!result || typeof result !== "object") throw new Error("Stage result must be an object");
  if (result.schemaVersion !== 1 || result.runId !== identity.runId || result.jiraKey !== identity.jiraKey || result.stage !== identity.stage) {
    throw new Error("Stage result identity or schema version does not match the orchestrator contract");
  }
  if (!["PASS", "FAIL", "BLOCKED", "ERROR", "CANCELLED"].includes(result.status)) throw new Error("Invalid terminal stage status");
  if (!result.summary?.trim() || !Number.isFinite(Date.parse(result.startedAt)) || !Number.isFinite(Date.parse(result.endedAt))) throw new Error("Stage result is missing a summary or valid timestamps");
  if (result.baseSha !== undefined && !/^[a-f0-9]{40,64}$/i.test(result.baseSha)) throw new Error("Stage result has an invalid base SHA");
  if (result.candidateSha !== undefined && !/^[a-f0-9]{40,64}$/i.test(result.candidateSha)) throw new Error("Stage result has an invalid candidate SHA");
  if (result.stage === "implement" && result.status === "PASS" && (!result.baseSha || !result.candidateSha)) throw new Error("A passing implementation stage must identify its base and candidate SHAs");
  if (!Array.isArray(result.checks) || !Array.isArray(result.findings) || !Array.isArray(result.evidence) || !Array.isArray(result.artifacts)) throw new Error("Stage result collections are malformed");
  const ids = new Set<string>();
  for (const check of result.checks) {
    if (!check.id?.trim() || ids.has(check.id)) throw new Error("Stage check IDs must be unique and non-empty");
    ids.add(check.id);
    if (!["PASS", "FAIL", "UNVERIFIED", "NOT_APPLICABLE"].includes(check.status)) throw new Error(`Invalid check status: ${check.id}`);
    if (check.mandatory && check.status !== "PASS" && result.status === "PASS") throw new Error(`Mandatory check did not pass: ${check.id}`);
    if (check.status === "NOT_APPLICABLE" && !check.reason?.trim()) throw new Error(`NOT_APPLICABLE check requires a reason: ${check.id}`);
  }
  const evidenceIds = new Set(result.evidence.map((item) => item.id));
  if (evidenceIds.size !== result.evidence.length || result.evidence.some((item) => !item.id || !/^[a-f0-9]{64}$/i.test(item.sha256))) throw new Error("Evidence IDs must be unique and evidence hashes must be SHA-256 values");
  for (const item of [...result.checks, ...result.findings]) {
    if (item.evidenceIds.some((id) => !evidenceIds.has(id))) throw new Error("Stage result references missing evidence");
  }
  if (result.status === "PASS" && result.findings.some((item) => item.blocking)) throw new Error("A stage with blocking findings cannot pass");
}
