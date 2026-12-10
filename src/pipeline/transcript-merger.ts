import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { TranscriptSegment, SrtEntry } from "../types/index.js";

/**
 * Parse SRT timestamp string "HH:MM:SS,mmm" to milliseconds.
 */
export function parseSrtTimestamp(timestamp: string): number {
  const match = timestamp.match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
  if (!match) return 0;

  const [, hours, minutes, seconds, ms] = match;
  return (
    Number.parseInt(hours!, 10) * 3600000 +
    Number.parseInt(minutes!, 10) * 60000 +
    Number.parseInt(seconds!, 10) * 1000 +
    Number.parseInt(ms!, 10)
  );
}

/**
 * Format milliseconds to SRT timestamp "HH:MM:SS,mmm".
 */
export function formatSrtTimestamp(ms: number): string {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const milliseconds = ms % 1000;

  return (
    String(hours).padStart(2, "0") +
    ":" +
    String(minutes).padStart(2, "0") +
    ":" +
    String(seconds).padStart(2, "0") +
    "," +
    String(milliseconds).padStart(3, "0")
  );
}

/** A timestamped transcript segment with second-based times */
export interface TimedTextSegment {
  start: number; // seconds
  end: number; // seconds
  text: string;
}

/**
 * Render timestamped segments (e.g. from a backend that returns structured
 * output) as an SRT document.
 */
export function buildSrtFromSegments(segments: TimedTextSegment[]): string {
  const srtLines: string[] = [];
  for (const [i, segment] of segments.entries()) {
    const startMs = Math.round(segment.start * 1000);
    const endMs = Math.max(Math.round(segment.end * 1000), startMs);
    srtLines.push(String(i + 1));
    srtLines.push(`${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}`);
    srtLines.push(segment.text.trim());
    srtLines.push("");
  }
  return srtLines.join("\n");
}

/**
 * Parse an SRT file into structured entries.
 */
export function parseSrt(content: string): SrtEntry[] {
  const entries: SrtEntry[] = [];
  const lines = content.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!.trim();

    // Look for subtitle index (a number on its own line)
    if (/^\d+$/.test(line)) {
      const index = Number.parseInt(line, 10);
      i++;

      // Next line should be timestamp
      if (i >= lines.length) break;
      const timestampLine = lines[i]!.trim();
      const tsMatch = timestampLine.match(
        /(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})/,
      );

      if (tsMatch) {
        const startTime = parseSrtTimestamp(tsMatch[1]!);
        const endTime = parseSrtTimestamp(tsMatch[2]!);
        i++;

        // Collect text lines until blank line or end
        const textLines: string[] = [];
        while (i < lines.length && lines[i]!.trim() !== "") {
          textLines.push(lines[i]!.trim());
          i++;
        }

        entries.push({
          index,
          startTime,
          endTime,
          text: textLines.join("\n"),
        });
      } else {
        i++;
      }
    } else {
      i++;
    }
  }

  return entries;
}

/** One transcript part and where it starts in the original recording */
export type TranscriptPart = TranscriptSegment & { offsetSeconds: number };

/**
 * Merge multiple transcript parts into single txt and srt files.
 * Re-numbers subtitles sequentially and shifts each part by its start in the
 * original recording.
 * Port of lib/transcript_merger.py merge_transcripts()
 */
export async function mergeTranscripts(
  parts: TranscriptPart[],
  outputTxt: string | null,
  outputSrt: string | null,
): Promise<void> {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);

  // Merge TXT files
  if (outputTxt) {
    const txtParts: string[] = [];
    for (const part of sorted) {
      if (part.txtFile && existsSync(part.txtFile)) {
        const content = await readFile(part.txtFile, "utf-8");
        txtParts.push(content);
      }
    }

    await mkdir(dirname(outputTxt), { recursive: true });
    await writeFile(outputTxt, txtParts.join("\n"), "utf-8");
  }

  // Merge SRT files: every part's cues move to where the part sits in the
  // recording, whatever the part's own last cue says about it.
  const allEntries: SrtEntry[] = [];

  for (const [index, part] of sorted.entries()) {
    if (!part.srtFile || !existsSync(part.srtFile)) continue;

    const content = await readFile(part.srtFile, "utf-8");
    const offsetMs = Math.round(part.offsetSeconds * 1000);
    // The next part's audio, and its cues, start where this one ends.
    const partEndMs = sorted[index + 1]
      ? Math.round(sorted[index + 1]!.offsetSeconds * 1000)
      : Number.POSITIVE_INFINITY;

    for (const entry of parseSrt(content)) {
      const startTime = entry.startTime + offsetMs;
      // A cue that starts after its part ended describes audio the part does not hold.
      if (startTime > partEndMs) continue;
      allEntries.push({
        index: allEntries.length + 1,
        startTime,
        endTime: Math.max(startTime, Math.min(entry.endTime + offsetMs, partEndMs)),
        text: entry.text,
      });
    }
  }

  // Write merged SRT
  if (outputSrt) {
    const srtLines: string[] = [];
    for (const entry of allEntries) {
      srtLines.push(String(entry.index));
      srtLines.push(
        `${formatSrtTimestamp(entry.startTime)} --> ${formatSrtTimestamp(entry.endTime)}`,
      );
      srtLines.push(entry.text);
      srtLines.push("");
    }

    await mkdir(dirname(outputSrt), { recursive: true });
    await writeFile(outputSrt, srtLines.join("\n"), "utf-8");
  }
}
