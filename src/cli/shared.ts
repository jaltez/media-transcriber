import { InvalidArgumentError } from "commander";
import pc from "picocolors";
import { existsSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { ModelTransferProgress } from "../models/resolve.js";
import { formatBytes } from "../tui/pure/queue.js";
import {
  ExitCode,
  SUPPORTED_EXTENSIONS,
  type DependencyStatus,
} from "../types/index.js";

export const SUPPORTED_FORMATS_DISPLAY = SUPPORTED_EXTENSIONS.map((e) => e.slice(1)).join(", ");

export function isSupportedMediaFile(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(ext);
}

export function parseEnhanceProfile(value: string): "asr" | "master" {
  const profile = value.trim().toLowerCase();
  if (profile !== "asr" && profile !== "master") {
    throw new InvalidArgumentError("Unknown enhancement profile. Valid profiles: asr, master");
  }
  return profile;
}

export function parseAttenDb(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 40) {
    throw new InvalidArgumentError("Must be an integer between 0 and 40 (dB).");
  }
  return parsed;
}

/**
 * Write JSON to stdout and wait for the underlying stream flush before returning,
 * so piped large JSON payloads are never truncated by a subsequent process.exit().
 */
export function writeJson(payload: unknown, pretty = false): Promise<void> {
  const text = `${pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload)}\n`;
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

export async function exitWithJson(
  payload: unknown,
  exitCode: number,
  pretty = false,
): Promise<never> {
  await writeJson(payload, pretty);
  process.exit(exitCode);
}

export async function failCli(
  jsonMode: boolean,
  error: string,
  message: string,
  exitCode: number,
  extra?: Record<string, unknown>,
  humanLines?: string[],
): Promise<never> {
  if (jsonMode) {
    await exitWithJson({ error, message, ...extra }, exitCode);
  }
  console.error(pc.red(message));
  for (const line of humanLines ?? []) {
    console.error(line);
  }
  process.exit(exitCode);
}

export async function reportMissingFfmpeg(
  jsonMode: boolean,
  ffmpegStatus: { ffmpeg: DependencyStatus; ffprobe: DependencyStatus },
  setupHintTarget?: string,
  extra?: Record<string, unknown>,
): Promise<never> {
  if (jsonMode) {
    await exitWithJson(
      {
        error: "missing_dependency",
        message: "FFmpeg and ffprobe are required.",
        dependencies: ffmpegStatus,
        ...extra,
      },
      ExitCode.MISSING_DEPENDENCY,
    );
  }
  console.error(
    pc.red(
      ffmpegStatus.ffmpeg.available
        ? "\nffprobe is required but not installed."
        : "\nFFmpeg is required but not installed.",
    ),
  );
  if (!ffmpegStatus.ffmpeg.available && ffmpegStatus.ffmpeg.installHint) {
    console.error(pc.yellow(`  ${ffmpegStatus.ffmpeg.installHint}`));
  } else if (ffmpegStatus.ffmpeg.available && !ffmpegStatus.ffprobe.available && ffmpegStatus.ffprobe.installHint) {
    console.error(pc.yellow(`  ${ffmpegStatus.ffprobe.installHint}`));
  }
  const setupCmd = setupHintTarget && setupHintTarget !== "ffmpeg"
    ? `'media-transcriber setup ffmpeg' (or 'media-transcriber setup ${setupHintTarget}')`
    : "'media-transcriber setup ffmpeg'";
  console.error(
    pc.gray(`\nRun ${setupCmd} for guided setup, or 'media-transcriber doctor' for detailed diagnostics.\n`),
  );
  process.exit(ExitCode.MISSING_DEPENDENCY);
}

/**
 * Guard against passing a second input file as the `[output]` positional
 * (e.g. `media-transcriber a.mp4 b.mp4` or `media-transcriber enhance a.wav b.wav`).
 */
export function guardOutputNotMediaFile(
  inputPath: string,
  outputPath: string,
  isSingleFile: boolean,
  commandName: "transcribe" | "enhance",
): string | null {
  if (existsSync(outputPath)) {
    const st = statSync(outputPath);
    if (st.isDirectory()) return null;
    if (st.isFile()) {
      return isSingleFile
        ? `The second argument '${outputPath}' is an existing file, not an output folder. `
          + `Pass a folder for output (e.g. 'media-transcriber ${commandName} ${inputPath} ./out'), `
          + `put multiple files in a folder to batch process, or run 'media-transcriber tui'.`
        : `Output path '${outputPath}' already exists and is a file, not a folder.`;
    }
  }
  if (isSingleFile && isSupportedMediaFile(outputPath)) {
    return `The second argument '${outputPath}' looks like a media file, not an output folder. `
      + `'${commandName}' takes <input> [output-folder] — pass a folder for batch processing, or run 'media-transcriber tui'.`;
  }
  return null;
}

export function formatModelTransferLine(progress: ModelTransferProgress): string {
  const verb = progress.action === "copy" ? "Copying" : "Downloading";
  const pct = progress.totalBytes && progress.totalBytes > 0
    ? ` (${Math.min(100, Math.round((progress.bytes / progress.totalBytes) * 100))}%)`
    : "";
  const size = progress.totalBytes && progress.totalBytes > 0
    ? `${formatBytes(progress.bytes)} / ${formatBytes(progress.totalBytes)}`
    : formatBytes(progress.bytes);
  const detail = progress.message ? ` — ${progress.message}` : "";
  return `${verb} ${progress.model}: ${size}${pct}${detail}`;
}

export function createModelTransferProgressHandler(jsonMode: boolean): {
  onProgress: (progress: ModelTransferProgress) => void;
  finish: () => void;
} {
  let wroteTtyLine = false;
  let lastNonTtyPct = -10;
  let lastNonTtyTime = 0;

  return {
    onProgress(progress: ModelTransferProgress) {
      if (jsonMode) {
        process.stderr.write(`${JSON.stringify({ event: "model_progress", ...progress })}\n`);
        return;
      }
      const line = formatModelTransferLine(progress);
      if (process.stderr.isTTY) {
        process.stderr.write(`\r\x1b[K${pc.gray(line)}`);
        wroteTtyLine = true;
        return;
      }
      const now = Date.now();
      const pct = progress.totalBytes && progress.totalBytes > 0
        ? Math.min(100, Math.round((progress.bytes / progress.totalBytes) * 100))
        : -1;
      const done = progress.totalBytes !== undefined && progress.bytes >= progress.totalBytes;
      if (done || pct - lastNonTtyPct >= 10 || now - lastNonTtyTime >= 2000 || progress.message) {
        lastNonTtyPct = pct >= 0 ? pct : lastNonTtyPct;
        lastNonTtyTime = now;
        console.error(pc.gray(line));
      }
    },
    finish() {
      if (wroteTtyLine) {
        process.stderr.write("\r\x1b[K");
        wroteTtyLine = false;
      }
    },
  };
}
