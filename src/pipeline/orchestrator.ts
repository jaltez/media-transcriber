import { readdir, cp, rm, mkdir } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join, extname, basename } from "node:path";
import { defaultConfig, type Config } from "../config/schema.js";
import type { TranscriptionBackend } from "../backends/types.js";
import type {
  FileResult,
  BatchResult,
  ProgressEvent,
} from "../types/index.js";
import { SUPPORTED_EXTENSIONS } from "../types/index.js";
import { convertToMp3 } from "./audio-converter.js";
import { getAudioDuration, splitAudio } from "./audio-splitter.js";
import { getEnhancer, registerBuiltinEnhancers } from "../enhancers/registry.js";
import { mergeEnhancementReports, runEnhancement } from "../enhancers/chain.js";
import type { EnhancementReport } from "../types/index.js";
import { mergeTranscripts, type TranscriptPart } from "./transcript-merger.js";

export type ProgressCallback = (event: ProgressEvent) => void;

/**
 * Determine how many split parts are needed so each part is <= maxDurationSeconds.
 */
export function calculateSplitParts(
  durationSeconds: number,
  maxDurationSeconds: number,
): number {
  return Math.max(1, Math.ceil(durationSeconds / maxDurationSeconds));
}

/**
 * Determine split count from duration and backend upload-size constraints.
 */
export function calculateSplitPartsForConstraints(
  durationSeconds: number,
  maxDurationSeconds: number,
  fileSizeBytes: number,
  maxInputBytes?: number,
): number {
  const durationParts = calculateSplitParts(durationSeconds, maxDurationSeconds);
  const sizeParts = maxInputBytes && fileSizeBytes > maxInputBytes
    ? Math.ceil(fileSizeBytes / maxInputBytes)
    : 1;

  return Math.max(durationParts, sizeParts);
}

/**
 * The split threshold that applies to a run: an explicit value wins, otherwise
 * the backend's own limit decides, and a backend limit always caps the result.
 */
export function effectiveSplitThreshold(
  requested: number | undefined,
  backendLimit?: number,
): number {
  const wanted = requested ?? backendLimit ?? defaultConfig.maxDurationSeconds;
  return backendLimit === undefined ? wanted : Math.min(wanted, backendLimit);
}

/**
 * Discover supported audio/video files in a directory (recursive).
 */
export async function findInputFiles(inputFolder: string): Promise<string[]> {
  if (!existsSync(inputFolder)) {
    return [];
  }

  const files: string[] = [];

  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else {
        const ext = extname(entry.name).toLowerCase();
        if ((SUPPORTED_EXTENSIONS as readonly string[]).includes(ext)) {
          files.push(fullPath);
        }
      }
    }
  }

  await walk(inputFolder);
  return files.sort();
}

/**
 * Process a single file through the transcription pipeline.
 */
