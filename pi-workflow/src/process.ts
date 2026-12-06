import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  error?: string;
  timedOut: boolean;
  outputExceeded: boolean;
}

export async function captureCommand(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBuffer?: number } = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  const maxBuffer = options.maxBuffer ?? 2 * 1024 * 1024;
  return await new Promise<CommandResult>((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, shell: false, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let error: string | undefined;
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;
    let terminating = false;
    let totalBytes = 0;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ stdout, stderr, exitCode, durationMs: Date.now() - startedAt, error, timedOut, outputExceeded });
    };
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      if (child.pid && process.platform !== "win32") {
        try { process.kill(-child.pid, "SIGTERM"); } catch {}
      } else child.kill("SIGTERM");
      const force = setTimeout(() => {
        if (child.pid && process.platform !== "win32") {
          try { process.kill(-child.pid, "SIGKILL"); } catch {}
        } else child.kill("SIGKILL");
      }, 2000);
      force.unref();
    };
    const append = (target: "stdout" | "stderr", chunk: Buffer) => {
      totalBytes += chunk.length;
      const value = chunk.toString("utf8");
      if (target === "stdout") stdout = `${stdout}${value}`.slice(-maxBuffer);
      else stderr = `${stderr}${value}`.slice(-maxBuffer);
      if (totalBytes > maxBuffer && !outputExceeded) {
        outputExceeded = true;
        terminate();
      }
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs ?? 300_000);
    child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
    child.on("error", (cause) => { error = cause.message; });
    child.on("close", (code) => finish(code));
  });
}

export async function runCommand(command: string, args: string[], options: { cwd?: string; timeoutMs?: number; maxBuffer?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(command, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBuffer ?? 5 * 1024 * 1024,
      encoding: "utf8",
      windowsHide: true,
    });
    return { stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as Error & { code?: number | string; stdout?: string; stderr?: string; killed?: boolean };
    const detail = failure.stderr?.trim() || failure.message;
    throw new Error(`${command} ${args.join(" ")} failed${failure.code !== undefined ? ` (${failure.code})` : ""}: ${detail}`);
  }
}
