import { describe, expect, it } from "vitest";
import {
  buildSetupPlan,
  ffmpegInstallOptions,
  formatAvailableDetails,
  recommendBackend,
  runInstallOption,
  toInstallChoice,
  type InstallOption,
} from "./setup-plan.js";

function optionWith(partial: Partial<InstallOption>): InstallOption {
  return {
    id: "opt",
    label: "An option",
    command: "true",
    args: [],
    display: "true",
    availabilityCommand: "true",
    ...partial,
  };
}

describe("runInstallOption", () => {
  it("streams stdout and stderr lines and reports success", async () => {
    const lines: string[] = [];
    const result = await runInstallOption(
      optionWith({ command: process.execPath, args: ["-e", "console.log('a'); console.error('b')"] }),
      (line) => lines.push(line),
    );
    expect(result).toEqual({ ok: true });
    expect(lines.sort()).toEqual(["a", "b"]);
  });

  it("reports the exit code when the installer fails", async () => {
    const lines: string[] = [];
    const result = await runInstallOption(
      optionWith({ command: process.execPath, args: ["-e", "process.exit(3)"] }),
      (line) => lines.push(line),
    );
    expect(result).toEqual({ ok: false, message: "Installer failed with exit code 3." });
    expect(lines).toEqual([]);
  });

  it("includes the last output line when the failing installer emits diagnostics", async () => {
    const lines: string[] = [];
    const result = await runInstallOption(
      optionWith({ command: process.execPath, args: ["-e", "console.error('network unreachable'); process.exit(1)"] }),
      (line) => lines.push(line),
    );
    expect(result).toEqual({ ok: false, message: "Installer failed with exit code 1: network unreachable" });
    expect(lines).toEqual(["network unreachable"]);
  });
});

describe("toInstallChoice", () => {
  it("marks sudo options as needing a terminal", () => {
    const choice = toInstallChoice(
      optionWith({ id: "apt", command: "sudo", args: ["apt", "install", "-y", "ffmpeg"], display: "sudo apt install -y ffmpeg" }),
      "ffmpeg",
    );
    expect(choice).toEqual({
      id: "apt",
      group: "ffmpeg",
      label: "An option",
      display: "sudo apt install -y ffmpeg",
      needsTerminal: true,
    });
  });

  it("leaves plain commands runnable", () => {
    expect(toInstallChoice(optionWith({ command: "uv" }), "tool").needsTerminal).toBe(false);
  });
});

describe("ffmpegInstallOptions", () => {
  it("passes non-interactive agreement flags to winget on Windows", () => {
    const winOptions = ffmpegInstallOptions("win32");
    const winget = winOptions.find((opt) => opt.id === "winget");
    expect(winget).toBeDefined();
    expect(winget!.args).toContain("--accept-source-agreements");
    expect(winget!.args).toContain("--accept-package-agreements");
  });
});

describe("buildSetupPlan (ffmpeg)", () => {
  it("does not duplicate ffmpeg install options into the tool part", async () => {
    const plan = await buildSetupPlan("ffmpeg");
    expect(plan.target.kind).toBe("dependency");
    expect(plan.tool.ready).toBe(true);
    expect(plan.tool.options).toEqual([]);
    expect(plan.tool.manualCommands).toEqual([]);
  });
});

describe("recommendBackend", () => {
  it("prefers an already-ready modern local backend over heavy whisper-local", async () => {
    const rec = await recommendBackend(
      [
        { name: "whisper-local", available: true },
        { name: "faster-whisper", available: true },
        { name: "transcribe-cpp", available: false },
      ],
      { platform: "linux", hasNvidia: false, hasUv: true, hasBrew: false },
    );
    expect(rec.backend).toBe("faster-whisper");
    expect(rec.reason.toLowerCase()).toContain("already");
  });

  it("recommends transcribe-cpp on NVIDIA GPU when nothing is installed yet", async () => {
    const rec = await recommendBackend(
      [{ name: "whisper-local", available: false }],
      { platform: "linux", hasNvidia: true, hasUv: true, hasBrew: false },
    );
    expect(rec.backend).toBe("transcribe-cpp");
    expect(rec.reason).toContain("CUDA");
  });

  it("recommends transcribe-cpp over whisper-local on CPU Linux", async () => {
    const rec = await recommendBackend([], { platform: "linux", hasNvidia: false, hasUv: false, hasBrew: false });
    expect(rec.backend).toBe("transcribe-cpp");
    const transcribeIdx = rec.ranked.findIndex((entry) => entry.name === "transcribe-cpp");
    const whisperLocalIdx = rec.ranked.findIndex((entry) => entry.name === "whisper-local");
    expect(transcribeIdx).toBeLessThan(whisperLocalIdx);
  });

  it("recommends whisper-cpp on macOS with Homebrew when uv is absent", async () => {
    const rec = await recommendBackend([], { platform: "darwin", hasNvidia: false, hasUv: false, hasBrew: true });
    expect(rec.backend).toBe("whisper-cpp");
  });
});

describe("formatAvailableDetails", () => {
  it("wraps version and command details in balanced parentheses", () => {
    expect(formatAvailableDetails(undefined, undefined)).toBe("");
    expect(formatAvailableDetails(undefined, "whisper")).toBe(" (whisper)");
    expect(formatAvailableDetails("v0.6.0", undefined)).toBe(" (v0.6.0)");
    expect(formatAvailableDetails("v0.6.0", "uv run transcribe-cpp")).toBe(" (v0.6.0 via uv run transcribe-cpp)");
  });
});
