import { spawn } from "node:child_process";

export type PiRunMode = "read-only" | "implementation";

export interface PiRunner {
  run(prompt: string, cwd: string, mode?: PiRunMode): Promise<string>;
}

export class PiCliRunner implements PiRunner {
  private readonly executable: string;
  private readonly timeoutMs: number;

  constructor(executable = "pi", timeoutMs = 15 * 60 * 1000) {
    this.executable = executable;
    this.timeoutMs = timeoutMs;
  }

  async run(prompt: string, cwd: string, mode: PiRunMode = "read-only"): Promise<string> {
    const tools = mode === "implementation" ? "read,grep,find,ls,write,edit" : "read,grep,find,ls";
    const args = ["--mode", "json", "--print", "--no-session", "--no-extensions", "--no-mcp", "--tools", tools, prompt];
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(this.executable, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let lineBuffer = "";
      let lastAssistantText = "";
      let settled = false;
      const finishError = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      const processLine = (line: string) => {
        if (!line.trim()) return;
        try {
          const event = JSON.parse(line) as { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } };
          if (event.type !== "message_end" || event.message?.role !== "assistant") return;
          const text = event.message.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n").trim();
          if (text) lastAssistantText = text;
        } catch {
          return;
        }
      };
      const timeout = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        finishError(new Error(`Pi stage timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        lineBuffer += chunk;
        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
        if (stdout.length > 10 * 1024 * 1024) {
          child.kill("SIGTERM");
          finishError(new Error("Pi output exceeded the 10 MiB limit"));
        }
      });
      child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-64 * 1024); });
      child.on("error", (error) => finishError(new Error(`Could not start Pi: ${error.message}`)));
      child.on("close", (code) => {
        if (lineBuffer.trim()) processLine(lineBuffer);
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (code !== 0) return reject(new Error(`Pi exited with status ${code ?? "unknown"}: ${stderr.trim() || "no diagnostic output"}`));
        if (!lastAssistantText) return reject(new Error("Pi completed without a final assistant text response"));
        resolve(lastAssistantText);
      });
    });
  }
}
