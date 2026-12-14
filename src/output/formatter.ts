import pc from "picocolors";
import { basename, dirname } from "node:path";
import type { BatchResult, ProgressEvent } from "../types/index.js";

/**
 * Format batch results as structured JSON for agent consumption.
 */
export function formatJson(result: BatchResult & { backend?: string }): string {
  return JSON.stringify(result, null, 2);
}

/**
 * Format batch results as human-readable text.
 */
export function formatHuman(result: BatchResult): string {
  const lines: string[] = [];

  lines.push("");
  lines.push("=".repeat(70));
  lines.push(pc.green(pc.bold("=== Processing Complete ===")));
  lines.push("=".repeat(70));
  lines.push(`${pc.cyan("Total files:")}  ${result.summary.totalFiles}`);
  lines.push(`${pc.green("Successful:")}   ${result.summary.successful}`);

  if (result.summary.failed > 0) {
    lines.push(`${pc.red("Failed:")}       ${result.summary.failed}`);
    lines.push("");
    lines.push(pc.red("Failed files:"));
    for (const file of result.files.filter((f) => !f.success)) {
      lines.push(pc.red(`  - ${file.input}: ${file.error ?? "unknown error"}`));
    }
  } else {
    lines.push(`${pc.gray("Failed:")}       0`);
  }

  const warned = result.files.filter((f) => f.success && (f.warnings?.length ?? 0) > 0);
  if (warned.length > 0) {
    lines.push("");
    lines.push(pc.yellow("Warnings:"));
    for (const file of warned) {
      for (const warning of file.warnings ?? []) {
        lines.push(pc.yellow(`  - ${basename(file.input)}: ${warning}`));
      }
    }
  }

  const elapsed = (result.summary.elapsed / 1000).toFixed(1);
  lines.push(`\n${pc.cyan("Elapsed:")}      ${elapsed}s`);

  const firstOutputPath =
    result.files.find((f) => f.output.txt)?.output.txt ??
    result.files.find((f) => f.output.srt)?.output.srt;
  if (firstOutputPath) {
    lines.push(`${pc.cyan("Output:")}       ${dirname(firstOutputPath)}`);
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Format a progress event as an NDJSON line for stderr (agent mode).
 */
export function formatProgressJson(event: ProgressEvent): string {
  return JSON.stringify(event);
}

/**
 * Format a byte count for live transfer progress (e.g. "412 MB", "2.2 GB").
 */
export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  const decimals = exp === 0 ? 0 : exp === 2 && value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[exp]!}`;
}

/**
 * Format a `model_progress` event as a concise status line for terminal spinners.
 */
export function formatModelProgress(
  event: Extract<ProgressEvent, { event: "model_progress" }>,
): string {
  const verb = event.action === "copy" ? "Copying" : "Downloading";
  if (event.totalBytes !== undefined && event.totalBytes > 0) {
    const pct = Math.min(100, Math.max(0, Math.round((event.bytes / event.totalBytes) * 100)));
    return `${verb} ${event.model} — ${formatByteCount(event.bytes)} / ${formatByteCount(event.totalBytes)} (${pct}%)`;
  }
  if (event.bytes > 0) {
    return `${verb} ${event.model} — ${formatByteCount(event.bytes)}`;
  }
  if (event.message) {
    return `${verb} ${event.model} — ${event.message}`;
  }
  return `${verb} ${event.model}`;
}

/**
 * Format a `step_progress` event with part counts and overall completion percentage.
 */
export function formatStepProgress(
  event: Extract<ProgressEvent, { event: "step_progress" }>,
  stepLabel: string,
): string {
  const parts: string[] = [stepLabel];
  if (event.total > 1) {
    parts.push(`[${event.current}/${event.total}]`);
  }

  let pct: number | null = null;
  if (event.fraction !== undefined && Number.isFinite(event.fraction)) {
    pct = Math.min(100, Math.max(0, Math.round(event.fraction * 100)));
    parts.push(`${pct}%`);
  } else if (event.total <= 1) {
    parts.push(`[${event.current}/${event.total}]`);
  }

  let detail = event.message?.trim();
  if (detail && pct !== null) {
    if (/^\d+%$/.test(detail)) {
      detail = "";
    } else if (event.total <= 1) {
      detail = detail.replace(new RegExp(`\\s*·\\s*${pct}%$`), "").trim();
    }
  }

  return detail ? `${parts.join(" ")} - ${detail}` : parts.join(" ");
}
