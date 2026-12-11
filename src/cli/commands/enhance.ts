import { Command } from "commander";
import pc from "picocolors";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { configSchema } from "../../config/schema.js";
import { effective, loadSettingsForCli } from "../../config/settings.js";
import { checkFfmpeg } from "../../deps/ffmpeg.js";
import {
  getEnhancer,
  listEnhancers,
  registerBuiltinEnhancers,
} from "../../enhancers/registry.js";
import { runEnhancement } from "../../enhancers/chain.js";
import type { EnhancementReport } from "../../types/index.js";
import { ExitCode, SUPPORTED_EXTENSIONS } from "../../types/index.js";
import {
  cleanupRunTemp,
  createRunTempFolder,
  findInputFiles,
  resolveOutputDirForFile,
} from "../../pipeline/orchestrator.js";
import {
  exitWithJson,
  failCli,
  guardOutputNotMediaFile,
  isSupportedMediaFile,
  parseAttenDb,
  parseEnhanceProfile,
  reportMissingFfmpeg,
  SUPPORTED_FORMATS_DISPLAY,
} from "../shared.js";
interface EnhanceCommandOptions {
  enhancer?: string;
  enhanceProfile?: "asr" | "master";
  declick?: boolean;
  humNotch?: boolean;
  howlNotch?: boolean;
  dfnAtten?: number;
  allowUpload?: boolean;
  report?: boolean;
  json?: boolean;
}

interface EnhanceFileResult {
  input: string;
  output: string | null;
  success: boolean;
  error?: string;
  enhancement?: EnhancementReport;
}


/**
 * Standalone audio enhancement: audition the enhancement chain or produce
 * cleaned audio for archival, without transcribing. Default profile is
 * "master" (includes dynamics + loudness conditioning); use --enhance-profile
 * asr for a lighter chain aimed at transcription input.
 */
