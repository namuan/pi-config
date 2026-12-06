import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { runCommand } from "./process.ts";
import type { RunIdentity } from "./storage.ts";
import { writeText } from "./storage.ts";

export interface CapturedChanges {
  files: string[];
  patch: string;
  patchSha256: string;
}

const sensitivePath = /(^|\/)(\.env($|\.)|\.npmrc$|\.pypirc$|id_(rsa|ed25519)$|[^/]*(secret|credential|private[-_]?key)[^/]*$)/i;
const protectedPath = /(^|\/)(AGENTS\.md|READINESS\.md|VERIFICATION\.md|\.pi-workflow)(\.ya?ml)?($|\/)|^\.github\/workflows\//i;
const secretContent = /(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b)/;

export async function captureChanges(workspacePath: string, baseSha: string, identity: RunIdentity): Promise<CapturedChanges> {
  await runCommand("git", ["add", "-A", "--", "."], { cwd: workspacePath, timeoutMs: 30_000 });
  const nameOutput = (await runCommand("git", ["diff", "--cached", "--name-only", "-z", "--no-renames", baseSha, "--"], { cwd: workspacePath })).stdout;
  const files = nameOutput.split("\0").filter(Boolean);
  if (files.length === 0) return { files, patch: "", patchSha256: createHash("sha256").update("").digest("hex") };
  const unsafe = files.filter((file) => path.posix.isAbsolute(file) || file.split("/").includes("..") || sensitivePath.test(file) || protectedPath.test(file));
  if (unsafe.length) throw new Error(`Implementation changed a protected or sensitive path: ${unsafe.join(", ")}`);
  const numstat = (await runCommand("git", ["diff", "--cached", "--numstat", "-z", "--no-renames", baseSha, "--"], { cwd: workspacePath })).stdout;
  if (numstat.split("\0").some((entry) => entry.split("\t").slice(0, 2).includes("-"))) throw new Error("Binary file changes are not accepted by the implementation stage");
  for (const file of files) {
    try {
      const stat = await fs.lstat(path.join(workspacePath, file));
      if (stat.isSymbolicLink()) throw new Error(`Implementation created a symbolic link: ${file}`);
      if (stat.isFile()) {
        const content = await fs.readFile(path.join(workspacePath, file), "utf8");
        if (content.includes("\u0000") || secretContent.test(content)) throw new Error(`Implementation produced a binary file or secret-like content in ${file}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Implementation")) throw error;
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  const patch = (await runCommand("git", ["diff", "--cached", "--binary", "--no-ext-diff", "--no-renames", baseSha, "--"], { cwd: workspacePath, maxBuffer: 30 * 1024 * 1024 })).stdout;
  if (patch.length > 20 * 1024 * 1024) throw new Error("Implementation patch exceeds the 20 MiB safety limit");
  if (secretContent.test(patch)) throw new Error("Implementation patch contains secret-like content");
  await writeText(identity, "implementation.patch", patch);
  return { files, patch, patchSha256: createHash("sha256").update(patch).digest("hex") };
}

export async function createCandidate(repositoryPath: string, workspacePath: string, baseSha: string, identity: RunIdentity): Promise<{ treeSha: string; candidateSha: string; bundleSha256: string }> {
  const treeSha = (await runCommand("git", ["write-tree"], { cwd: workspacePath })).stdout.trim();
  const candidateSha = (await runCommand("git", ["-c", "user.name=Pi Workflow", "-c", "user.email=pi-workflow@localhost", "commit-tree", treeSha, "-p", baseSha, "-m", `${identity.jiraKey} implementation candidate`], { cwd: workspacePath })).stdout.trim();
  if (!/^[a-f0-9]{40,64}$/i.test(candidateSha)) throw new Error("Git did not return a valid candidate commit SHA");
  const bundlePath = path.join(identity.directory, "candidate.bundle");
  const candidateRef = `refs/pi-workflow/candidates/${identity.runId}`;
  await runCommand("git", ["update-ref", candidateRef, candidateSha], { cwd: repositoryPath });
  try {
    await runCommand("git", ["bundle", "create", bundlePath, candidateRef, `^${baseSha}`], { cwd: repositoryPath, timeoutMs: 60_000, maxBuffer: 5 * 1024 * 1024 });
    await runCommand("git", ["bundle", "verify", bundlePath], { cwd: repositoryPath, timeoutMs: 30_000 });
    await fs.chmod(bundlePath, 0o600);
    const bundle = await fs.readFile(bundlePath);
    return { treeSha, candidateSha, bundleSha256: createHash("sha256").update(bundle).digest("hex") };
  } finally {
    await runCommand("git", ["update-ref", "-d", candidateRef], { cwd: repositoryPath });
  }
}
