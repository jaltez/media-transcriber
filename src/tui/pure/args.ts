import { basename } from "node:path";
import { BACKEND_IDS, type BackendId, type ProgressEvent } from "../../types/index.js";
import type { Settings } from "../../config/settings.js";
import { formatBytes } from "./queue.js";
/**
 * Bridge between the TUI and the CLI: build the argv for a child
 * `media-transcriber` process and parse its NDJSON progress stream. The TUI
 * always runs the real CLI (single code path, identical behavior).
 */

export type Device = "auto" | "cuda" | "cpu";
export type DfnAtten = "off" | "6" | "12" | "20";

/** Enhancement tuning shared by both commands (--dfn-atten needs deepfilternet). */
export interface EnhanceTuning {
  declick: boolean;
  humNotch: boolean;
  howlNotch: boolean;
  /** DeepFilterNet attenuation limit in dB; "off" leaves the engine default. */
  dfnAtten: DfnAtten;
}

/** Flags mirroring the CLI defaults: no `--no-hum-notch` until the user opts out. */
export const DEFAULT_ENHANCE_TUNING: EnhanceTuning = {
  declick: false,
  humNotch: true,
  howlNotch: false,
  dfnAtten: "off",
};

function tuningArgs(tuning: EnhanceTuning, enhancer: string): string[] {
  const args: string[] = [];
  if (tuning.declick) args.push("--declick");
  if (!tuning.humNotch) args.push("--no-hum-notch");
  if (tuning.howlNotch) args.push("--howl-notch");
  if (tuning.dfnAtten !== "off" && enhancer === "deepfilternet") {
    args.push("--dfn-atten", tuning.dfnAtten);
  }
  return args;
}

export interface TranscribeForm extends EnhanceTuning {
  backend: string;
  model: string;
  /** Cohere Transcribe output style; the CLI default is clean */
  style: "clean" | "verbatim";
  preset: string;
  formats: string;
  outputDir: string;
  device: Device;
  enhancer: "none" | "basic" | "deepfilternet" | "unise";
  enhanceProfile: "asr" | "master";
  allowUpload: boolean;
  /** ISO language hint (transcribe.cpp); empty lets the model detect it */
  language: string;
}

export interface EnhanceForm extends EnhanceTuning {
  enhancer: "basic" | "deepfilternet" | "unise";
  profile: "asr" | "master";
  outputDir: string;
  allowUpload: boolean;
  report: boolean;
}

/** The saved defaults become the run forms; upload consent stays per run. */
export function transcribeFormFromSettings(settings: Settings): TranscribeForm {
  return {
    declick: settings.enhanceOptions.declick,
    humNotch: settings.enhanceOptions.humNotch,
    howlNotch: settings.enhanceOptions.howlNotch,
    dfnAtten: String(settings.enhanceOptions.dfnAtten ?? "off") as DfnAtten,
    backend: settings.transcribe.backend,
    model: settings.transcribe.model,
    style: settings.transcribe.style,
    preset: "",
    formats: settings.transcribe.formats.join(","),
    outputDir: settings.transcribe.outputDir,
    device: settings.transcribe.device,
    enhancer: settings.transcribe.enhancer,
    enhanceProfile: settings.transcribe.enhanceProfile,
    allowUpload: false,
    language: settings.transcribe.language,
  };
}

export function enhanceFormFromSettings(settings: Settings): EnhanceForm {
  return {
    declick: settings.enhanceOptions.declick,
    humNotch: settings.enhanceOptions.humNotch,
    howlNotch: settings.enhanceOptions.howlNotch,
    dfnAtten: String(settings.enhanceOptions.dfnAtten ?? "off") as DfnAtten,
    enhancer: settings.enhance.engine,
    profile: settings.enhance.profile,
    outputDir: settings.enhance.outputDir,
    allowUpload: false,
    report: settings.enhance.report,
  };
}

