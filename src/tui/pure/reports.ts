import type { ModelResolution } from "../../models/resolve.js";
import type { ProgressEvent } from "../../types/index.js";
import { parseProgressLine } from "./args.js";
/**
 * Parsers and argv builders for everything the TUI drives as a child CLI
 * process in --json mode. Parsers return null for anything that is not the
 * expected JSON shape (never throw); builders always end in `--json`.
 */

export interface DependencyStatusJson {
  available: boolean;
  name: string;
  version?: string;
  error?: string;
  installHint?: string;
  source?: string;
  command?: string;
}

export interface BackendReadiness {
  name: string;
  displayName: string;
  selected: boolean;
  available: boolean;
  version?: string;
  error?: string;
  installHint?: string;
  source?: string;
  command?: string;
  defaultModel: string;
  supportedModels: string[];
  models?: ModelResolution[];
}

export interface EnhancerReadiness {
  name: string;
  displayName: string;
  selected: boolean;
  available: boolean;
  version?: string;
  error?: string;
  installHint?: string;
  source?: string;
  command?: string;
  requiresUpload: boolean;
  experimental: boolean;
}

export interface DoctorReport {
  system: { node: string; platform: string; arch: string };
  selectedBackend: string;
  dependencies: { ffmpeg: DependencyStatusJson; ffprobe: DependencyStatusJson };
  backends: BackendReadiness[];
  enhancers: EnhancerReadiness[];
  ready: boolean;
  errors: string[];
  nextSteps: string[];
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim());
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseDoctorReport(stdout: string): DoctorReport | null {
  const parsed = jsonObject(stdout);
  if (!parsed || !Array.isArray(parsed["backends"])) return null;
  return parsed as unknown as DoctorReport;
}

// --- models scan / use / copy / forget ---------------------------------------

export interface ScannedModel {
  model: string;
  name: string;
  quant: string;
  bytes: number;
  path: string;
  source: string;
  official: boolean;
  verification: "verified" | "mismatch" | "not-checked";
  saved: boolean;
}

export interface OtherModelFile {
  label: string;
  format: string;
  bytes: number;
  complete: boolean;
  location: string;
  path: string;
}

export interface ScanReport {
  models: ScannedModel[];
  others: OtherModelFile[];
  pointers: Record<string, string>;
}

export function parseScanReport(stdout: string): ScanReport | null {
  const parsed = jsonObject(stdout);
  if (!parsed || !Array.isArray(parsed["models"]) || !Array.isArray(parsed["others"])) return null;
  const pointers = parsed["pointers"];
  return {
    ...parsed,
    pointers: pointers !== null && typeof pointers === "object" && !Array.isArray(pointers)
      ? (pointers as Record<string, string>)
      : {},
  } as unknown as ScanReport;
}

/** Result of one `models use|copy|forget --json` call. */
export interface ModelActionReport {
  model: string;
  path?: string;
  quant?: string;
  copied?: boolean;
  from?: string;
  movedPointer?: string;
  forgotten?: boolean;
}

export function parseModelAction(stdout: string): ModelActionReport | null {
  const parsed = jsonObject(stdout);
  if (!parsed || typeof parsed["model"] !== "string") return null;
  return parsed as unknown as ModelActionReport;
}

export interface ModelDownloadReport {
  model: string;
  quant: string;
  path: string;
  bytes: number;
  source: string;
  status: string;
}

export function parseModelDownload(stdout: string): ModelDownloadReport | null {
  const parsed = jsonObject(stdout);
  if (!parsed || typeof parsed["model"] !== "string" || typeof parsed["path"] !== "string") return null;
  return parsed as unknown as ModelDownloadReport;
}

export interface ModelRemoveReport {
  model: string;
  removed: string[];
  bytesFreed: number;
  pointerCleared: boolean;
}

export function parseModelRemove(stdout: string): ModelRemoveReport | null {
  const parsed = jsonObject(stdout);
  if (
    !parsed
    || typeof parsed["model"] !== "string"
    || !Array.isArray(parsed["removed"])
    || typeof parsed["bytesFreed"] !== "number"
    || typeof parsed["pointerCleared"] !== "boolean"
  ) {
    return null;
  }
  return parsed as unknown as ModelRemoveReport;
}

export type ModelProgressEvent = Extract<ProgressEvent, { event: "model_progress" }>;

