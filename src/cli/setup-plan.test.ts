import { describe, expect, it } from "vitest";
import { runInstallOption, toInstallChoice, type InstallOption } from "./setup-plan.js";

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
