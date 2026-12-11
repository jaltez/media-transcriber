import ora, { type Ora } from "ora";
import pc from "picocolors";
import type { ProgressEvent, PipelineStep } from "../types/index.js";
import { formatModelProgress, formatProgressJson, formatStepProgress } from "./formatter.js";

const stepLabels: Record<PipelineStep, string> = {
  convert: "Converting to MP3",
  check_duration: "Checking duration",
  split: "Splitting audio",
  enhance: "Enhancing audio",
  transcribe: "Transcribing",
  merge: "Merging transcripts",
  copy_output: "Copying output",
};

function stepText(step: PipelineStep, message?: string): string {
  const base = stepLabels[step] ?? step;
  return message ? `${base} - ${message}` : base;
}

function createTerminalProgress(mode: "batch" | "single"): (event: ProgressEvent) => void {
  let spinner: Ora | null = null;
  let modelSpinnerActive = false;
  let modelCompletedKey: string | null = null;
  const stopModelSpinner = () => {
    if (!modelSpinnerActive) return;
    spinner?.stop();
    spinner = null;
    modelSpinnerActive = false;
  };

  return (event: ProgressEvent) => {
    switch (event.event) {
      case "model_progress": {
        const text = formatModelProgress(event);
        const isComplete =
          event.totalBytes !== undefined &&
          event.totalBytes > 0 &&
          event.bytes >= event.totalBytes;
        const key = `${event.action}:${event.model}`;

        if (isComplete && modelCompletedKey === key) {
          break;
        }

        if (!spinner || !modelSpinnerActive) {
          spinner?.stop();
          spinner = ora({ text, stream: process.stderr }).start();
          modelSpinnerActive = true;
        } else {
          spinner.text = text;
        }

        if (isComplete) {
          spinner.succeed(text);
          spinner = null;
          modelSpinnerActive = false;
          modelCompletedKey = key;
        } else if (modelCompletedKey === key) {
          modelCompletedKey = null;
        }
        break;
      }

      case "batch_start":
        stopModelSpinner();
        if (mode === "batch") {
          console.error(
            pc.cyan(`\nFound ${event.totalFiles} file(s) to transcribe\n`),
          );
        }
        break;

      case "file_start":
        spinner?.stop();
        spinner = null;
        modelSpinnerActive = false;
        if (mode === "batch") {
          console.error(
            pc.green(
              `[${event.fileNumber}/${event.totalFiles}] ${event.file}`,
            ),
          );
          console.error(pc.gray("─".repeat(70)));
        } else {
          console.error(pc.cyan(`\nTranscribing: ${event.file}\n`));
        }
        break;

      case "step_start":
        stopModelSpinner();
        spinner = ora({
          text: stepText(event.step, event.message),
          stream: process.stderr,
        }).start();
        break;

      case "step_progress": {
        const label = stepLabels[event.step] ?? event.step;
        const text = formatStepProgress(event, label);

        if (spinner && !modelSpinnerActive) {
          spinner.text = text;
        } else {
          console.error(pc.gray(`  ${text}`));
        }
        break;
      }

      case "step_complete":
        if (spinner && !modelSpinnerActive) {
          spinner.succeed(stepText(event.step, event.message));
          spinner = null;
        }
        break;

      case "file_complete":
        spinner?.stop();
        spinner = null;
        modelSpinnerActive = false;
        if (mode === "batch") {
          if (event.success) {
            console.error(pc.green(`  ✓ Complete\n`));
          } else {
            console.error(pc.red(`  ✗ ERROR: ${event.error}\n`));
          }
        }
        break;

      case "batch_complete":
        stopModelSpinner();
        break;
    }
  };
}

/**
 * Creates a progress callback for human-friendly terminal output with spinners.
 */
export function createHumanProgress(): (event: ProgressEvent) => void {
  return createTerminalProgress("batch");
}

/**
 * Creates a progress callback for single-file mode (no batch framing).
 */
export function createSingleFileProgress(): (event: ProgressEvent) => void {
  return createTerminalProgress("single");
}

/**
 * Creates a progress callback that emits NDJSON events to stderr (for AI agents).
 */
export function createJsonProgress(): (event: ProgressEvent) => void {
  return (event: ProgressEvent) => {
    process.stderr.write(formatProgressJson(event) + "\n");
  };
}
