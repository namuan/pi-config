import * as path from "node:path";
import { createHash } from "node:crypto";
import { runCommand } from "./process.ts";

export interface RepositoryInfo {
  path: string;
  remote: string;
  baseBranch: string;
  repoId: string;
  baseSha: string;
}

export interface WorkspaceSnapshot {
  path: string;
  baseSha: string;
}

export interface WorkspaceManager {
  create(repository: RepositoryInfo, destination: string): Promise<WorkspaceSnapshot>;
  createCandidate(repository: RepositoryInfo, destination: string, candidateSha: string): Promise<WorkspaceSnapshot>;
  remove(repository: RepositoryInfo, workspacePath: string, discardChanges?: boolean): Promise<void>;
}

function safeRemote(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value;
  }
}

export class GitWorktreeManager implements WorkspaceManager {
  async create(repository: RepositoryInfo, destination: string): Promise<WorkspaceSnapshot> {
    await runCommand("git", ["fetch", "--no-tags", "origin", repository.baseBranch], { cwd: repository.path, timeoutMs: 120_000 });
    const baseSha = (await runCommand("git", ["rev-parse", "FETCH_HEAD"], { cwd: repository.path })).stdout.trim();
    await runCommand("git", ["worktree", "add", "--detach", destination, baseSha], { cwd: repository.path, timeoutMs: 120_000 });
    return { path: destination, baseSha };
  }

  async createCandidate(repository: RepositoryInfo, destination: string, candidateSha: string): Promise<WorkspaceSnapshot> {
    if (!/^[a-f0-9]{40,64}$/i.test(candidateSha)) throw new Error("Invalid candidate SHA");
    await runCommand("git", ["worktree", "add", "--detach", destination, candidateSha], { cwd: repository.path, timeoutMs: 30_000 });
    return { path: destination, baseSha: candidateSha };
  }

  async remove(repository: RepositoryInfo, workspacePath: string, discardChanges = false): Promise<void> {
    await runCommand("git", ["worktree", "remove", ...(discardChanges ? ["--force"] : []), workspacePath], { cwd: repository.path, timeoutMs: 30_000 });
  }
}

export async function resolveRepository(cwd: string): Promise<RepositoryInfo> {
  const root = (await runCommand("git", ["rev-parse", "--show-toplevel"], { cwd })).stdout.trim();
  const remote = (await runCommand("git", ["remote", "get-url", "origin"], { cwd: root })).stdout.trim();
  if (!remote) throw new Error("Git remote origin is required");
  const advertisedHead = (await runCommand("git", ["ls-remote", "--symref", "origin", "HEAD"], { cwd: root, timeoutMs: 30_000 })).stdout;
  const baseBranch = advertisedHead.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1] ?? "";
  if (!baseBranch) throw new Error("Could not determine origin's advertised default branch");
  const normalizedPath = path.resolve(root);
  const sanitizedRemote = safeRemote(remote);
  const baseSha = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: normalizedPath })).stdout.trim();
  const repoId = createHash("sha256").update(`${sanitizedRemote}\0${normalizedPath}`).digest("hex").slice(0, 20);
  return { path: normalizedPath, remote: sanitizedRemote, baseBranch, baseSha, repoId };
}
