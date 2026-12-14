import { readdir, cp, rm, rmdir, mkdir } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join, extname, basename, dirname, relative, resolve, isAbsolute, sep } from "node:path";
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

let runSequence = 0;

export async function createRunTempFolder(baseTempFolder: string): Promise<string> {
  runSequence += 1;
  const runTempFolder = join(baseTempFolder, `run-${process.pid}-${Date.now()}-${runSequence}`);
  await mkdir(runTempFolder, { recursive: true });
  return runTempFolder;
}

export async function cleanupRunTemp(
  runTempFolder: string,
  baseTempFolder: string,
  keepIntermediateFiles = false,
): Promise<void> {
  if (keepIntermediateFiles) return;
  if (existsSync(runTempFolder)) {
    await rm(runTempFolder, { recursive: true, force: true });
  }
  await rmdir(baseTempFolder).catch(() => {});
}

/**
 * Resolve the output directory for a given input file, mirroring any relative
 * subdirectory beneath `inputRoot` so nested files with identical basenames
 * never overwrite each other. Top-level and single-file runs return `outputRoot`.
 */
export function resolveOutputDirForFile(
  inputFile: string,
  inputRoot: string,
  outputRoot: string,
): string {
  const resolvedFile = resolve(inputFile);
  const resolvedRoot = resolve(inputRoot);
  if (resolvedFile === resolvedRoot) {
    return outputRoot;
  }
  const relDir = relative(resolvedRoot, dirname(resolvedFile));
  if (!relDir || relDir === "." || relDir === ".." || relDir.startsWith(`..${sep}`) || isAbsolute(relDir)) {
    return outputRoot;
  }
  return join(outputRoot, relDir);
}

/**
 * Discover supported audio/video files in a directory (recursive), skipping
 * any directories listed in `excludeDirs`.
 */
export async function findInputFiles(
  inputFolder: string,
  excludeDirs?: string[],
): Promise<string[]> {
  if (!existsSync(inputFolder)) {
    return [];
  }

  const excluded = new Set(
    (excludeDirs ?? [])
      .filter((dir) => dir.length > 0)
      .map((dir) => resolve(dir)),
  );

  const files: string[] = [];

  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excluded.has(resolve(fullPath))) {
          continue;
        }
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
  runTempFolder: string,
  outputFolder: string,
): Promise<FileResult> {
  const baseName = basename(filePath, extname(filePath));
  const filePrefix = `f${fileNum}_${baseName}`;
  const tempFolder = join(runTempFolder, filePrefix);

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
      audioFiles = await splitAudio(mp3File, numParts, tempFolder, filePrefix);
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
          ? `${filePrefix}_part${String(i + 1).padStart(2, "0")}`
          : filePrefix;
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
            const clamped = Math.max(0, Math.min(100, percent));
            onProgress({
              event: "step_progress",
              file: filePath,
              step: "enhance",
              current: i + 1,
              total: audioFiles.length,
              fraction: Math.min(1, (i + clamped / 100) / audioFiles.length),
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
      const partDir = join(tempFolder, `${filePrefix}_part${String(partNum).padStart(2, "0")}`);

      onProgress({
        event: "step_progress",
        file: filePath,
        step: "transcribe",
        current: partNum,
        total: audioFiles.length,
        fraction: i / audioFiles.length,
        message: basename(audioFile),
      });

      const segment = await backend.transcribe({
        inputFile: audioFile,
        model: config.whisperModel,
        device: config.device,
        outputDir: partDir,
        outputFormats: config.outputFormats,
        onProgress: ({ fraction }) => {
          const clamped = Math.max(0, Math.min(1, fraction));
          onProgress({
            event: "step_progress",
            file: filePath,
            step: "transcribe",
            current: partNum,
            total: audioFiles.length,
            fraction: Math.min(1, (i + clamped) / audioFiles.length),
            message: `${basename(audioFile)} · ${Math.round(clamped * 100)}%`,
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

    // Parts of a split file repeat the same advisories with part numbers; a
    // single-part file passes them through untouched.
    const warnings = transcriptParts.flatMap((part, i) =>
      (part.warnings ?? []).map(warning => audioFiles.length > 1 ? `part ${i + 1}: ${warning}` : warning),
    );

    onProgress({ event: "file_complete", file: filePath, success: true });

    return {
      input: filePath,
      output: { txt: outputTxt, srt: outputSrt },
      durationSeconds,
      backend: backend.name,
      model: config.whisperModel,
      success: true,
      ...(warnings.length > 0 ? { warnings } : {}),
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

  const inputFiles = await findInputFiles(config.inputFolder, [
    config.outputFolder,
    config.tempFolder,
  ]);

  onProgress({ event: "batch_start", totalFiles: inputFiles.length });

  const results: FileResult[] = [];
  if (inputFiles.length > 0) {
    const runTempFolder = await createRunTempFolder(config.tempFolder);
    try {
      for (let i = 0; i < inputFiles.length; i++) {
        const inputFile = inputFiles[i]!;
        const fileOutputFolder = resolveOutputDirForFile(
          inputFile,
          config.inputFolder,
          config.outputFolder,
        );
        const result = await processFile(
          inputFile,
          config,
          backend,
          i + 1,
          inputFiles.length,
          onProgress,
          runTempFolder,
          fileOutputFolder,
        );
        results.push(result);
      }
    } finally {
      await cleanupRunTemp(runTempFolder, config.tempFolder, config.keepIntermediateFiles);
    }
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
  const runTempFolder = await createRunTempFolder(config.tempFolder);
  try {
    return await processFile(
      filePath,
      config,
      backend,
      1,
      1,
      onProgress,
      runTempFolder,
      config.outputFolder,
    );
  } finally {
    await cleanupRunTemp(runTempFolder, config.tempFolder, config.keepIntermediateFiles);
  }
}
