import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import pc from "picocolors";
import { ExitCode } from "../types/index.js";
import { ENHANCER_IDS } from "../types/index.js";
import { listBackends, registerBuiltinBackends } from "../backends/registry.js";

/** Environment variable that moves the settings file (tests, portable setups). */
export const SETTINGS_ENV = "MEDIA_TRANSCRIBER_CONFIG";

/** A settings file that cannot be loaded (broken JSON, bad values). */
export class SettingsError extends Error {}

/** Absolute path of the shared settings file (CLI and TUI read the same one). */
export function settingsPath(): string {
  const fromEnv = process.env[SETTINGS_ENV];
  if (fromEnv) return fromEnv;
  switch (process.platform) {
    case "win32":
      return join(process.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"), "media-transcriber", "config.json");
    case "darwin":
      return join(homedir(), "Library", "Application Support", "media-transcriber", "config.json");
    default:
      return join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "media-transcriber", "config.json");
  }
}

const outputFormatSchema = z.enum(["txt", "srt"]);

export const settingsSchema = z.object({
  transcribe: z
    .object({
      backend: z.string().default("whisper-local"),
      model: z.string().default(""),
      language: z.string().default(""),
      style: z.enum(["clean", "verbatim"]).default("clean"),
      formats: z.array(outputFormatSchema).min(1).default(["txt", "srt"]),
      outputDir: z.string().default(""),
      device: z.enum(["auto", "cuda", "cpu"]).default("auto"),
      splitThreshold: z.number().int().positive().optional(),
      enhancer: z.enum(["none", ...ENHANCER_IDS]).default("none"),
      enhanceProfile: z.enum(["asr", "master"]).default("asr"),
    })
    .default({}),
  enhance: z
    .object({
      engine: z.enum(ENHANCER_IDS).default("basic"),
      profile: z.enum(["asr", "master"]).default("master"),
      outputDir: z.string().default(""),
      report: z.boolean().default(false),
    })
    .default({}),
  enhanceOptions: z
    .object({
      declick: z.boolean().default(false),
      humNotch: z.boolean().default(true),
      howlNotch: z.boolean().default(false),
      dfnAtten: z.number().int().min(0).max(40).optional(),
    })
    .default({}),
  tui: z
    .object({
      theme: z.enum(["auto", "dark", "light"]).default("auto"),
      lastFolder: z.string().default(""),
    })
    .default({}),
});

export type Settings = z.infer<typeof settingsSchema>;
export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({});

/** Parse raw file content; throws SettingsError naming the first offending key. */
export function parseSettings(raw: unknown): Settings {
  const result = settingsSchema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const path = issue.path.length > 0 ? issue.path.join(".") : "settings";
    throw new SettingsError(`${path}: ${issue.message}`);
  }
  return result.data;
}

/** Read the settings file. A missing file yields the defaults; a broken one throws SettingsError. */
export async function loadSettings(file: string = settingsPath()): Promise<Settings> {
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ...DEFAULT_SETTINGS };
    throw new SettingsError("not valid JSON");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SettingsError("not valid JSON");
  }
  return parseSettings(raw);
}

/** Write the settings atomically (tmp file + rename) so a crash never truncates it. */
export async function saveSettings(settings: Settings, file: string = settingsPath()): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", "utf-8");
  await rename(tmp, file);
}

export function explainSettingsError(error: SettingsError): string {
  return `Settings file ${settingsPath()} cannot be used: ${error.message}. `
    + `Fix it with 'media-transcriber config set <key> <value>' or start over with 'media-transcriber config reset'.`;
}

/**
 * Load settings for a CLI command. On a broken settings file, print the
 * explanation (JSON envelope in --json mode) and exit with CONFIG_ERROR.
 */
