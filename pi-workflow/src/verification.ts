import type { StageCheck } from "./contracts.ts";

export type VerificationVerdict = "READY_FOR_HUMAN_REVIEW" | "CHANGES_REQUIRED" | "REQUIREMENTS_CLARIFICATION_REQUIRED" | "VERIFICATION_BLOCKED";

export interface VerificationReport {
  schemaVersion: 1;
  verdict: VerificationVerdict;
  candidateSha: string;
  criteria: Array<{
    criterionId: string;
    status: "VERIFIED" | "FAILED" | "UNVERIFIED";
    evidence: Array<{ kind: "quality-test" | "static-analysis" | "source-inspection" | "observation"; evidenceId: string; description: string; observedResult: string; limitations: string }>;
  }>;
  findings: Array<{ id: string; severity: "critical" | "high" | "medium" | "low"; category: string; description: string; blocking: boolean; evidenceIds: string[] }>;
  residualRisks: string[];
  humanReviewFocus: string[];
}

export function validateVerificationReport(report: VerificationReport, criteria: Array<{ id: string; mandatory: boolean }>, candidateSha: string, evidenceIds: string[], qualityChecks: StageCheck[]): void {
  const verdicts = ["READY_FOR_HUMAN_REVIEW", "CHANGES_REQUIRED", "REQUIREMENTS_CLARIFICATION_REQUIRED", "VERIFICATION_BLOCKED"];
  if (report.schemaVersion !== 1 || !verdicts.includes(report.verdict) || report.candidateSha !== candidateSha || !Array.isArray(report.criteria) || !Array.isArray(report.findings) || !Array.isArray(report.residualRisks) || !Array.isArray(report.humanReviewFocus)) throw new Error("Verification report does not match schema version 1 or candidate identity");
  if (report.residualRisks.some((item) => typeof item !== "string") || report.humanReviewFocus.some((item) => typeof item !== "string")) throw new Error("Verification report contains malformed risk or review focus entries");
  const allowedEvidence = new Set(evidenceIds);
  const qualityTestPassed = qualityChecks.some((check) => check.id === "quality-test" && check.status === "PASS");
  const staticAnalysisPassed = qualityChecks.some((check) => /^quality-(?:lint|typecheck|type-check|check-types|build)$/.test(check.id) && check.status === "PASS");
  const reported = new Map<string, VerificationReport["criteria"][number]>();
  for (const item of report.criteria) {
    if (typeof item.criterionId !== "string" || !["VERIFIED", "FAILED", "UNVERIFIED"].includes(item.status) || !Array.isArray(item.evidence) || reported.has(item.criterionId)) throw new Error("Verification criteria entries must have unique IDs, valid statuses, and evidence arrays");
    reported.set(item.criterionId, item);
    if (item.evidence.length === 0) throw new Error(`Verification criterion ${item.criterionId} has no evidence or limitation record`);
    for (const evidence of item.evidence) {
      if (!evidence || !["quality-test", "static-analysis", "source-inspection", "observation"].includes(evidence.kind) || !allowedEvidence.has(evidence.evidenceId) || !evidence.description?.trim() || !evidence.observedResult?.trim() || typeof evidence.limitations !== "string") throw new Error(`Verification criterion ${item.criterionId} contains malformed or untrusted evidence`);
      if (evidence.kind === "quality-test" && (evidence.evidenceId !== "quality-command-log" || !qualityTestPassed)) throw new Error(`Verification criterion ${item.criterionId} cites unavailable test evidence`);
      if (evidence.kind === "static-analysis" && (evidence.evidenceId !== "quality-command-log" || !staticAnalysisPassed)) throw new Error(`Verification criterion ${item.criterionId} cites unavailable static-analysis evidence`);
      if (evidence.kind === "source-inspection" && !["implementation-patch", "quality-candidate"].includes(evidence.evidenceId)) throw new Error(`Verification criterion ${item.criterionId} cites unavailable source evidence`);
    }
    if (item.status === "VERIFIED" && !item.evidence.some((evidence) => evidence.kind !== "observation")) throw new Error(`Verified criterion ${item.criterionId} lacks substantive evidence`);
  }
  const expectedIds = new Set(criteria.map((criterion) => criterion.id));
  if (reported.size !== expectedIds.size || [...expectedIds].some((id) => !reported.has(id)) || [...reported.keys()].some((id) => !expectedIds.has(id))) throw new Error("Verification report must cover every frozen acceptance criterion exactly once");
  const findingIds = new Set<string>();
  for (const finding of report.findings) {
    if (!finding.id?.trim() || findingIds.has(finding.id) || !["critical", "high", "medium", "low"].includes(finding.severity) || !finding.category?.trim() || !finding.description?.trim() || typeof finding.blocking !== "boolean" || !Array.isArray(finding.evidenceIds) || finding.evidenceIds.length === 0 || finding.evidenceIds.some((id) => !allowedEvidence.has(id))) throw new Error("Verification findings must have unique IDs, evidence, severity, and category");
    if (["critical", "high"].includes(finding.severity) && !finding.blocking) throw new Error("Critical and high verification findings must block readiness");
    findingIds.add(finding.id);
  }
  const blockingFindings = report.findings.some((finding) => finding.blocking);
  const failedMandatory = criteria.some((criterion) => criterion.mandatory && reported.get(criterion.id)?.status === "FAILED");
  const unresolvedMandatory = criteria.some((criterion) => criterion.mandatory && reported.get(criterion.id)?.status !== "VERIFIED");
  if (report.verdict === "READY_FOR_HUMAN_REVIEW" && (unresolvedMandatory || blockingFindings)) throw new Error("Verifier declared readiness with unresolved mandatory criteria or blocking findings");
  if (report.verdict === "CHANGES_REQUIRED" && !failedMandatory && !blockingFindings) throw new Error("Verifier requested changes without a failed mandatory criterion or blocking finding");
  if (["REQUIREMENTS_CLARIFICATION_REQUIRED", "VERIFICATION_BLOCKED"].includes(report.verdict) && !blockingFindings) throw new Error("A blocked verification verdict requires an explicit blocking finding");
  if (failedMandatory && report.verdict !== "CHANGES_REQUIRED") throw new Error("A failed mandatory criterion requires CHANGES_REQUIRED verdict");
  if (unresolvedMandatory && !["CHANGES_REQUIRED", "REQUIREMENTS_CLARIFICATION_REQUIRED", "VERIFICATION_BLOCKED"].includes(report.verdict)) throw new Error("Unresolved mandatory criteria require a non-ready verdict");
}