/** Write the run forms back into a draft Settings object; everything else kept. */
export function settingsFromForms(
  settings: Settings,
  transcribe: TranscribeForm,
  enhance: EnhanceForm,
  source?: "transcribe" | "enhance",
): Settings {
  const formats = transcribe.formats
    .split(",")
    .map(part => part.trim())
    .filter((part): part is "txt" | "srt" => part === "txt" || part === "srt");
  const rawEnhancer = transcribe.enhancer as string;
  const transcribeEnhancer = (rawEnhancer === "off" ? "none" : rawEnhancer) as TranscribeForm["enhancer"];

  const baseOpts = settings.enhanceOptions;
  const baseDfn = String(baseOpts.dfnAtten ?? "off") as DfnAtten;
  let declick: boolean;
  let humNotch: boolean;
  let howlNotch: boolean;
  let dfnAtten: DfnAtten;
  if (source === "enhance") {
    declick = enhance.declick;
    humNotch = enhance.humNotch;
    howlNotch = enhance.howlNotch;
    dfnAtten = enhance.dfnAtten;
  } else if (source === "transcribe") {
    declick = transcribe.declick;
    humNotch = transcribe.humNotch;
    howlNotch = transcribe.howlNotch;
    dfnAtten = transcribe.dfnAtten;
  } else {
    declick = enhance.declick !== baseOpts.declick && transcribe.declick === baseOpts.declick
      ? enhance.declick
      : transcribe.declick;
    humNotch = enhance.humNotch !== baseOpts.humNotch && transcribe.humNotch === baseOpts.humNotch
      ? enhance.humNotch
      : transcribe.humNotch;
    howlNotch = enhance.howlNotch !== baseOpts.howlNotch && transcribe.howlNotch === baseOpts.howlNotch
      ? enhance.howlNotch
      : transcribe.howlNotch;
    dfnAtten = transcribe.dfnAtten !== baseDfn && enhance.dfnAtten === baseDfn
      ? transcribe.dfnAtten
      : enhance.dfnAtten;
  }

  const validBackend: BackendId = (BACKEND_IDS as readonly string[]).includes(transcribe.backend)
    ? (transcribe.backend as BackendId)
    : settings.transcribe.backend;

  return {
    ...settings,
    transcribe: {
      ...settings.transcribe,
      backend: validBackend,
      model: transcribe.model,
      language: transcribe.language,
      style: transcribe.style,
      formats: formats.length > 0 ? formats : settings.transcribe.formats,
      outputDir: transcribe.outputDir,
      device: transcribe.device,
      enhancer: transcribeEnhancer,
      enhanceProfile: transcribe.enhanceProfile,
    },
    enhance: {
      ...settings.enhance,
      engine: enhance.enhancer,
      profile: enhance.profile,
      outputDir: enhance.outputDir,
      report: enhance.report,
    },
    enhanceOptions: {
      ...settings.enhanceOptions,
      declick,
      humNotch,
      howlNotch,
      dfnAtten: dfnAtten === "off" ? undefined : Number(dfnAtten),
    },
  };
}

export function buildTranscribeArgs(form: TranscribeForm, inputFile: string): string[] {
  const args = ["transcribe", inputFile, "--json"];
  if (form.backend) args.push("-b", form.backend);
  if (form.model.trim()) args.push("-m", form.model.trim());
  if (form.style !== "clean") args.push("--style", form.style);
  if (form.preset) args.push("--preset", form.preset);
  if (form.formats.trim()) args.push("-f", form.formats.trim());
  if (form.outputDir.trim()) args.push(form.outputDir.trim());
  if (form.device !== "auto") args.push("-d", form.device);
  if (form.enhancer !== "none") args.push("--enhance", form.enhancer);
  if (form.enhancer !== "none" && form.enhanceProfile !== "asr") {
    args.push("--enhance-profile", form.enhanceProfile);
  }
  if (form.enhancer !== "none") args.push(...tuningArgs(form, form.enhancer));
  if (form.language.trim()) args.push("--language", form.language.trim());
  if (form.allowUpload) args.push("--allow-upload");
  return args;
}