async function processFile(
  filePath: string,
  config: Config,
  backend: TranscriptionBackend,
  fileNum: number,
  totalFiles: number,
  onProgress: ProgressCallback,
): Promise<FileResult> {
  const baseName = basename(filePath, extname(filePath));
  const tempFolder = config.tempFolder;
  const outputFolder = config.outputFolder;

  onProgress({ event: "file_start", file: filePath, fileNumber: fileNum, totalFiles });

  let durationSeconds = 0;
  let enhancementReport: EnhancementReport | undefined;

  try {
    // Step 1: Convert to MP3 if needed
    let mp3File: string;
    const convertedTarget = join(tempFolder, `${baseName}.mp3`);
    if (extname(filePath).toLowerCase() === ".mp3") {
      mp3File = filePath;
    } else {
      onProgress({
        event: "step_start",
        file: filePath,
        step: "convert",
        message: `${filePath} -> ${convertedTarget}`,
      });
      mp3File = await convertToMp3(filePath, tempFolder);
      onProgress({
        event: "step_complete",
        file: filePath,
        step: "convert",
        message: `Created ${mp3File}`,
      });
    }

    // Step 2: Check duration and split if necessary
    onProgress({
      event: "step_start",
      file: filePath,
      step: "check_duration",
      message: `Reading duration from ${mp3File}`,
    });
    durationSeconds = await getAudioDuration(mp3File);
    onProgress({
      event: "step_complete",
      file: filePath,
      step: "check_duration",
      message: `Duration ${Math.round(durationSeconds)}s (split threshold ${config.maxDurationSeconds}s)`,
    });

    const mp3SizeBytes = statSync(mp3File).size;
    const maxInputBytes = backend.capabilities().maxInputBytes;
    const numParts = calculateSplitPartsForConstraints(
      durationSeconds,
      config.maxDurationSeconds,
      mp3SizeBytes,
      maxInputBytes,
    );
    const needsSplit = numParts > 1;
    let audioFiles: string[];

    if (needsSplit) {
      const reasons = [
        durationSeconds > config.maxDurationSeconds
          ? `${Math.round(durationSeconds)}s duration`
          : null,
        maxInputBytes && mp3SizeBytes > maxInputBytes
          ? `${Math.round(mp3SizeBytes / 1024 / 1024)}MB backend limit`
          : null,
      ].filter(Boolean).join(", ");
      onProgress({
        event: "step_start",
        file: filePath,
        step: "split",
        message: `${reasons} -> ${numParts} parts`,
      });
      audioFiles = await splitAudio(mp3File, numParts, tempFolder, baseName);
      onProgress({
        event: "step_complete",
        file: filePath,
        step: "split",
        message: `Created ${audioFiles.length} part(s)`,
      });
    } else {
      audioFiles = [mp3File];
    }

    if (config.enhancer !== "none") {
      registerBuiltinEnhancers();
      const enhancer = getEnhancer(config.enhancer);
      if (!enhancer) {
        throw new Error(`Unknown enhancer '${config.enhancer}'`);
      }
      enhancer.init(config);

      onProgress({
        event: "step_start",
        file: filePath,
        step: "enhance",
        message: `Enhancing ${audioFiles.length} file(s) with ${enhancer.displayName}`,
      });
      const enhanced: string[] = [];
      const reports: EnhancementReport[] = [];
      for (let i = 0; i < audioFiles.length; i++) {
        const partBase = audioFiles.length > 1
          ? `${baseName}_part${String(i + 1).padStart(2, "0")}`
          : `${baseName}`;
        const result = await runEnhancement({
          inputFile: audioFiles[i]!,
          outputFolder: tempFolder,
          baseName: `${partBase}_enh`,
          enhancer,
          options: {
            profile: config.enhanceProfile,
            declick: config.enhanceOptions.declick,
            humNotch: config.enhanceOptions.humNotch,
            howlNotch: config.enhanceOptions.howlNotch,
            loudnessTargetLufs: config.enhanceOptions.loudnessTargetLufs,
            attenLimDb: config.enhanceOptions.dfnAttenLimDb,
            allowUpload: config.allowUpload,
          },
          outputExt: ".mp3",
          onProgress: (percent, message) => {
            onProgress({
              event: "step_progress",
              file: filePath,
              step: "enhance",
              current: i + 1,
              total: audioFiles.length,
              message: message ?? `${percent}%`,
            });
          },
        });
        enhanced.push(result.outputFile);
        reports.push(result.report);
        // Merge incrementally so a failure on a later part still surfaces the
        // reports of the parts that were enhanced.
        enhancementReport = mergeEnhancementReports(reports, result.outputFile);
      }
      audioFiles = enhanced;
      onProgress({
        event: "step_complete",
        file: filePath,
        step: "enhance",
        message: `Enhanced ${audioFiles.length} file(s)`,
      });
    }

    // Step 4: Transcribe
    onProgress({
      event: "step_start",
      file: filePath,
      step: "transcribe",
      message: `${audioFiles.length} part(s), model=${config.whisperModel}, backend=${backend.name}`,
    });
    // Parts are equal slices of the converted audio, so each one's start in
    // the original recording is known exactly; the merge places cues by it.
    const partDuration = durationSeconds / audioFiles.length;
    const transcriptParts: TranscriptPart[] = [];

    for (let i = 0; i < audioFiles.length; i++) {
      const audioFile = audioFiles[i]!;
      const partNum = i + 1;
      const partDir = join(tempFolder, `${baseName}_part${String(partNum).padStart(2, "0")}`);

      onProgress({
        event: "step_progress",
        file: filePath,
        step: "transcribe",
        current: partNum,
        total: audioFiles.length,
        message: basename(audioFile),
      });

      const segment = await backend.transcribe({
        inputFile: audioFile,
        model: config.whisperModel,
        device: config.device,
        outputDir: partDir,
        outputFormats: config.outputFormats,
        onProgress: ({ fraction }) => {
          onProgress({
            event: "step_progress",
            file: filePath,
            step: "transcribe",
            current: partNum,
            total: audioFiles.length,
            message: `${basename(audioFile)} · ${Math.round(fraction * 100)}%`,
          });
        },
      });

      transcriptParts.push({ ...segment, partNumber: partNum, offsetSeconds: (partNum - 1) * partDuration });
    }
    onProgress({
      event: "step_complete",
      file: filePath,
      step: "transcribe",
      message: `Completed ${transcriptParts.length} part(s)`,
    });

    // Step 5: Merge or copy output
    let outputTxt: string | null = null;
    let outputSrt: string | null = null;

    await mkdir(outputFolder, { recursive: true });

    const wantTxt = config.outputFormats.includes("txt");
    const wantSrt = config.outputFormats.includes("srt");

    if (transcriptParts.length > 1) {
      outputTxt = wantTxt ? join(outputFolder, `${baseName}.txt`) : null;
      outputSrt = wantSrt ? join(outputFolder, `${baseName}.srt`) : null;
      const targets = [outputTxt, outputSrt].filter(Boolean).join(", ");
      onProgress({
        event: "step_start",
        file: filePath,
        step: "merge",
        message: `${transcriptParts.length} parts -> ${targets}`,
      });
      await mergeTranscripts(transcriptParts, outputTxt, outputSrt);
      onProgress({
        event: "step_complete",
        file: filePath,
        step: "merge",
        message: `Merged outputs written`,
      });
    } else {
      onProgress({
        event: "step_start",
        file: filePath,
        step: "copy_output",
        message: `Copying transcript files to ${outputFolder}`,
      });
      const part = transcriptParts[0]!;
      if (wantTxt && part.txtFile && existsSync(part.txtFile)) {
        outputTxt = join(outputFolder, `${baseName}.txt`);
        await cp(part.txtFile, outputTxt);
      }
      if (wantSrt && part.srtFile && existsSync(part.srtFile)) {
        outputSrt = join(outputFolder, `${baseName}.srt`);
        await cp(part.srtFile, outputSrt);
      }
      const produced = [outputTxt && "txt", outputSrt && "srt"].filter(Boolean).join(", ");
      onProgress({
        event: "step_complete",
        file: filePath,
        step: "copy_output",
        message: `Copied outputs (${produced})`,
      });
    }

    onProgress({ event: "file_complete", file: filePath, success: true });

    return {
      input: filePath,
      output: { txt: outputTxt, srt: outputSrt },
      durationSeconds,
      backend: backend.name,
      model: config.whisperModel,
      success: true,
      ...(enhancementReport ? { enhancement: enhancementReport } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    onProgress({ event: "file_complete", file: filePath, success: false, error: message });

    return {
      input: filePath,
      output: { txt: null, srt: null },
      durationSeconds,
      backend: backend.name,
      model: config.whisperModel,
      success: false,
      error: message,
      ...(enhancementReport ? { enhancement: enhancementReport } : {}),
    };
  }
}

/**
 * Run the full batch transcription pipeline.
 */
export async function runPipeline(
  config: Config,
  backend: TranscriptionBackend,
  onProgress: ProgressCallback = () => {},
): Promise<BatchResult> {
  const startTime = Date.now();

  // Discover input files
  const inputFiles = await findInputFiles(config.inputFolder);

  onProgress({ event: "batch_start", totalFiles: inputFiles.length });

  // Process each file
  const results: FileResult[] = [];
  for (let i = 0; i < inputFiles.length; i++) {
    const result = await processFile(
      inputFiles[i]!,
      config,
      backend,
      i + 1,
      inputFiles.length,
      onProgress,
    );
    results.push(result);
  }

  // Cleanup temp files
  if (!config.keepIntermediateFiles && existsSync(config.tempFolder)) {
    await rm(config.tempFolder, { recursive: true, force: true });
  }

  const elapsed = Date.now() - startTime;
  const successful = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;

  const summary = {
    totalFiles: results.length,
    successful,
    failed,
    elapsed,
  };

  onProgress({ event: "batch_complete", summary });

  return { files: results, summary };
}

/**
 * Process a single file through the transcription pipeline.
 */
export async function runSingleFile(
  filePath: string,
  config: Config,
  backend: TranscriptionBackend,
  onProgress: ProgressCallback = () => {},
): Promise<FileResult> {
  const result = await processFile(filePath, config, backend, 1, 1, onProgress);

  // Cleanup temp files
  if (!config.keepIntermediateFiles && existsSync(config.tempFolder)) {
    await rm(config.tempFolder, { recursive: true, force: true });
  }

  return result;
}
