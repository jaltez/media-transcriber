import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OutputFormat, TranscriptSegment } from "../types/index.js";
import { buildSrtFromSegments, type TimedTextSegment } from "../pipeline/transcript-merger.js";

/** The JSON payload the Python-scripted backends write for one audio file */
export interface TranscriptPayload {
  text?: string;
  segments?: TimedTextSegment[];
  /** Non-fatal advisories about the audio (e.g. skipped stretches) */
  warnings?: string[];
}

/**
 * Write the requested txt and srt outputs for one transcription payload and
 * report where they landed. A requested format is left out when the payload
 * has nothing for it (empty text, no timed segments).
 */
export async function writeTranscriptOutputs(
  payload: TranscriptPayload,
  output: { outputDir: string; stem: string; outputFormats: OutputFormat[] },
): Promise<TranscriptSegment> {
  const { outputDir, stem, outputFormats } = output;
  const text = (payload.text ?? "").trim();
  const segments = payload.segments ?? [];

  const txtFile = outputFormats.includes("txt") && text ? join(outputDir, `${stem}.txt`) : null;
  if (txtFile) {
    await writeFile(txtFile, text + "\n", "utf-8");
  }

  const srtFile = outputFormats.includes("srt") && segments.length > 0 ? join(outputDir, `${stem}.srt`) : null;
  if (srtFile) {
    await writeFile(srtFile, buildSrtFromSegments(segments), "utf-8");
  }

  return {
    txtFile,
    srtFile,
    partNumber: 0,
    ...(payload.warnings && payload.warnings.length > 0 ? { warnings: payload.warnings } : {}),
  };
}
