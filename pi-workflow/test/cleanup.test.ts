import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeOwnedWorkspaces } from "../src/pipeline.ts";
import type { RepositoryInfo, WorkspaceManager, WorkspaceSnapshot } from "../src/git.ts";

const repository: RepositoryInfo = { path: "/repo", remote: "https://github.com/team/repo.git", baseBranch: "main", baseSha: "a".repeat(40), repoId: "repo" };

test("cleanup attempts every run-owned workspace and preserves failed removals", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-workflow-cleanup-"));
  const runDirectory = path.join(root, "run");
  await fs.mkdir(runDirectory);
  const names = ["verification-worktree", "quality-worktree", "implementation-worktree"];
  const snapshots: WorkspaceSnapshot[] = [];
  for (const name of names) {
    const workspacePath = path.join(runDirectory, name);
    await fs.mkdir(workspacePath);
    snapshots.push({ path: workspacePath, baseSha: "a".repeat(40) });
  }
  const calls: string[] = [];
  const manager = {
    remove: async (_repository: RepositoryInfo, workspacePath: string) => {
      const name = path.basename(workspacePath);
      calls.push(name);
      if (name !== "quality-worktree") throw new Error(`${name} is busy`);
    },
  } as WorkspaceManager;
  const result = await removeOwnedWorkspaces(manager, repository, runDirectory, names.map((resource, index) => ({ resource, snapshot: snapshots[index], discard: true })));
  assert.deepEqual(calls, names);
  assert.deepEqual(result.removed, ["quality-worktree"]);
  assert.equal(result.failures.length, 2);
  assert.deepEqual(result.failures.map((failure) => failure.preservedPath), [snapshots[0].path, snapshots[2].path]);
  const outside = path.join(root, "unrelated");
  await fs.mkdir(outside);
  calls.length = 0;
  const rejected = await removeOwnedWorkspaces(manager, repository, runDirectory, [{ resource: "unrelated", snapshot: { path: outside, baseSha: "a".repeat(40) }, discard: true }]);
  assert.deepEqual(calls, []);
  assert.match(rejected.failures[0].message, /outside the run-owned directory/);
  await fs.rm(root, { recursive: true, force: true });
});
