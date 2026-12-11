import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  SETTINGS_ENV,
  customizedSettingKeys,
  effective,
  loadSettings,
  loadSettingsOrDefaults,
  parseSettings,
  saveSettings,
  settingsPath,
  updateSettingKey,
} from "./settings.js";
describe("settings", () => {
  let dir: string;
  let file: string;
  let previousEnv: string | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mt-settings-"));
    file = join(dir, "config.json");
    previousEnv = process.env[SETTINGS_ENV];
    process.env[SETTINGS_ENV] = file;
  });

  afterEach(async () => {
    if (previousEnv === undefined) delete process.env[SETTINGS_ENV];
    else process.env[SETTINGS_ENV] = previousEnv;
    await rm(dir, { recursive: true, force: true });
  });

  it("gives the defaults when the file is missing", async () => {
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(settingsPath()).toBe(file);
  });

  it("fills the rest around a partial file", async () => {
    await writeFile(file, JSON.stringify({ transcribe: { backend: "transcribe-cpp" } }), "utf-8");
    const settings = await loadSettings();
    expect(settings.transcribe.backend).toBe("transcribe-cpp");
    expect(settings.transcribe.device).toBe("auto");
    expect(settings.enhance.engine).toBe("basic");
    expect(settings.tui.theme).toBe("auto");
    expect(settings.enhanceOptions.humNotch).toBe(true);
  });

  it("rejects a bad value naming the key", () => {
    expect(() => parseSettings({ transcribe: { device: "gpu" } }))
      .toThrowError(/^transcribe\.device:/);
  });

  it("strips unknown keys", () => {
    const settings = parseSettings({ bogus: true, transcribe: { backend: "whisper-local", nonsense: 1 } }) as Settings & { bogus?: unknown };
    expect(settings.bogus).toBeUndefined();
    expect((settings.transcribe as Record<string, unknown>)["nonsense"]).toBeUndefined();
  });

  it("round-trips saveSettings and leaves no tmp file", async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.transcribe.backend = "transcribe-cpp";
    settings.transcribe.splitThreshold = 600;
    settings.enhance.report = true;
    await saveSettings(settings);
    expect(await loadSettings()).toEqual(settings);
    const diskText = await readFile(file, "utf-8");
    expect(diskText).toContain("\"backend\": \"transcribe-cpp\"");
    expect(diskText).not.toContain("\"device\"");
    expect(customizedSettingKeys(settings)).toEqual([
      "transcribe.backend",
      "transcribe.splitThreshold",
      "enhance.report",
    ]);
    const entries = await readdir(dir);
    expect(entries.filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects invalid settings in saveSettings before touching disk", async () => {
    const bad = structuredClone(DEFAULT_SETTINGS);
    (bad.transcribe as Record<string, unknown>)["enhancer"] = "off";
    await expect(saveSettings(bad)).rejects.toThrowError(/^transcribe\.enhancer:/);
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(() => parseSettings({ transcribe: { backend: "bogus-engine" } }))
      .toThrowError(/^transcribe\.backend:/);
  });
  it("repairs a single broken key via updateSettingKey without wiping other overrides", async () => {
    await writeFile(
      file,
      JSON.stringify({ transcribe: { backend: "transcribe-cpp", enhancer: "off" } }),
      "utf-8",
    );
    const fallback = await loadSettingsOrDefaults();
    expect(fallback.error).toBeDefined();
    expect(fallback.settings).toEqual(DEFAULT_SETTINGS);

    const repaired = await updateSettingKey("transcribe.enhancer", "none");
    expect(repaired.transcribe.backend).toBe("transcribe-cpp");
    expect(repaired.transcribe.enhancer).toBe("none");
    expect((await loadSettings()).transcribe.backend).toBe("transcribe-cpp");
  });

  it("does not mutate DEFAULT_SETTINGS when file is missing", async () => {
    const loaded = await loadSettings();
    loaded.transcribe.backend = "parakeet";
    expect(DEFAULT_SETTINGS.transcribe.backend).toBe("whisper-local");
  });

  it("effective prefers flag, then saved, then fallback", () => {
    const command = { getOptionValueSource: (key: string) => (key === "backend" ? "cli" : "default") };
    expect(effective(command, "backend", "from-flag", "saved", "fallback")).toBe("from-flag");
    expect(effective(command, "device", "from-flag", "saved", "fallback")).toBe("saved");
    expect(effective(command, "device", "from-flag", undefined, "fallback")).toBe("fallback");
  });
});
