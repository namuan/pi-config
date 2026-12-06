import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GitWorktreeManager, resolveRepository } from "../src/git.ts";
import { runCommand } from "../src/process.ts";

async function temporaryDirectory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-git-"));
}

test("Git worktree manager fetches a detached baseline and removes only its owned workspace", async () => {
  const directory = await temporaryDirectory();
  const repositoryPath = path.join(directory, "repo");
  const remotePath = path.join(directory, "remote.git");
  const worktreePath = path.join(directory, "run", "worktree");
  await fs.mkdir(path.join(directory, "run"));
  await runCommand("git", ["init", "--quiet", "--initial-branch=main", repositoryPath]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.email", "test@example.com"]);
  await runCommand("git", ["-C", repositoryPath, "config", "user.name", "Workflow Test"]);
  await fs.writeFile(path.join(repositoryPath, "source.txt"), "baseline\n");
  await runCommand("git", ["-C", repositoryPath, "add", "source.txt"]);
  await runCommand("git", ["-C", repositoryPath, "commit", "--quiet", "-m", "baseline"]);
  await runCommand("git", ["clone", "--quiet", "--bare", repositoryPath, remotePath]);
  await runCommand("git", ["-C", repositoryPath, "remote", "add", "origin", remotePath]);
  const resolved = await resolveRepository(repositoryPath);
  assert.equal(resolved.baseBranch, "main");
  const statusBefore = (await runCommand("git", ["-C", repositoryPath, "status", "--porcelain"])).stdout;
  const manager = new GitWorktreeManager();
  const workspace = await manager.create({ path: repositoryPath, remote: remotePath, baseBranch: "main", baseSha: "ignored", repoId: "repo" }, worktreePath);
  assert.equal(await fs.readFile(path.join(workspace.path, "source.txt"), "utf8"), "baseline\n");
  assert.equal((await runCommand("git", ["-C", repositoryPath, "status", "--porcelain"])).stdout, statusBefore);
  await manager.remove({ path: repositoryPath, remote: remotePath, baseBranch: "main", baseSha: "ignored", repoId: "repo" }, workspace.path);
  await assert.rejects(fs.access(workspace.path));
  await fs.rm(directory, { recursive: true, force: true });
});
