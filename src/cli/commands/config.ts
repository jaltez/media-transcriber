import { Command, Option } from "commander";
import pc from "picocolors";
import { rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { ExitCode } from "../../types/index.js";
import {
  SETTINGS_KEYS,
  SettingsError,
  clearSettingKey,
  explainSettingsError,
  formatSettingValue,
  loadSettings,
  saveSettings,
  settingsPath,
  settingsValue,
  type Settings,
} from "../../config/settings.js";

function failJson(message: string, json: boolean): never {
  if (json) {
    console.log(JSON.stringify({ error: "config_error", message }));
  } else {
    console.error(pc.red(message));
  }
  process.exit(ExitCode.CONFIG_ERROR);
}

/** Load the settings file; a broken file prints the explanation and exits CONFIG_ERROR. */
async function loadOrFail(json: boolean): Promise<Settings> {
  try {
    return await loadSettings();
  } catch (err) {
    if (err instanceof SettingsError) {
      failJson(explainSettingsError(err), json);
    }
    throw err;
  }
}

function unknownSetting(key: string, json: boolean): never {
  failJson(`Unknown setting '${key}'. Run 'media-transcriber config' to list them.`, json);
}

function jsonValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

interface JsonOpts { json?: boolean }

const jsonFlag = (extra = "") => new Option("--json", `Machine-readable JSON output${extra}`);

const pathCommand = new Command("path")
  .description("Print the settings file path")
  .addOption(jsonFlag())
  .action((_opts: JsonOpts, command: Command) => {
    const file = settingsPath();
    if (command.optsWithGlobals().json === true) {
      console.log(JSON.stringify({ path: file }));
    } else {
      console.log(file);
    }
    process.exit(ExitCode.SUCCESS);
  });

const getCommand = new Command("get")
  .description("Print one setting's current value")
  .argument("<key>", "Setting key, e.g. transcribe.backend")
  .addOption(jsonFlag())
  .action(async (key: string, _opts: JsonOpts, command: Command) => {
    const json = command.optsWithGlobals().json === true;
    const def = SETTINGS_KEYS.find(candidate => candidate.key === key);
    if (!def) unknownSetting(key, json);
    const settings = await loadOrFail(json);
    const value = settingsValue(settings, key);
    if (json) {
      console.log(JSON.stringify({ key, value: jsonValue(value) }));
    } else {
      console.log(formatSettingValue(value));
    }
    process.exit(ExitCode.SUCCESS);
  });

const setCommand = new Command("set")
  .description("Save one setting; it becomes the default for every later command")
  .argument("<key>", "Setting key, e.g. transcribe.backend")
  .argument("<value>", "New value")
  .addOption(jsonFlag())
  .action(async (key: string, value: string, _opts: JsonOpts, command: Command) => {
    const json = command.optsWithGlobals().json === true;
    const def = SETTINGS_KEYS.find(candidate => candidate.key === key);
    if (!def) unknownSetting(key, json);
    let parsed: unknown;
    try {
      parsed = def.parse(value);
    } catch (err) {
      failJson((err as Error).message, json);
    }
    const settings = await loadOrFail(json);
    const parts = key.split(".");
    let obj = settings as unknown as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) {
      obj = obj[part] as Record<string, unknown>;
    }
    obj[parts[parts.length - 1]!] = parsed;
    await saveSettings(settings);
    if (json) {
      console.log(JSON.stringify({ key, value: jsonValue(parsed), path: settingsPath() }));
    } else {
      console.log(`✓ ${key} = ${formatSettingValue(parsed)}`);
    }
    process.exit(ExitCode.SUCCESS);
  });

const resetCommand = new Command("reset")
  .description("Reset one setting to its default, or remove the whole settings file")
  .argument("[key]", "Setting key to reset; omit to remove the settings file")
  .addOption(jsonFlag())
  .action(async (key: string | undefined, _opts: JsonOpts, command: Command) => {
    const json = command.optsWithGlobals().json === true;
    const file = settingsPath();
    if (key === undefined) {
      const existed = existsSync(file);
      await rm(file, { force: true });
      if (json) {
        console.log(JSON.stringify({ removed: existed, path: file }));
      } else {
        console.log(existed ? "✓ settings file removed" : `No settings file at ${file}`);
      }
      process.exit(ExitCode.SUCCESS);
    }
    const def = SETTINGS_KEYS.find(candidate => candidate.key === key);
    if (!def) unknownSetting(key, json);
    const settings = await loadOrFail(json);
    clearSettingKey(settings, key);
    await saveSettings(settings);
    if (json) {
      console.log(JSON.stringify({ key, value: jsonValue(def.default) }));
    } else {
      console.log(`✓ ${key} back to ${formatSettingValue(def.default)}`);
    }
    process.exit(ExitCode.SUCCESS);
  });

export const configCommand = new Command("config")
  .description("Show or change saved settings (the defaults every command starts from)")
  .addOption(jsonFlag(" (for the listing below)"))
  .addHelpText("after", `
Examples:
  $ media-transcriber config                                List every saved setting
  $ media-transcriber config set transcribe.backend transcribe-cpp
  $ media-transcriber config reset transcribe.device        One key back to its default
  $ media-transcriber config reset                          Remove the settings file
`)
  .action(async (_opts: JsonOpts, command: Command) => {
    const json = command.optsWithGlobals().json === true;
    const file = settingsPath();
    const exists = existsSync(file);
    const settings = await loadOrFail(json);
    if (json) {
      console.log(JSON.stringify({ path: file, exists, settings }, null, 2));
      process.exit(ExitCode.SUCCESS);
    }
    console.log(`Settings file: ${file}${exists ? "" : " (not created yet)"}`);
    let group = "";
    for (const def of SETTINGS_KEYS) {
      const prefix = def.key.split(".")[0]!;
      if (prefix !== group) {
        if (group !== "") console.log("");
        group = prefix;
      }
      console.log(`  ${def.key.padEnd(30)}${formatSettingValue(settingsValue(settings, def.key))}`);
    }
    process.exit(ExitCode.SUCCESS);
  });

configCommand.addCommand(pathCommand);
configCommand.addCommand(getCommand);
configCommand.addCommand(setCommand);
configCommand.addCommand(resetCommand);
