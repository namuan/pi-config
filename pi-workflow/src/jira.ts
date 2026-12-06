import { runCommand } from "./process.ts";

export interface JiraIssueSnapshot {
  schemaVersion: 1;
  key: string;
  host: string;
  summary: string;
  description: unknown;
  fields: Record<string, unknown>;
  snapshot: unknown;
}

export interface JiraAdapter {
  fetchIssue(jiraKey: string, host: string, cwd: string): Promise<JiraIssueSnapshot>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readIssue(payload: unknown): Record<string, unknown> {
  if (Array.isArray(payload)) {
    if (payload.length !== 1) throw new Error("acli returned an unexpected number of Jira issues");
    payload = payload[0];
  }
  const root = asRecord(payload);
  if (!root) throw new Error("acli returned invalid Jira JSON");
  const issue = asRecord(root.issue) ?? root;
  const fields = asRecord(issue.fields) ?? issue;
  const key = typeof issue.key === "string" ? issue.key : typeof root.key === "string" ? root.key : undefined;
  const summary = typeof fields.summary === "string" ? fields.summary : typeof issue.summary === "string" ? issue.summary : undefined;
  if (!key || !summary) throw new Error("acli response must include the Jira issue key and summary");
  return { ...issue, key, summary, description: fields.description ?? issue.description ?? null, fields };
}

function verifyReturnedHost(issue: Record<string, unknown>, expectedHost: string): void {
  const possibleUrls = [issue.self, issue.url, issue.browseUrl, issue.webUrl].filter((value): value is string => typeof value === "string");
  if (possibleUrls.length === 0) throw new Error("acli response did not include the issue URL, so the authenticated Jira site cannot be verified");
  for (const value of possibleUrls) {
    let host: string;
    try {
      host = new URL(value).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (host !== expectedHost) throw new Error(`acli returned an issue from ${host}, not the Jira URL host ${expectedHost}`);
    return;
  }
  throw new Error("acli returned an issue URL that could not be parsed to verify the Jira host");
}

export class AcliJiraAdapter implements JiraAdapter {
  private readonly executable: string;

  constructor(executable = "acli") {
    this.executable = executable;
  }

  async fetchIssue(jiraKey: string, host: string, cwd: string): Promise<JiraIssueSnapshot> {
    const { stdout } = await runCommand(this.executable, ["jira", "workitem", "view", jiraKey, "--json"], { cwd, timeoutMs: 60_000 });
    let payload: unknown;
    try {
      payload = JSON.parse(stdout);
    } catch {
      throw new Error("acli Jira response was not valid JSON");
    }
    const issue = readIssue(payload);
    if (issue.key !== jiraKey) throw new Error(`acli returned ${issue.key} when ${jiraKey} was requested`);
    verifyReturnedHost(issue, host);
    return { schemaVersion: 1, key: jiraKey, host, summary: issue.summary as string, description: issue.description, fields: issue.fields as Record<string, unknown>, snapshot: payload };
  }
}

export class FixtureJiraAdapter implements JiraAdapter {
  private readonly fixture: unknown;

  constructor(fixture: unknown) {
    this.fixture = fixture;
  }

  async fetchIssue(jiraKey: string, host: string): Promise<JiraIssueSnapshot> {
    const issue = readIssue(this.fixture);
    if (issue.key !== jiraKey) throw new Error(`Fixture contains ${issue.key} instead of ${jiraKey}`);
    verifyReturnedHost(issue, host);
    return { schemaVersion: 1, key: jiraKey, host, summary: issue.summary as string, description: issue.description, fields: issue.fields as Record<string, unknown>, snapshot: this.fixture };
  }
}