export function buildEnhanceArgs(form: EnhanceForm, inputFile: string): string[] {
  const args = ["enhance", inputFile, "--json"];
  args.push("--enhancer", form.enhancer);
  args.push("--enhance-profile", form.profile);
  if (form.report) args.push("--report");
  if (form.allowUpload) args.push("--allow-upload");
  args.push(...tuningArgs(form, form.enhancer));
  if (form.outputDir.trim()) args.push(form.outputDir.trim());
  return args;
}

export function buildDoctorArgs(opts: { noCache?: boolean; noRemote?: boolean } = {}): string[] {
  const args = ["doctor", "--all", "--json"];
  if (opts.noRemote !== false) args.push("--no-remote");
  if (opts.noCache) args.push("--no-cache");
  return args;
}

const PROGRESS_EVENTS: Record<string, true> = {
  batch_start: true,
  file_start: true,
  step_start: true,
  step_progress: true,
  model_progress: true,
  step_complete: true,
  file_complete: true,
  batch_complete: true,
};

/**
 * Parse one NDJSON line from the child's stderr. Returns the typed
 * ProgressEvent, or null for blank/foreign lines (final result JSON arrives
 * on stdout and is parsed separately).
 */
export function parseProgressLine(line: string): ProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed["event"] !== "string" || !PROGRESS_EVENTS[parsed["event"]]) return null;
    return parsed as unknown as ProgressEvent;
  } catch {
    return null;
  }
}

/**
 * Extract a true 0..1 completion fraction when known; returns null when an
 * event only reports part numbers (never conflating part 1/1 start with 100%).
 */
export function progressFraction(event: ProgressEvent): number | null {
  if (event.event === "step_progress") {
    if (typeof event.fraction === "number" && Number.isFinite(event.fraction)) {
      return Math.min(1, Math.max(0, event.fraction));
    }
    return null;
  }
  if (event.event === "model_progress") {
    if (typeof event.totalBytes === "number" && event.totalBytes > 0 && Number.isFinite(event.bytes)) {
      return Math.min(1, Math.max(0, event.bytes / event.totalBytes));
    }
    return null;
  }
  return null;
}

function formatModelProgress(event: Extract<ProgressEvent, { event: "model_progress" }>): string {
  const verb = event.action === "copy" ? "Copying" : "Downloading";
  const parts = [`${verb} ${event.model}`];
  if (typeof event.totalBytes === "number" && event.totalBytes > 0) {
    const pct = Math.round(Math.min(1, Math.max(0, event.bytes / event.totalBytes)) * 100);
    const done = event.bytes > 0 ? formatBytes(event.bytes) : "0 B";
    parts.push(`${done} / ${formatBytes(event.totalBytes)} (${pct}%)`);
  } else if (event.bytes > 0) {
    parts.push(formatBytes(event.bytes));
  } else if (event.message) {
    parts.push(event.message);
  }
  return parts.join(" · ");
}

/** Humanize a progress event into one log line for the TUI run view. */
export function describeProgressEvent(event: ProgressEvent): string | null {
  switch (event.event) {
    case "batch_start":
      return `Batch start: ${event.totalFiles} file(s)`;
    case "file_start":
      return `▶ ${shortName(event.file)} (${event.fileNumber}/${event.totalFiles})`;
    case "step_start":
      return `  · ${event.step}${event.message ? ` — ${event.message}` : ""}`;
    case "step_progress":
      return `  · ${event.step}${event.message ? ` — ${event.message}` : ""}`;
    case "model_progress":
      return `  · ${formatModelProgress(event)}`;
    case "step_complete":
      return null;
    case "file_complete":
      return event.success
        ? `✓ ${shortName(event.file)}`
        : `✗ ${shortName(event.file)}: ${event.error ?? "failed"}`;
    case "batch_complete":
      return `Batch complete: ${event.summary.successful}/${event.summary.totalFiles} succeeded`;
    default:
      return null;
  }
}