export function parseModelDownloadProgress(line: string): ModelProgressEvent | null {
  const event = parseProgressLine(line);
  if (!event || event.event !== "model_progress") return null;
  return event;
}
// --- setup plan / install ----------------------------------------------------

export interface InstallChoiceJson {
  id: string;
  group: "ffmpeg" | "tool";
  label: string;
  display: string;
  needsTerminal: boolean;
}

export interface SetupPartJson {
  ready: boolean;
  missing?: string[];
  version?: string;
  command?: string;
  error?: string;
  installHint?: string;
  note?: string;
  info?: string[];
  options: InstallChoiceJson[];
  manualCommands: string[];
}

export interface SetupPlanJson {
  target: { kind: "backend" | "enhancer" | "dependency"; name: string; displayName: string; experimental: boolean };
  ffmpeg: SetupPartJson;
  tool: SetupPartJson;
  models?: ModelResolution[];
  ready: boolean;
}

export function parseSetupPlan(stdout: string): SetupPlanJson | null {
  const parsed = jsonObject(stdout);
  if (!parsed) return null;
  const target = parsed["target"];
  const ffmpeg = parsed["ffmpeg"];
  const tool = parsed["tool"];
  if (
    target === null || typeof target !== "object"
    || ffmpeg === null || typeof ffmpeg !== "object"
    || tool === null || typeof tool !== "object"
  ) {
    return null;
  }
  return parsed as unknown as SetupPlanJson;
}

export type SetupInstallEvent =
  | { event: "install_start"; command: string }
  | { event: "install_output"; line: string }
  | { event: "install_done"; ok: boolean; message?: string };

export function parseSetupInstallEvent(line: string): SetupInstallEvent | null {
  const parsed = jsonObject(line);
  if (!parsed) return null;
  switch (parsed["event"]) {
    case "install_start":
      return typeof parsed["command"] === "string"
        ? { event: "install_start", command: parsed["command"] }
        : null;
    case "install_output":
      return typeof parsed["line"] === "string"
        ? { event: "install_output", line: parsed["line"] }
        : null;
    case "install_done":
      return typeof parsed["ok"] === "boolean"
        ? {
            event: "install_done",
            ok: parsed["ok"],
            ...(typeof parsed["message"] === "string" ? { message: parsed["message"] } : {}),
          }
        : null;
    default:
      return null;
  }
}

// --- update ------------------------------------------------------------------

export interface UpdateReport {
  current: string;
  latest: string;
  status: "up-to-date" | "newer" | "available" | "manual" | "installed" | "error";
  context: string;
  message?: string;
}

export function parseUpdateReport(stdout: string): UpdateReport | null {
  const parsed = jsonObject(stdout);
  if (!parsed || typeof parsed["status"] !== "string") return null;
  return parsed as unknown as UpdateReport;
}

// --- argv builders -----------------------------------------------------------

export function buildModelsScanArgs(options: { deep?: boolean; verify?: boolean; paths?: string[] } = {}): string[] {
  const args = ["models", "scan", "--json"];
  if (options.deep) args.push("--deep");
  if (options.verify) args.push("--verify");
  for (const path of options.paths ?? []) args.push("--path", path);
  return args;
}

export function buildModelsUseArgs(model: string, file: string): string[] {
  return ["models", "use", model, file, "--json"];
}

export function buildModelsCopyArgs(model: string, file?: string): string[] {
  return ["models", "copy", model, ...(file ? [file] : []), "--json"];
}

export function buildModelsForgetArgs(model: string): string[] {
  return ["models", "forget", model, "--json"];
}

export function buildModelsDownloadArgs(model: string, quant?: string): string[] {
  return ["models", "download", model, ...(quant ? ["--quant", quant] : []), "--json"];
}

export function buildModelsRemoveArgs(model: string): string[] {
  return ["models", "remove", model, "--json"];
}
export function buildSetupPlanArgs(target: string): string[] {
  return ["setup", target, "--json"];
}

export function buildSetupInstallArgs(target: string, choiceId: string): string[] {
  return ["setup", target, "--install", choiceId, "--json"];
}

export function buildUpdateCheckArgs(): string[] {
  return ["update", "--check", "--json"];
}

export function buildUpdateInstallArgs(): string[] {
  return ["update", "--json", "-y"];
}
