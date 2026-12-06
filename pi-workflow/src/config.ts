import * as path from "node:path";
import { homedir } from "node:os";

export function parseJiraUrl(value: string): { jiraKey: string; host: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Provide a valid Jira issue URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) throw new Error("Jira URL must use HTTPS and must not contain credentials, a port, query, or fragment");
  const match = url.pathname.match(/^\/browse\/([A-Z][A-Z0-9]+-\d+)\/?$/);
  if (!match) throw new Error("Jira URL must point to one issue, for example /browse/PROJ-123");
  return { jiraKey: match[1], host: url.hostname.toLowerCase() };
}

export function defaultStoragePath(): string {
  return path.join(homedir(), ".pi-workflow", "runs");
}
