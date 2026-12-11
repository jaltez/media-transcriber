import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * The TUI runs every probe, transcription, scan, install, and update as a
 * child `media-transcriber` process in --json mode: one code path, identical
 * behavior between CLI and TUI.
 */

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr?: string;
  cancelled?: boolean;
}

export interface CliProcess {
  args: string[];
  result: Promise<CliResult>;
  cancel(): void;
}

export type CliStarter = (args: string[], onStderrLine?: (line: string) => void) => CliProcess;

const MAX_STDERR_LINES = 20;
const KILL_ESCALATION_MS = 2000;
const EXIT_FALLBACK_MS = 500;

/**
 * CLI children run under Node when available (except when running TypeScript
 * source directly under Bun): execa's early-error path is broken under Bun,
 * and Node is the CLI's supported runtime for compiled builds.
 */
export function cliRuntime(): { command: string; prefix: string[] } {
  const entry = process.argv[1] ?? "";
  if (!process.versions.bun || entry.endsWith(".ts")) {
    return { command: process.execPath, prefix: [] };
  }
  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    const exe = process.platform === "win32" ? "node.exe" : "node";
    const candidate = `${dir}${dir.endsWith("/") ? "" : "/"}${exe}`;
    if (existsSync(candidate)) return { command: candidate, prefix: [] };
  }
  return { command: process.execPath, prefix: [] };
}

function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof proc.pid === "number") {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fall back to direct kill if process group already exited.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Already gone.
  }
}

export function startCli(args: string[], onStderrLine?: (line: string) => void): CliProcess {
  const entry = process.argv[1]!;
  const runtime = cliRuntime();
  let active: ChildProcess | null = spawn(runtime.command, [...runtime.prefix, entry, ...args], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stdout = "";
  let stderrBuffer = "";
  const stderrTail: string[] = [];
  let settled = false;
  let cancelled = false;
  let killTimer: NodeJS.Timeout | undefined;
  let exitFallbackTimer: NodeJS.Timeout | undefined;
  const { promise, resolve: resolveResult } = Promise.withResolvers<CliResult>();

  const recordStderrLine = (raw: string): void => {
    const line = raw.replace(/\r$/, "");
    if (line.length > 0) {
      stderrTail.push(line);
      if (stderrTail.length > MAX_STDERR_LINES) stderrTail.shift();
    }
    onStderrLine?.(line);
  };

  const flushStderr = (): void => {
    if (stderrBuffer.length > 0) {
      const rest = stderrBuffer;
      stderrBuffer = "";
      recordStderrLine(rest);
    }
  };

  const finish = (code: number | null, errorMessage?: string): void => {
    if (settled) return;
    settled = true;
    clearTimeout(killTimer);
    clearTimeout(exitFallbackTimer);
    flushStderr();
    if (active !== null) {
      active.stdout?.removeAllListeners();
      active.stderr?.removeAllListeners();
      active.removeAllListeners();
      active = null;
    }
    const stderr = errorMessage
      ? (stderrTail.length > 0 ? `${stderrTail.join("\n")}\n${errorMessage}` : errorMessage)
      : stderrTail.join("\n");
    resolveResult({ code, stdout, stderr, cancelled });
  };

  active.stdout!.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  active.stderr!.on("data", (chunk: Buffer) => {
    stderrBuffer += chunk.toString();
    let newline = stderrBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = stderrBuffer.slice(0, newline);
      stderrBuffer = stderrBuffer.slice(newline + 1);
      recordStderrLine(line);
      newline = stderrBuffer.indexOf("\n");
    }
  });
  active.on("error", (err: Error) => {
    finish(null, err.message);
  });
  active.on("exit", (code) => {
    if (settled || exitFallbackTimer !== undefined) return;
    exitFallbackTimer = setTimeout(() => finish(code), EXIT_FALLBACK_MS);
    exitFallbackTimer.unref?.();
  });
  active.on("close", (code) => {
    finish(code);
  });

  return {
    args,
    result: promise,
    cancel() {
      if (settled || !active) return;
      cancelled = true;
      killProcessTree(active, "SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          if (!settled && active) killProcessTree(active, "SIGKILL");
        }, KILL_ESCALATION_MS);
        killTimer.unref?.();
      }
    },
  };
}

/** Open a file or folder with the platform's default application. */
export function openInSystemApp(path: string): boolean {
  if (!existsSync(path)) return false;
  const opener =
    process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const openerArgs = process.platform === "win32" ? ["/c", "start", "", path] : [path];
  try {
    const child = spawn(opener, openerArgs, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
