import { Command, Option } from "commander";
import pc from "picocolors";
import { rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { ExitCode } from "../../types/index.js";
import {
  SETTINGS_KEYS,
  SettingsError,
  customizedSettingKeys,
  explainSettingsError,
  formatSettingValue,
  loadSettings,
  settingsPath,
  settingsValue,
  updateSettingKey,
  type Settings,
} from "../../config/settings.js";
import { getBackend, registerBuiltinBackends } from "../../backends/registry.js";
import { exitWithJson, failCli } from "../shared.js";

/** Load the settings file; a broken file prints the explanation and exits CONFIG_ERROR. */
async function loadOrFail(json: boolean): Promise<Settings> {
  try {
    return await loadSettings();
  } catch (err) {
    if (err instanceof SettingsError) {
      await failCli(json, "config_error", explainSettingsError(err), ExitCode.CONFIG_ERROR);
    }
    throw err;
  }
}

async function unknownSetting(key: string, json: boolean): Promise<never> {
  return await failCli(json, "config_error", `Unknown setting '${key}'. Run 'media-transcriber config' to list them.`, ExitCode.CONFIG_ERROR);
}
function jsonValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

interface JsonOpts { json?: boolean }

const jsonFlag = (extra = "") => new Option("--json", `Machine-readable JSON output${extra}`);

const pathCommand = new Command("path")
  .description("Print the settings file path")
  .addOption(jsonFlag())
  .action(async (_opts: JsonOpts, command: Command) => {
    const file = settingsPath();
    if (command.optsWithGlobals().json === true) {
      await exitWithJson({ path: file }, ExitCode.SUCCESS);
    }
    console.log(file);
    process.exit(ExitCode.SUCCESS);
  });

const getCommand = new Command("get")
  .description("Print one setting's current value")
  .argument("<key>", "Setting key, e.g. transcribe.backend")
  .addOption(jsonFlag())
  .action(async (key: string, _opts: JsonOpts, command: Command) => {
    const json = command.optsWithGlobals().json === true;
    const def = SETTINGS_KEYS.find(candidate => candidate.key === key);
    if (!def) await unknownSetting(key, json);
    const settings = await loadOrFail(json);
    const value = settingsValue(settings, key);
    const isDefault = !customizedSettingKeys(settings).includes(key);
    if (json) {
      await exitWithJson({ key, value: jsonValue(value), isDefault }, ExitCode.SUCCESS);
    }
    console.log(formatSettingValue(value));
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
    if (!def) await unknownSetting(key, json);
    let parsed: unknown;
    try {
      parsed = def!.parse(value);
    } catch (err) {
      await failCli(json, "config_error", (err as Error).message, ExitCode.CONFIG_ERROR);
    }

    let updated: Settings;
    try {
      updated = await updateSettingKey(key, parsed);
    } catch (err) {
      if (err instanceof SettingsError) {
        await failCli(json, "config_error", explainSettingsError(err), ExitCode.CONFIG_ERROR);
      }
      throw err;
    }

    let warning: string | undefined;
    if (key === "transcribe.model" && typeof parsed === "string" && parsed !== "") {
      registerBuiltinBackends();
      const backend = getBackend(updated.transcribe.backend);
      if (backend) {
        const supported = backend.supportedModels();
        if (supported.length > 0 && !supported.includes(parsed)) {
          warning = `Model '${parsed}' is not in ${backend.displayName}'s supported models (${supported.join(", ")}). Switch backend or run 'media-transcriber config reset transcribe.model' if unintentional.`;
        }
      }
    } else if (key === "transcribe.backend" && updated.transcribe.model !== "") {
      registerBuiltinBackends();
      const backend = getBackend(updated.transcribe.backend);
      if (backend) {
        const supported = backend.supportedModels();
        if (supported.length > 0 && !supported.includes(updated.transcribe.model)) {
          warning = `Saved transcribe.model '${updated.transcribe.model}' is not supported by ${backend.displayName}. Run 'media-transcriber config reset transcribe.model' to use its default (${backend.defaultModel}).`;
        }
      }
    }

    if (json) {
      await exitWithJson(
        { key, value: jsonValue(parsed), path: settingsPath(), ...(warning ? { warning } : {}) },
        ExitCode.SUCCESS,
      );
    }
    console.log(`✓ ${key} = ${formatSettingValue(parsed)}`);
    if (warning) {
      console.error(pc.yellow(`Warning: ${warning}`));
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
        await exitWithJson({ removed: existed, path: file }, ExitCode.SUCCESS);
      }
      console.log(existed ? "✓ settings file removed" : `No settings file at ${file}`);
      process.exit(ExitCode.SUCCESS);
    }
    const def = SETTINGS_KEYS.find(candidate => candidate.key === key);
    if (!def) await unknownSetting(key, json);
    try {
      await updateSettingKey(key, def!.default);
    } catch (err) {
      if (err instanceof SettingsError) {
        await failCli(json, "config_error", explainSettingsError(err), ExitCode.CONFIG_ERROR);
      }
      throw err;
    }
    if (json) {
      await exitWithJson({ key, value: jsonValue(def!.default) }, ExitCode.SUCCESS);
    }
    console.log(`✓ ${key} back to ${formatSettingValue(def!.default)}`);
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
    const customized = customizedSettingKeys(settings);
    if (json) {
      await exitWithJson({ path: file, exists, settings, customized }, ExitCode.SUCCESS, true);
    }
    const customizedSet = new Set(customized);
    console.log(`Settings file: ${file}${exists ? "" : " (not created yet)"}`);
    let group = "";
    for (const def of SETTINGS_KEYS) {
      const prefix = def.key.split(".")[0]!;
      if (prefix !== group) {
        if (group !== "") console.log("");
        group = prefix;
      }
      const formatted = formatSettingValue(settingsValue(settings, def.key));
      const isPlaceholder = formatted === "(engine default)" || formatted === "(unset)";
      const display = customizedSet.has(def.key)
        ? `${pc.cyan(pc.bold(formatted))} ${pc.cyan("(custom)")}`
        : isPlaceholder
          ? pc.dim(formatted)
          : `${pc.dim(formatted)} ${pc.dim("(default)")}`;
      console.log(`  ${def.key.padEnd(30)}${display}`);
    }
    process.exit(ExitCode.SUCCESS);
  });

configCommand.addCommand(pathCommand);
configCommand.addCommand(getCommand);
configCommand.addCommand(setCommand);
configCommand.addCommand(resetCommand);
