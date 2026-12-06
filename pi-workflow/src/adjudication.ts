import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";

export interface OutcomeAdjudication {
  schemaVersion: 1;
  adjudicator: string;
  accepted: boolean | null;
  postVerificationDefects: Array<{ id: string; shouldHaveBeenCaught: boolean; evidence: string[] }>;
  blockingFindings: Array<{ id: string; falsePositive: boolean; evidence: string[] }>;
  humanIntervention: { correctiveCodeChanges: boolean; activeMinutes: number | null; evidence: string[] };
  lessons: string[];
}

function validate(value: unknown): OutcomeAdjudication {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Adjudication must be a JSON object");
  const record = value as Record<string, unknown>;
  const text = (item: unknown) => typeof item === "string" && item.trim().length > 0;
  const evidence = (item: unknown) => Array.isArray(item) && item.length > 0 && item.every(text);
  if (record.schemaVersion !== 1 || !text(record.adjudicator) || record.accepted !== null && typeof record.accepted !== "boolean") throw new Error("Adjudication identity, schema, or acceptance decision is malformed");
  if (!Array.isArray(record.postVerificationDefects) || !Array.isArray(record.blockingFindings) || !Array.isArray(record.lessons)) throw new Error("Adjudication collections are malformed");
  for (const defect of record.postVerificationDefects) {
    if (!defect || typeof defect !== "object" || Array.isArray(defect)) throw new Error("Adjudicated defect is malformed");
    const item = defect as Record<string, unknown>;
    if (!text(item.id) || typeof item.shouldHaveBeenCaught !== "boolean" || !evidence(item.evidence)) throw new Error("Each adjudicated defect requires an ID, a catchability decision, and evidence");
  }
  for (const finding of record.blockingFindings) {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) throw new Error("Adjudicated blocking finding is malformed");
    const item = finding as Record<string, unknown>;
    if (!text(item.id) || typeof item.falsePositive !== "boolean" || !evidence(item.evidence)) throw new Error("Each adjudicated blocking finding requires an ID, a false-positive decision, and evidence");
  }
  const intervention = record.humanIntervention;
  if (!intervention || typeof intervention !== "object" || Array.isArray(intervention)) throw new Error("Human intervention record is malformed");
  const activity = intervention as Record<string, unknown>;
  if (typeof activity.correctiveCodeChanges !== "boolean" || activity.activeMinutes !== null && (!Number.isFinite(activity.activeMinutes) || (activity.activeMinutes as number) < 0) || !evidence(activity.evidence)) throw new Error("Human intervention requires a correction decision, non-negative active minutes or unknown, and evidence");
  if (!(record.lessons as unknown[]).every(text)) throw new Error("Adjudicated lessons must be non-empty strings");
  const defectIds = new Set<string>();
  for (const item of record.postVerificationDefects as Array<Record<string, unknown>>) {
    if (defectIds.has(item.id as string)) throw new Error("Adjudicated defect IDs must be unique");
    defectIds.add(item.id as string);
  }
  const blockingIds = new Set<string>();
  for (const item of record.blockingFindings as Array<Record<string, unknown>>) {
    if (blockingIds.has(item.id as string)) throw new Error("Adjudicated blocking finding IDs must be unique");
    blockingIds.add(item.id as string);
  }
  return record as unknown as OutcomeAdjudication;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function recordAdjudication(input: { storagePath: string; repoId: string; jiraKey: string; runId: string; value: unknown }): Promise<{ path: string; sequence: number; unchanged: boolean }> {
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(input.jiraKey) || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(input.runId)) throw new Error("Invalid Jira key or run ID");
  const directory = path.join(input.storagePath, input.repoId, input.jiraKey, input.runId);
  const manifest = JSON.parse(await fs.readFile(path.join(directory, "manifest.json"), "utf8")) as Record<string, unknown>;
  if (manifest.repoId !== input.repoId || manifest.jiraKey !== input.jiraKey || manifest.runId !== input.runId) throw new Error("Run identity does not match its manifest");
  const value = validate(input.value);
  const eventPath = path.join(directory, "lifecycle.jsonl");
  const lockPath = path.join(directory, ".adjudication.lock");
  const lock = await fs.open(lockPath, "wx", 0o600).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("An adjudication is already being recorded for this run");
    throw error;
  });
  try {
    let events: Array<{ type?: string; sequence?: number; fingerprint?: string }> = [];
    try {
      events = (await fs.readFile(eventPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const fingerprint = digest(value);
    const previous = events.filter((event) => event.type === "human-adjudication");
    if (previous.some((event) => event.fingerprint === fingerprint)) return { path: eventPath, sequence: previous.find((event) => event.fingerprint === fingerprint)?.sequence ?? 0, unchanged: true };
    const sequence = previous.reduce((current, event) => Math.max(current, Number.isSafeInteger(event.sequence) ? event.sequence as number : 0), 0) + 1;
    const recordedAt = new Date().toISOString();
    const event = { schemaVersion: 1, type: "human-adjudication", sequence, fingerprint, recordedAt, adjudicator: value.adjudicator, report: value };
    const file = await fs.open(eventPath, "a", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(event)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.chmod(eventPath, 0o600);
    return { path: eventPath, sequence, unchanged: false };
  } finally {
    await lock.close();
    await fs.unlink(lockPath).catch(() => undefined);
  }
}
