import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

export interface RunIdentity {
  runId: string;
  jiraKey: string;
  repoId: string;
  directory: string;
  lockPath: string;
}

export async function createRun(storagePath: string, repoId: string, jiraKey: string): Promise<RunIdentity> {
  const runId = `${jiraKey}-${new Date().toISOString().replace(/[-:.]/g, "").replace("T", "-").replace("Z", "")}-${randomUUID().slice(0, 8)}`;
  const repoDirectory = path.join(storagePath, repoId, jiraKey);
  const lockPath = path.join(repoDirectory, ".run.lock");
  await fs.mkdir(repoDirectory, { recursive: true, mode: 0o700 });
  try {
    const handle = await fs.open(lockPath, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ runId, pid: process.pid, createdAt: new Date().toISOString() }));
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`A workflow run already holds the Jira lock at ${lockPath}`);
    throw error;
  }
  const directory = path.join(repoDirectory, runId);
  try {
    await fs.mkdir(directory, { recursive: false, mode: 0o700 });
  } catch (error) {
    await fs.unlink(lockPath).catch(() => undefined);
    throw error;
  }
  return { runId, jiraKey, repoId, directory, lockPath };
}

export async function writeJson(identity: RunIdentity, name: string, value: unknown): Promise<void> {
  if (!/^[a-z][a-z0-9-]*\.json$/.test(name)) throw new Error("Invalid run artifact name");
  const target = path.join(identity.directory, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, target);
}

export async function writeText(identity: RunIdentity, name: string, value: string): Promise<void> {
  if (!/^[a-z][a-z0-9-]*\.(json|patch|bundle|md)$/.test(name)) throw new Error("Invalid run artifact name");
  const target = path.join(identity.directory, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(value, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, target);
  await fs.chmod(target, 0o600);
}

export async function releaseRun(identity: RunIdentity): Promise<void> {
  try {
    const lock = JSON.parse(await fs.readFile(identity.lockPath, "utf8")) as { runId?: string };
    if (lock.runId === identity.runId) await fs.unlink(identity.lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
