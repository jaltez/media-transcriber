import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";

/**
 * The TUI runs every probe, transcription, scan, install, and update as a
 * child `media-transcriber` process in --json mode: one code path, identical
 * behavior between CLI and TUI.
 */

export interface CliResult {
  code: number | null;
  stdout: string;
}

export interface CliProcess {
  args: string[];
  result: Promise<CliResult>;
  cancel(): void;
}

export type CliStarter = (args: string[], onStderrLine?: (line: string) => void) => CliProcess;

/**
 * CLI children run under Node when available: execa's early-error path is
 * broken under Bun (createDummyStreams assigns to a readonly property), and
 * Node is the CLI's supported runtime anyway.
 */
export function cliRuntime(): { command: string; prefix: string[] } {
  if (!process.versions.bun) return { command: process.execPath, prefix: [] };
  for (const dir of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    const exe = process.platform === "win32" ? "node.exe" : "node";
    const candidate = `${dir}${dir.endsWith("/") ? "" : "/"}${exe}`;
    if (existsSync(candidate)) return { command: candidate, prefix: [] };
  }
  return { command: process.execPath, prefix: [] };
}

export function startCli(args: string[], onStderrLine?: (line: string) => void): CliProcess {
  const entry = process.argv[1]!;
  const runtime = cliRuntime();
  let active: ChildProcess | null = spawn(runtime.command, [...runtime.prefix, entry, ...args], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderrBuffer = "";
  const { promise, resolve: resolveResult } = Promise.withResolvers<CliResult>();

  active.stdout!.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  active.stderr!.on("data", (chunk: Buffer) => {
    stderrBuffer += chunk.toString();
    let newline = stderrBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = stderrBuffer.slice(0, newline);
      stderrBuffer = stderrBuffer.slice(newline + 1);
      onStderrLine?.(line);
      newline = stderrBuffer.indexOf("\n");
    }
  });
  active.on("close", (code) => {
    if (active !== null) active.removeAllListeners();
    active = null;
    resolveResult({ code, stdout });
  });

  return {
    args,
    result: promise,
    cancel() {
      active?.kill("SIGTERM");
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
    spawn(opener, openerArgs, { detached: true, stdio: "ignore" }).unref();
    return true;
  } catch {
    return false;
  }
}

export function baseName(path: string): string {
  return basename(path);
}