export const enhanceCommand = new Command("enhance")
  .description("Enhance audio with noise/hum reduction (audition or standalone use)")
  .argument("<input>", "Audio/video file or folder to enhance")
  .argument("[output]", "Output folder (default: next to input file, or <folder>/enhanced for directories)")
  .option("--enhancer <name>", "Enhancement engine: basic, deepfilternet, unise", "basic")
  .option("--enhance-profile <profile>", "Post-processing: asr (light, for transcription input) or master (listening grade)", parseEnhanceProfile, "master")
  .option("--declick", "Add declicking to the enhancement chain")
  .option("--no-hum-notch", "Skip mains-hum analysis and notch filtering")
  .option("--howl-notch", "Also notch sustained feedback howls")
  .option("--dfn-atten <dB>", "DeepFilterNet attenuation limit in dB, 0-40 (protects speech in mixed content)", parseAttenDb)
  .option("--allow-upload", "Consent to upload audio for remote enhancement engines (env: MEDIA_TRANSCRIBER_ALLOW_UPLOAD)")
  .option("--report", "Write <name>_enhancement.json next to each output")
  .option("--json", "Machine-readable JSON output for scripts and AI agents")
  .addHelpText("after", `
Supported input formats:
  ${SUPPORTED_FORMATS_DISPLAY}

Environment variables:
  MEDIA_TRANSCRIBER_ALLOW_UPLOAD=1   Consent to remote enhancement uploads
  MEDIA_TRANSCRIBER_DFN_COMMAND      Override the DeepFilterNet command

Examples:
  $ media-transcriber enhance interview.wav                    Enhanced WAV next to the input
  $ media-transcriber enhance ./cassettes                      Enhance a folder to ./cassettes/enhanced
  $ media-transcriber enhance ./cassettes ./out --enhancer deepfilternet
  $ media-transcriber enhance in.wav --report                  Also write an enhancement report
  $ media-transcriber doctor --enhancer deepfilternet          Check enhancer readiness
`)
  .action(async (input: string, output: string | undefined, opts: EnhanceCommandOptions, command: Command) => {
    const jsonMode = opts.json === true;
    const settings = await loadSettingsForCli(jsonMode);

    // Resolve input/output (mirrors transcribe's file-vs-folder handling)
    if (!existsSync(input)) {
      return await failCli(jsonMode, "input_not_found", `Input path does not exist: '${input}'`, ExitCode.CONFIG_ERROR);
    }

    const isSingleFile = statSync(input).isFile();
    if (isSingleFile && !isSupportedMediaFile(input)) {
      const ext = extname(input).toLowerCase();
      return await failCli(
        jsonMode,
        "unsupported_format",
        `Unsupported file format '${ext}'.\nSupported formats: ${SUPPORTED_FORMATS_DISPLAY}`,
        ExitCode.CONFIG_ERROR,
      );
    }

    if (output) {
      const outputGuardError = guardOutputNotMediaFile(input, output, isSingleFile, "enhance");
      if (outputGuardError) {
        return await failCli(jsonMode, "config_error", outputGuardError, ExitCode.CONFIG_ERROR);
      }
    }

    let defaultedFolderOutput = false;
    let outputFolder: string;
    if (output) {
      outputFolder = output;
    } else if (settings.enhance.outputDir) {
      outputFolder = settings.enhance.outputDir;
    } else if (isSingleFile) {
      outputFolder = dirname(input);
    } else {
      outputFolder = join(input, "enhanced");
      defaultedFolderOutput = true;
    }

    // Preflight: ffmpeg + enhancer probes run concurrently; ffmpeg errors
    // keep precedence.
    const ffmpegStatusPromise = checkFfmpeg();

    registerBuiltinEnhancers();
    const enhancerRequested = effective(command, "enhancer", opts.enhancer ?? "basic", settings.enhance.engine, "basic");
    const enhancerName = enhancerRequested.trim().toLowerCase();
    const enhancer = getEnhancer(enhancerName);
    if (!enhancer) {
      const available = listEnhancers().join(", ");
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown enhancer '${enhancerName}'. Available enhancers: ${available}`,
        ExitCode.CONFIG_ERROR,
      );
    }

    const allowUpload = opts.allowUpload === true || process.env["MEDIA_TRANSCRIBER_ALLOW_UPLOAD"] === "1";
    if (enhancer.requiresUpload && !allowUpload) {
      return await failCli(
        jsonMode,
        "config_error",
        `Enhancer '${enhancer.displayName}' uploads audio to a remote service. Pass --allow-upload (or set MEDIA_TRANSCRIBER_ALLOW_UPLOAD=1) to consent.`,
        ExitCode.CONFIG_ERROR,
      );
    }

    const config = configSchema.parse({
      enhancer: enhancerName,
      enhanceProfile: effective(command, "enhanceProfile", opts.enhanceProfile, settings.enhance.profile, "master"),
      enhanceOptions: {
        declick: effective(command, "declick", opts.declick === true, settings.enhanceOptions.declick, false),
        humNotch: effective(command, "humNotch", opts.humNotch !== false, settings.enhanceOptions.humNotch, true),
        howlNotch: effective(command, "howlNotch", opts.howlNotch === true, settings.enhanceOptions.howlNotch, false),
        dfnAttenLimDb: effective(command, "dfnAtten", opts.dfnAtten, settings.enhanceOptions.dfnAtten, undefined),
      },
      allowUpload,
    });

    enhancer.init(config);
    const enhancerStatusPromise = enhancer.checkAvailability();
    const ffmpegStatus = await ffmpegStatusPromise;
    if (!ffmpegStatus.ffmpeg.available || !ffmpegStatus.ffprobe.available) {
      return await reportMissingFfmpeg(jsonMode, ffmpegStatus, "ffmpeg");
    }

    const enhancerStatus = await enhancerStatusPromise;
    if (!enhancerStatus.available) {
      if (jsonMode) {
        const message = `Enhancer '${enhancer.displayName}' is not available${enhancerStatus.error ? `: ${enhancerStatus.error}` : "."}`;
        return await exitWithJson({ error: "missing_dependency", message, enhancer: enhancerStatus }, ExitCode.MISSING_DEPENDENCY);
      }
      console.error(pc.red(`\nEnhancer '${enhancer.displayName}' is not available: ${enhancerStatus.error}`));
      if (enhancerStatus.installHint) {
        console.error(pc.yellow(`  ${enhancerStatus.installHint}`));
      }
      console.error(pc.gray(`\nRun 'media-transcriber setup ${enhancer.name}' for guided setup, or 'media-transcriber doctor --enhancer ${enhancer.name}' for detailed diagnostics.\n`));
      process.exit(ExitCode.MISSING_DEPENDENCY);
    }

    // Collect files (exclude outputFolder and its temp dir so outputs/intermediates are never re-enhanced)
    const baseTempFolder = join(outputFolder, "temp");
    const inputFiles = isSingleFile ? [input] : await findInputFiles(input, [outputFolder, baseTempFolder]);
    if (inputFiles.length === 0) {
      return await failCli(
        jsonMode,
        "no_input_files",
        `No audio or video files found in '${input}'`,
        ExitCode.NO_INPUT_FILES,
        { supportedFormats: SUPPORTED_EXTENSIONS },
      );
    }

    if (!jsonMode) {
      if (defaultedFolderOutput) {
        console.error(pc.gray(`Output folder: ${outputFolder}`));
      }
      console.error(pc.green(`\n=== Enhancement ===`));
      console.error(pc.gray(`  Engine:    ${enhancer.displayName}${enhancer.experimental ? pc.yellow(" (experimental)") : ""}`));
      console.error(pc.gray(`  Profile:   ${config.enhanceProfile}`));
      console.error(pc.gray(`  Input:     ${input}`));
      console.error(pc.gray(`  Output:    ${outputFolder}`));
      console.error(pc.gray(`  Files:     ${inputFiles.length}`));
      if (enhancer.requiresUpload) {
        console.error(pc.yellow(`  Note:      audio will be uploaded to ${enhancer.displayName}`));
      }
      console.error("");
    }

    // Run
    const startTime = Date.now();
    const results: EnhanceFileResult[] = [];
    const runTempFolder = await createRunTempFolder(baseTempFolder);

    try {
      for (let i = 0; i < inputFiles.length; i++) {
        const filePath = inputFiles[i]!;
        const baseName = basename(filePath, extname(filePath));

        if (!jsonMode) {
          console.error(pc.cyan(`[${i + 1}/${inputFiles.length}] ${basename(filePath)}`));
        } else {
          // NDJSON progress on stderr, mirroring transcribe's --json mode
          process.stderr.write(`${JSON.stringify({ event: "file_start", file: filePath, fileNumber: i + 1, totalFiles: inputFiles.length })}\n`);
        }

        try {
          const fileTempFolder = isSingleFile
            ? runTempFolder
            : join(runTempFolder, `file_${String(i + 1).padStart(4, "0")}`);
          const { outputFile, report } = await runEnhancement({
            inputFile: filePath,
            outputFolder: fileTempFolder,
            baseName,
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
            outputExt: ".wav",
            onProgress: (percent, message) => {
              if (!jsonMode && message) {
                console.error(pc.gray(`    ${message}`));
              } else if (!jsonMode) {
                console.error(pc.gray(`    ${percent}%`));
              }
            },
          });

          // Mirror nested subdirectories under outputFolder so files with the same basename never collide.
          const fileOutputDir = isSingleFile
            ? outputFolder
            : resolveOutputDirForFile(filePath, input, outputFolder);
          await mkdir(fileOutputDir, { recursive: true });
          const finalOutput = join(fileOutputDir, `${baseName}_enhanced.wav`);
          await rename(outputFile, finalOutput);

          const writeReport = effective(command, "report", opts.report === true, settings.enhance.report, false);
          if (writeReport) {
            const reportFile = join(fileOutputDir, `${baseName}_enhancement.json`);
            await writeFile(reportFile, JSON.stringify({ ...report, outputFile: finalOutput }, null, 2));
            if (!jsonMode) {
              console.error(pc.gray(`    report:   ${reportFile}`));
            }
          }

          if (!jsonMode) {
            const notches = [
              ...report.analysis.humNotches.map(n => `${n.freq.toFixed(1)}Hz`),
              ...report.analysis.howlNotches.map(n => `${n.freq.toFixed(1)}Hz`),
            ];
            const loudness = report.loudness?.afterLufs !== undefined && report.loudness.afterLufs !== null
              ? `, ${report.loudness.afterLufs.toFixed(1)} LUFS`
              : "";
            console.error(pc.green(`    done: ${finalOutput}${notches.length > 0 ? `, notched ${notches.join(", ")}` : ""}${loudness}`));
          }
          if (jsonMode) {
            process.stderr.write(`${JSON.stringify({ event: "file_complete", file: filePath, success: true })}\n`);
          }
          results.push({ input: filePath, output: finalOutput, success: true, enhancement: { ...report, outputFile: finalOutput } });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!jsonMode) {
            console.error(pc.red(`    failed: ${message}`));
          } else {
            process.stderr.write(`${JSON.stringify({ event: "file_complete", file: filePath, success: false, error: message })}\n`);
          }
          results.push({ input: filePath, output: null, success: false, error: message });
        }
      }
    } finally {
      await cleanupRunTemp(runTempFolder, baseTempFolder);
    }

    const elapsed = Date.now() - startTime;
    const successful = results.filter(r => r.success).length;
    const failed = results.length - successful;

    const exitCode = failed === 0
      ? ExitCode.SUCCESS
      : successful > 0
        ? ExitCode.PARTIAL_SUCCESS
        : ExitCode.GENERAL_ERROR;

    if (jsonMode) {
      return await exitWithJson({
        files: results,
        summary: { totalFiles: results.length, successful, failed, elapsed },
      }, exitCode, true);
    }

    console.error("");
    if (failed === 0) {
      console.error(pc.green(`Enhanced ${successful} file(s) in ${(elapsed / 1000).toFixed(1)}s → ${outputFolder}\n`));
    } else {
      console.error(pc.red(`Completed with ${failed} failure(s) out of ${results.length} file(s).\n`));
    }
    process.exit(exitCode);
  });
