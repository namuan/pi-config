import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { captureCommand, runCommand } from "./process.ts";
import { writeJson, type RunIdentity } from "./storage.ts";
import type { StageCheck, StageResult } from "./contracts.ts";

interface PackageManifest {
  scripts?: Record<string, string>;
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface ExecutedCommand {
  id: string;
  argv: string[];
  cwd: string;
  environment: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  outputExceeded: boolean;
  workspaceModified: boolean;
  error?: string;
  testCount?: number;
  testDeclarations?: number;
  stdout: string;
  stderr: string;
}

export interface QualityOutcome {
  status: "PASS" | "FAIL" | "BLOCKED";
  summary: string;
  checks: StageCheck[];
  findings: StageResult["findings"];
  evidence: StageResult["evidence"];
  artifacts: string[];
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(`${JSON.stringify(value, null, 2)}\n`).digest("hex");
}

function redact(value: string): string {
  return value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]")
    .replace(/((?:_authToken|password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*)[^\s,;"']+/gi, "$1[REDACTED]");
}

function parseTestCount(output: string): number | undefined {
  const patterns = [
    /(?:ℹ\s*)?tests?\s+(\d+)\s*$/im,
    /tests?\s+(\d+)\s+passed\b/i,
    /tests?:\s*(\d+)\s+(?:passed|total)\b/i,
    /(?:^|\n)\s*(\d+)\s+passing\b/i,
    /(?:^|\n)1\.\.(\d+)\s*(?:\n|$)/,
  ];
  for (const pattern of patterns) {
    const match = output.match(pattern);
    if (match) return Number(match[1]);
  }
  if (/no tests?(?: were)? found|no test files/i.test(output)) return 0;
  return undefined;
}

async function countTestDeclarations(workspacePath: string): Promise<number> {
  const output = await runCommand("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: workspacePath });
  const testFiles = output.stdout.split("\0").filter((file) => /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) && /\.[cm]?[jt]sx?$/.test(file) && !file.split("/").includes(".."));
  let declarations = 0;
  for (const file of testFiles) {
    const source = await fs.readFile(path.join(workspacePath, file), "utf8").catch(() => "");
    declarations += [...source.matchAll(/\b(?:test|it|specify)(?:\.(?:each|todo|only|skip))?\s*\(/g)].length;
  }
  return declarations;
}

function hasDependencies(manifest: PackageManifest): boolean {
  return [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies].some((items) => items && Object.keys(items).length > 0);
}

function sameRecord(left: Record<string, string> = {}, right: Record<string, string> = {}): boolean {
  const keys = (value: Record<string, string>) => Object.keys(value).sort();
  return JSON.stringify(keys(left).map((key) => [key, left[key]])) === JSON.stringify(keys(right).map((key) => [key, right[key]]));
}

async function readBaselineManifest(repositoryPath: string, baseSha: string): Promise<PackageManifest> {
  const output = await runCommand("git", ["show", `${baseSha}:package.json`], { cwd: repositoryPath });
  const parsed = JSON.parse(output.stdout) as PackageManifest;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Baseline package.json is not an object");
  return parsed;
}

async function hasBaselineFile(repositoryPath: string, baseSha: string, file: string): Promise<boolean> {
  try {
    await runCommand("git", ["cat-file", "-e", `${baseSha}:${file}`], { cwd: repositoryPath });
    return true;
  } catch {
    return false;
  }
}

function commandEnvironment(home: string): NodeJS.ProcessEnv {
  const temp = path.join(home, "tmp");
  return {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    CI: "true",
    NO_COLOR: "1",
    TERM: "dumb",
    NPM_CONFIG_USERCONFIG: path.join(home, "npmrc"),
    npm_config_userconfig: path.join(home, "npmrc"),
    NPM_CONFIG_CACHE: path.join(home, "npm-cache"),
    npm_config_cache: path.join(home, "npm-cache"),
  };
}

async function execute(workspacePath: string, home: string, id: string, argv: string[], timeoutMs: number): Promise<ExecutedCommand> {
  const result = await captureCommand(argv[0], argv.slice(1), { cwd: workspacePath, env: commandEnvironment(home), timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  const output = `${result.stdout}\n${result.stderr}`;
  const testCount = id === "test" ? parseTestCount(output) : undefined;
  return {
    id,
    argv,
    cwd: workspacePath,
    environment: "isolated HOME/TMP, minimal PATH/locale/CI variables, credential variables omitted",
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    outputExceeded: result.outputExceeded,
    workspaceModified: false,
    error: result.error,
    testCount,
    stdout: redact(result.stdout),
    stderr: redact(result.stderr),
  };
}

function hasCandidateChanges(status: string): boolean {
  return status.split("\n").filter(Boolean).some((line) => !/^\?\? node_modules\/?$/.test(line));
}

function commandStatus(command: ExecutedCommand): StageCheck["status"] {
  if (command.error || command.timedOut || command.outputExceeded || command.exitCode === null) return "UNVERIFIED";
  if (command.exitCode !== 0 || command.workspaceModified || (command.id === "test" && (command.testCount === 0 || command.testDeclarations === 0))) return "FAIL";
  if (command.id === "test" && (command.testCount === undefined || command.testDeclarations === undefined)) return "UNVERIFIED";
  return "PASS";
}

export async function runQualityGates(repositoryPath: string, workspacePath: string, baseSha: string, candidateSha: string, plannedCommands: Array<{ id: string; argv: string[]; reason: string }>, identity: RunIdentity): Promise<QualityOutcome> {
  const commands: ExecutedCommand[] = [];
  const policyFailures: string[] = [];
  const failures: string[] = [];
  let baseline: PackageManifest | undefined;
  let candidate: PackageManifest | undefined;
  let baselinePackageSha: string | undefined;
  let lockName: string | undefined;
  let lockBlobSha: string | undefined;
  try {
    baseline = await readBaselineManifest(repositoryPath, baseSha);
    baselinePackageSha = (await runCommand("git", ["rev-parse", `${baseSha}:package.json`], { cwd: repositoryPath })).stdout.trim();
    candidate = JSON.parse(await fs.readFile(path.join(workspacePath, "package.json"), "utf8")) as PackageManifest;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error("Candidate package.json is not an object");
  } catch (error) {
    policyFailures.push(`No valid baseline and candidate npm manifests are available: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (baseline && candidate) {
    if (!sameRecord(baseline.scripts, candidate.scripts)) policyFailures.push("Candidate changed package scripts; quality command policy must remain unchanged from baseline");
    if (typeof baseline.packageManager !== "undefined" && (typeof baseline.packageManager !== "string" || baseline.packageManager.split("@")[0] !== "npm")) policyFailures.push(`Unsupported baseline package manager: ${baseline.packageManager}`);
    if (candidate.packageManager !== baseline.packageManager) policyFailures.push("Candidate changed packageManager policy");
    const scripts = baseline.scripts ?? {};
    if (typeof scripts.test !== "string" || !scripts.test.trim()) policyFailures.push("Baseline package.json has no mandatory test script");
    const dependencyChange = hasDependencies(baseline) || hasDependencies(candidate);
    lockName = await hasBaselineFile(repositoryPath, baseSha, "package-lock.json") ? "package-lock.json" : await hasBaselineFile(repositoryPath, baseSha, "npm-shrinkwrap.json") ? "npm-shrinkwrap.json" : undefined;
    if (lockName) lockBlobSha = (await runCommand("git", ["rev-parse", `${baseSha}:${lockName}`], { cwd: repositoryPath })).stdout.trim();
    if (dependencyChange && !lockName) policyFailures.push("Dependencies are present but the baseline has no npm lockfile; reproducible quality execution is unavailable");
    if (dependencyChange && lockName && !await fs.stat(path.join(workspacePath, lockName)).then(() => true, () => false)) policyFailures.push(`Candidate is missing baseline lockfile ${lockName}`);
    let npmrc = "";
    try {
      npmrc = await fs.readFile(path.join(workspacePath, ".npmrc"), "utf8");
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") policyFailures.push("Candidate .npmrc could not be inspected safely");
    }
    if (/(?:_auth(?:Token)?|_password|password\s*=|username\s*=|(?:^|\s)(?:token|auth)\s*=)/i.test(npmrc)) policyFailures.push("Candidate .npmrc contains authentication settings and cannot be used by the quality runner");
    const recognizedScripts = new Set(["test", "lint", "typecheck", "type-check", "check-types", "build"]);
    for (const planned of plannedCommands) {
      const name = planned.argv[1] === "test" && planned.argv.length === 2 ? "test" : planned.argv[1] === "run" && planned.argv.length === 3 ? planned.argv[2] : undefined;
      if (!name || !recognizedScripts.has(name) || typeof baseline.scripts?.[name] !== "string" || !baseline.scripts[name]!.trim()) policyFailures.push(`Planned quality command ${planned.id} is not covered by a recognized baseline npm gate`);
    }
  }

  const qualityHome = path.join(identity.directory, "quality-home");
  await fs.mkdir(path.join(qualityHome, "tmp"), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(qualityHome, "npm-cache"), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(qualityHome, "npmrc"), "", { mode: 0o600 });
  const checks: StageCheck[] = [];
  const baselineScripts = baseline?.scripts ?? {};
  const checkNames = ["test", "lint", "typecheck", "type-check", "check-types", "build"].filter((name) => typeof baselineScripts[name] === "string" && baselineScripts[name]!.trim());
  if (policyFailures.length) {
    checks.push({ id: "quality-policy", description: "Baseline-derived npm quality policy is valid and unchanged", mandatory: true, status: "UNVERIFIED", evidenceIds: [], reason: policyFailures.join("; ") });
    if (baseline && typeof baseline.scripts?.test !== "string") checks.push({ id: "quality-test", description: "Run frozen baseline npm test script", mandatory: true, status: "UNVERIFIED", evidenceIds: [], reason: "No baseline test script is available" });
    for (const name of checkNames) checks.push({ id: `quality-${name}`, description: `Run frozen baseline npm script: ${name}`, mandatory: true, status: "UNVERIFIED", evidenceIds: [], reason: "Not run because the baseline quality policy is invalid" });
  } else if (baseline && candidate) {
    checks.push({ id: "quality-policy", description: "Baseline-derived npm quality policy is valid and unchanged", mandatory: true, status: "PASS", evidenceIds: [] });
    let dependenciesReady = true;
    if (hasDependencies(baseline) || hasDependencies(candidate)) {
      const install = await execute(workspacePath, qualityHome, "install", ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-progress"], 600_000);
      install.workspaceModified = hasCandidateChanges((await runCommand("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: workspacePath })).stdout);
      commands.push(install);
      const status = commandStatus(install);
      checks.push({ id: "dependency-install", description: "Frozen npm dependencies installed from the candidate lockfile without lifecycle scripts", mandatory: true, status, evidenceIds: ["quality-command-log"], ...(status === "PASS" ? {} : { reason: install.error || (install.timedOut ? "Dependency installation timed out" : `npm ci exited ${install.exitCode}`) }) });
      if (status !== "PASS") {
        failures.push("Candidate dependencies could not be installed reproducibly");
        dependenciesReady = false;
      }
    }
    if (dependenciesReady) {
      for (let index = 0; index < checkNames.length; index += 1) {
        const name = checkNames[index];
        const id = name === "test" ? "test" : `script-${name}`;
        const command = await execute(workspacePath, qualityHome, id, ["npm", "run", name], name === "test" ? 600_000 : 300_000);
        command.workspaceModified = hasCandidateChanges((await runCommand("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: workspacePath })).stdout);
        commands.push(command);
        if (name === "test" && command.testCount !== undefined) command.testDeclarations = await countTestDeclarations(workspacePath);
        const status = commandStatus(command);
        checks.push({ id: `quality-${name}`, description: `Run frozen baseline npm script: ${name}`, mandatory: true, status, evidenceIds: ["quality-command-log"], ...(status === "PASS" ? {} : { reason: command.error || (command.timedOut ? "Command timed out" : command.outputExceeded ? "Command output exceeded the safety limit" : command.exitCode !== 0 ? `Command exited ${command.exitCode}` : command.workspaceModified ? "Command changed files in the immutable candidate worktree" : name === "test" && command.testDeclarations === 0 ? "No test registrations found in candidate test files" : name === "test" && (command.testCount === undefined || command.testDeclarations === undefined) ? "Test count could not be established" : name === "test" ? "No tests were reported" : "Check did not pass") }) });
        if (status !== "PASS") failures.push(`${name} check did not pass with verifiable evidence`);
        if (command.workspaceModified || command.error || command.timedOut || command.outputExceeded || command.exitCode === null) {
          for (const skipped of checkNames.slice(index + 1)) checks.push({ id: `quality-${skipped}`, description: `Run frozen baseline npm script: ${skipped}`, mandatory: true, status: "UNVERIFIED", evidenceIds: ["quality-command-log"], reason: "Not run because a previous quality command did not preserve candidate integrity" });
          break;
        }
      }
    } else {
      if (typeof baseline.scripts?.test !== "string") checks.push({ id: "quality-test", description: "Run frozen baseline npm test script", mandatory: true, status: "UNVERIFIED", evidenceIds: ["quality-command-log"], reason: "Not run because dependency installation failed" });
      for (const name of checkNames) checks.push({ id: `quality-${name}`, description: `Run frozen baseline npm script: ${name}`, mandatory: true, status: "UNVERIFIED", evidenceIds: ["quality-command-log"], reason: "Not run because dependency installation failed" });
    }
  }

  const policySha256 = hashJson({ baselinePackageSha, scripts: baseline?.scripts ?? null, packageManager: baseline?.packageManager ?? null, lockName: lockName ?? null, lockBlobSha: lockBlobSha ?? null, plannedCommands });
  const log = { schemaVersion: 1, baseSha, candidateSha, policySha256, plannedCommands, commands };
  await writeJson(identity, "quality-commands.json", log);
  const logEvidence = { id: "quality-command-log", kind: "command" as const, artifact: "quality-commands.json", sha256: hashJson(log), candidateSha, description: "Redacted deterministic command outputs, exit statuses, durations, and observed test counts" };
  for (const check of checks) if (check.evidenceIds.length === 0) check.evidenceIds.push(logEvidence.id);
  const allFailures = [...policyFailures, ...failures];
  const status: QualityOutcome["status"] = checks.some((check) => check.status === "FAIL") ? "FAIL" : allFailures.length ? "BLOCKED" : "PASS";
  const report = { schemaVersion: 1, baseSha, candidateSha, policySha256, status, checks, failures: allFailures };
  await writeJson(identity, "quality-report.json", report);
  const reportEvidence = { id: "quality-report", kind: "observation" as const, artifact: "quality-report.json", sha256: hashJson(report), candidateSha, description: "Quality policy and gate results bound to the immutable candidate SHA" };
  const findings = allFailures.map((description, index) => ({ id: `QUALITY-${index + 1}`, severity: "high" as const, category: "quality", description, blocking: true, evidenceIds: ["quality-report", "quality-command-log"] }));
  return {
    status,
    summary: status === "PASS" ? `All ${checks.filter((check) => check.mandatory).length} mandatory baseline quality checks passed` : allFailures.join("; "),
    checks,
    findings,
    evidence: [logEvidence, reportEvidence],
    artifacts: ["quality-report.json", "quality-commands.json"],
  };
}