function shortName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

export const STEP_LABELS: Record<string, string> = {
  convert: "Converting audio",
  check_duration: "Measuring",
  split: "Splitting",
  enhance: "Enhancing",
  transcribe: "Transcribing",
  merge: "Merging parts",
  copy_output: "Writing output",
};

/**
 * One-line status for the workbench while a file is in flight. Step and model
 * transfer events only; transcribe names the file so long models stay identifiable.
 */
export function stepLine(event: ProgressEvent): string | null {
  if (event.event === "model_progress") return formatModelProgress(event);
  if (event.event !== "step_start" && event.event !== "step_progress") return null;
  const label = STEP_LABELS[event.step] ?? event.step;
  const filePart = event.step === "transcribe" && "file" in event ? ` ${basename(event.file)}` : "";
  const message = event.message ? ` · ${event.message}` : "";
  return `${label}${filePart}${message}`;
}

/** A text meter: █ for the filled part, ░ for the rest. */
export function meter(fraction: number, width: number): string {
  const clamped = Math.min(1, Math.max(0, fraction));
  const filled = Math.round(clamped * width);
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

/** mm:ss under an hour, h:mm:ss from then on. */
export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const two = (n: number): string => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${two(mins)}:${two(secs)}` : `${two(mins)}:${two(secs)}`;
}

/** Fit text into width cells, keeping the head; the tail becomes `…`. */
export function truncateEnd(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return text.slice(0, 1);
  return text.slice(0, width - 1) + "…";
}

/** Fit text into width cells, keeping the tail; the head becomes `…`. */
export function truncateStart(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return text.slice(-1);
  return "…" + text.slice(-(width - 1));
}

export interface RunOutcome {
  success: boolean;
  output?: string;
  /** Every result file that exists, txt before srt before enhancement wav. */
  outputs: string[];
  reportPath?: string;
  error?: string;
  /** Non-fatal advisories from the backend (e.g. skipped audio stretches) */
  warnings?: string[];
}

/** Path of the <name>_enhancement.json report written next to an enhanced file. */
export function enhancementReportPath(enhancedFile: string): string {
  const dot = enhancedFile.lastIndexOf(".");
  const base = (dot === -1 ? enhancedFile : enhancedFile.slice(0, dot)).replace(/_enhanced$/, "");
  return `${base}_enhancement.json`;
}

/**
 * Interpret the child CLI's final stdout JSON. Success envelopes carry
 * files[]; config failures (e.g. unise without --allow-upload) are a bare
 * { error, message } envelope instead.
 */
export function parseRunOutcome(stdout: string): RunOutcome {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      error?: string;
      message?: string;
      files?: Array<{
        success: boolean;
        error?: string;
        warnings?: string[];
        output?: { txt?: string | null; srt?: string | null };
        enhancement?: { outputFile?: string };
      }>;
    };
    const file = parsed.files?.[0];
    if (!file) {
      if (typeof parsed.error === "string") {
        return { success: false, outputs: [], error: parsed.message ?? parsed.error };
      }
      return { success: false, outputs: [], error: "no result from child" };
    }
    if (!file.success) return { success: false, outputs: [], error: file.error };
    const enhanced = file.enhancement?.outputFile;
    const outputs = [file.output?.txt, file.output?.srt, enhanced].filter(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
    );
    return {
      success: true,
      output: outputs[0],
      outputs,
      reportPath: enhanced ? enhancementReportPath(enhanced) : undefined,
      ...(file.warnings && file.warnings.length > 0 ? { warnings: file.warnings } : {}),
    };
  } catch {
    return { success: false, outputs: [], error: "unreadable child output" };
  }
}