export async function loadSettingsForCli(json: boolean): Promise<Settings> {
  try {
    return await loadSettings();
  } catch (err) {
    if (err instanceof SettingsError) {
      const message = explainSettingsError(err);
      if (json) {
        console.log(JSON.stringify({ error: "config_error", message }));
      } else {
        console.error(pc.red(message));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }
    throw err;
  }
}

/**
 * Resolve one option: the explicit CLI flag wins, then the saved setting,
 * then the built-in fallback.
 */
export function effective<T>(
  command: { getOptionValueSource(key: string): string | undefined },
  key: string,
  flagValue: T,
  saved: T | undefined,
  fallback: T,
): T {
  if (command.getOptionValueSource(key) === "cli") return flagValue;
  if (saved !== undefined) return saved;
  return fallback;
}

export interface SettingsKeyDef {
  key: string;
  parse(value: string): unknown;
  default: unknown;
}

function parseBoolean(key: string): (value: string) => boolean {
  return (value) => {
    const v = value.trim().toLowerCase();
    if (["true", "1", "on", "yes"].includes(v)) return true;
    if (["false", "0", "off", "no"].includes(v)) return false;
    throw new Error(`${key} must be true or false (also accepted: 1, 0, on, off, yes, no)`);
  };
}

function parseEnum(key: string, values: readonly string[]): (value: string) => string {
  return (value) => {
    const v = value.trim().toLowerCase();
    if (values.includes(v)) return v;
    throw new Error(`Unknown value '${value}' for ${key}. Use: ${values.join(" | ")}`);
  };
}

function parseBackend(value: string): string {
  registerBuiltinBackends();
  const v = value.trim().toLowerCase();
  const available = listBackends();
  if (!available.includes(v)) {
    throw new Error(`Unknown backend '${value}'. Available: ${available.join(", ")}`);
  }
  return v;
}

function parseLanguage(value: string): string {
  const v = value.trim().toLowerCase();
  if (v === "") return "";
  if (!/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(v)) {
    throw new Error("transcribe.language must be empty or a language code like 'en' or 'pt-br'");
  }
  return v;
}

function parseFormats(value: string): string[] {
  const parts = value.split(",").map(p => p.trim().toLowerCase()).filter(p => p !== "");
  if (parts.length === 0) {
    throw new Error("transcribe.formats must be a comma-separated list of txt and srt");
  }
  const unknown = parts.filter(p => p !== "txt" && p !== "srt");
  if (unknown.length > 0) {
    throw new Error(`Unknown value '${unknown[0]}' for transcribe.formats. Use: txt | srt`);
  }
  // Canonical order: txt before srt, limited to the ones given.
  const ordered: string[] = [];
  for (const f of ["txt", "srt"] as const) {
    if (parts.includes(f)) ordered.push(f);
  }
  return ordered;
}

function parseInt0to40(value: string): number {
  const v = value.trim();
  const n = Number(v);
  if (!/^-?\d+$/.test(v) || Number.isNaN(n) || n < 0 || n > 40) {
    throw new Error("enhanceOptions.dfnAtten must be a whole number from 0 to 40");
  }
  return n;
}

function parsePositiveInt(value: string): number {
  const v = value.trim();
  const n = Number(v);
  if (!/^\d+$/.test(v) || Number.isNaN(n) || n <= 0) {
    throw new Error("transcribe.splitThreshold must be a positive whole number of seconds");
  }
  return n;
}

function parseTrimmed(value: string): string {
  return value.trim();
}

/** Every settable key with its parser and built-in default (drives `config set/get/reset`). */
export const SETTINGS_KEYS: readonly SettingsKeyDef[] = [
  { key: "transcribe.backend", parse: parseBackend, default: DEFAULT_SETTINGS.transcribe.backend },
  { key: "transcribe.model", parse: parseTrimmed, default: DEFAULT_SETTINGS.transcribe.model },
  { key: "transcribe.language", parse: parseLanguage, default: DEFAULT_SETTINGS.transcribe.language },
  { key: "transcribe.style", parse: parseEnum("transcribe.style", ["clean", "verbatim"]), default: DEFAULT_SETTINGS.transcribe.style },
  { key: "transcribe.formats", parse: parseFormats, default: DEFAULT_SETTINGS.transcribe.formats },
  { key: "transcribe.outputDir", parse: parseTrimmed, default: DEFAULT_SETTINGS.transcribe.outputDir },
  { key: "transcribe.device", parse: parseEnum("transcribe.device", ["auto", "cuda", "cpu"]), default: DEFAULT_SETTINGS.transcribe.device },
  { key: "transcribe.splitThreshold", parse: parsePositiveInt, default: DEFAULT_SETTINGS.transcribe.splitThreshold },
  { key: "transcribe.enhancer", parse: parseEnum("transcribe.enhancer", ["none", ...ENHANCER_IDS]), default: DEFAULT_SETTINGS.transcribe.enhancer },
  { key: "transcribe.enhanceProfile", parse: parseEnum("transcribe.enhanceProfile", ["asr", "master"]), default: DEFAULT_SETTINGS.transcribe.enhanceProfile },
  { key: "enhance.engine", parse: parseEnum("enhance.engine", ENHANCER_IDS), default: DEFAULT_SETTINGS.enhance.engine },
  { key: "enhance.profile", parse: parseEnum("enhance.profile", ["asr", "master"]), default: DEFAULT_SETTINGS.enhance.profile },
  { key: "enhance.outputDir", parse: parseTrimmed, default: DEFAULT_SETTINGS.enhance.outputDir },
  { key: "enhance.report", parse: parseBoolean("enhance.report"), default: DEFAULT_SETTINGS.enhance.report },
  { key: "enhanceOptions.declick", parse: parseBoolean("enhanceOptions.declick"), default: DEFAULT_SETTINGS.enhanceOptions.declick },
  { key: "enhanceOptions.humNotch", parse: parseBoolean("enhanceOptions.humNotch"), default: DEFAULT_SETTINGS.enhanceOptions.humNotch },
  { key: "enhanceOptions.howlNotch", parse: parseBoolean("enhanceOptions.howlNotch"), default: DEFAULT_SETTINGS.enhanceOptions.howlNotch },
  { key: "enhanceOptions.dfnAtten", parse: parseInt0to40, default: DEFAULT_SETTINGS.enhanceOptions.dfnAtten },
  { key: "tui.theme", parse: parseEnum("tui.theme", ["auto", "dark", "light"]), default: DEFAULT_SETTINGS.tui.theme },
  { key: "tui.lastFolder", parse: parseTrimmed, default: DEFAULT_SETTINGS.tui.lastFolder },
];

/** Read a dotted key path off a Settings object. */
export function settingsValue(settings: Settings, key: string): unknown {
  let current: unknown = settings;
  for (const part of key.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Human-readable form used by `config` and `config get`. */
export function formatSettingValue(value: unknown): string {
  if (value === undefined) return "(engine default)";
  if (typeof value === "string" && value === "") return "(unset)";
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

/** Remove a dotted key from settings (used by `config reset <key>`). */
export function clearSettingKey(settings: Settings, key: string): void {
  const parts = key.split(".");
  const parent = parts.slice(0, -1).reduce<Record<string, unknown> | undefined>((obj, part) => {
    if (obj === null || typeof obj !== "object") return undefined;
    return obj[part] as Record<string, unknown> | undefined;
  }, settings as unknown as Record<string, unknown>);
  const leaf = parts[parts.length - 1]!;
  if (parent !== null && typeof parent === "object") delete parent[leaf];
}
