import { Command, InvalidArgumentError, Option } from "commander";
import { configSchema, type Config } from "../../config/schema.js";
import { effective, loadSettingsForCli } from "../../config/settings.js";
import { checkFfmpeg } from "../../deps/ffmpeg.js";
import {
  registerBuiltinBackends,
  getBackend,
  listBackends,
} from "../../backends/registry.js";
import {
  getEnhancer,
  listEnhancers,
  registerBuiltinEnhancers,
} from "../../enhancers/registry.js";
import { ENHANCER_IDS, ExitCode, isEnhancerId, SUPPORTED_EXTENSIONS, type DependencyStatus, type EnhancerId, type ModelFileReport } from "../../types/index.js";
import {
  hasPresetSupport,
  isQualityPreset,
  modelForPreset,
  type QualityPreset,
} from "../../config/presets.js";
import { WHISPER_COMMAND_ENV } from "../../deps/whisper.js";
import { WHISPERCPP_COMMAND_ENV } from "../../deps/whisper-cpp.js";
import { validateBackendModel } from "../../backends/types.js";
import { identifyModelFile } from "../../models/scan.js";
import { locateModel, MODEL_PATH_ENV, type ModelResolution } from "../../models/resolve.js";
import {
  effectiveSplitThreshold,
  findInputFiles,
  resolveOutputDirForFile,
  runPipeline,
  runSingleFile,
} from "../../pipeline/orchestrator.js";
import { formatHuman } from "../../output/formatter.js";
import { createHumanProgress, createJsonProgress, createSingleFileProgress } from "../../output/progress.js";
import { describeModelResolution } from "../model-status.js";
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
import pc from "picocolors";
import { basename, dirname, extname, join } from "node:path";
import { existsSync, statSync } from "node:fs";
interface TranscribeOptions {
  model?: string;
  preset?: QualityPreset;
  device?: string;
  backend?: string;
  enhanceProfile?: "asr" | "master";
  splitThreshold?: number;
  enhance?: boolean | string;
  enhanceAudio?: boolean;
  declick?: boolean;
  humNotch?: boolean;
  howlNotch?: boolean;
  dfnAtten?: number;
  allowUpload?: boolean;
  keepTemp?: boolean;
  apiKey?: string;
  format?: string[];
  whisperCommand?: string;
  modelPath?: string;
  /** commander maps --no-model-scan to modelScan === false */
  modelScan?: boolean;
  style?: "verbatim" | "clean";
  language?: string;
  dryRun?: boolean;
  json?: boolean;
}



function parseStyle(value: string): "verbatim" | "clean" {
  const style = value.trim().toLowerCase();
  if (style !== "verbatim" && style !== "clean") {
    throw new InvalidArgumentError("Unknown transcript style. Valid styles: verbatim, clean");
  }
  return style;
}


function parseSeconds(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new InvalidArgumentError("Must be a positive integer (seconds).");
  }
  return parsed;
}

function parseFormats(value: string): string[] {
  const valid = ["txt", "srt"];
  const formats = [...new Set(value.split(",").map(f => f.trim().toLowerCase()).filter(Boolean))];
  if (formats.length === 0) {
    throw new InvalidArgumentError(`At least one format is required. Valid formats: ${valid.join(", ")}`);
  }
  for (const f of formats) {
    if (!valid.includes(f)) {
      throw new InvalidArgumentError(`Unknown format '${f}'. Valid formats: ${valid.join(", ")}`);
    }
  }
  return formats;
}

function parsePreset(value: string): QualityPreset {
  const preset = value.trim().toLowerCase();
  if (!isQualityPreset(preset)) {
    throw new InvalidArgumentError("Unknown preset. Valid presets: fast, balanced, accurate");
  }
  return preset;
}

export const transcribeCommand = new Command("transcribe")
  .description("Transcribe audio/video files to text and subtitles")
  .usage("<input> [output] [options]")
  .argument("[input]", "Audio/video file or folder to transcribe")
  .argument("[output]", "Output folder (default: next to input file, or <folder>/transcripts for directories)")
  .option("-m, --model <name>", "Backend model name (depends on --backend; see Backends below)")
  .option("--preset <name>", "Quality preset: fast, balanced, accurate (maps to base, small, large-v3 on whisper-local, faster-whisper, whisper-cpp)", parsePreset)
  .option("-d, --device <type>", "Processing device: auto, cuda, or cpu (default: auto)")
  .option("-b, --backend <name>", "Transcription backend: whisper-local, faster-whisper, whisper-cpp, parakeet, granite, voxtral, transcribe-cpp, whisper-api", "whisper-local")
  .option("--split-threshold <seconds>", "Split files longer than this many seconds (default: 1200, or the backend's own limit)", parseSeconds)
  .option("--enhance [engine]", "Enhance audio before transcription: basic, deepfilternet, unise, or none (default engine: basic)")
  .option("--no-enhance", "Disable audio enhancement (overrides a saved transcribe.enhancer)")
  .addOption(new Option("--enhance-audio", "Deprecated alias for --enhance basic").hideHelp())
  .option("--enhance-profile <profile>", "Enhancement post-processing: asr (transcription) or master (listening)", parseEnhanceProfile)
  .option("--declick", "Add declicking to the enhancement chain")
  .option("--no-hum-notch", "Skip mains-hum analysis and notch filtering during enhancement")
  .option("--howl-notch", "Also notch sustained feedback howls detected during enhancement")
  .option("--dfn-atten <dB>", "DeepFilterNet attenuation limit in dB, 0-40 (protects speech in mixed content)", parseAttenDb)
  .option("--allow-upload", "Consent to upload audio for remote enhancement engines (env: MEDIA_TRANSCRIBER_ALLOW_UPLOAD)")
  .option("--keep-temp", "Keep intermediate files in output/temp folder")
  .option("--api-key <key>", "API key for the backend (env: OPENAI_API_KEY)")
  .option("--whisper-command <command>", `Local Whisper command override (env: ${WHISPER_COMMAND_ENV})`)
  .option("--model-path <file>", `Model file to use instead of searching or downloading (env: ${MODEL_PATH_ENV})`)
  .option("--no-model-scan", "Do not reuse model files other applications downloaded: use the saved path, the own cache, or download")
  .option("--style <style>", "Cohere Transcribe output: clean drops fillers and repetitions, verbatim keeps them (default: clean)", parseStyle)
  .option("--language <code>", "Spoken language for models that take a hint, as an ISO 639-1 code such as en or es (default: detected)")
  .option("-f, --format <formats>", "Output formats, comma-separated: txt, srt", parseFormats)
  .option("--dry-run", "Show the execution plan (settings, model, files, and outputs) without downloading or transcribing")
  .option("--json", "Machine-readable JSON output for scripts and AI agents")
  .addHelpText("after", `
Supported input formats:
  ${SUPPORTED_FORMATS_DISPLAY}

Backends (-b, --backend):
  whisper-local  OpenAI Whisper CLI running locally (default model: turbo)
                 models: tiny, base, small, medium, large, large-v2, large-v3, turbo
  faster-whisper Whisper via CTranslate2, INT8 on CPU (default model: turbo)
  whisper-cpp    whisper.cpp quantized ggml, no Python (default model: turbo;
                 auto-downloads ~574 MB)
  parakeet       NVIDIA Parakeet TDT via NVIDIA NeMo, GPU recommended
                 default model: parakeet-tdt-0.6b-v3; also parakeet-tdt-0.6b-v2
  granite        IBM Granite Speech 5.0 2B via transformers
                 (default: ibm-granite/granite-speech-5.0-2b)
  voxtral        Mistral Voxtral Mini 3B via transformers
                 (default: mistralai/Voxtral-Mini-3B-2507)
  whisper-api    OpenAI API, needs OPENAI_API_KEY (model: gpt-transcribe;
                 whisper-1 deprecated, shuts down Feb 26 2027; 25 MB limit)
  transcribe-cpp GGUF models on transcribe.cpp, CPU or NVIDIA GPU: Cohere Transcribe 2
                 and Parakeet Ultra (default model: cohere-transcribe-2.0; also
                 cohere-transcribe-2.0-nano, parakeet-ultra). Reuses model files that
                 other apps already downloaded; see 'media-transcriber models scan'

Audio enhancement engines (--enhance):
  basic          FFmpeg denoise + analysis-driven hum notches (no extra dependencies)
  deepfilternet  DeepFilterNet 3 neural denoiser (optional install; see 'setup deepfilternet')
  unise          UniSE remote restoration (experimental; uploads audio, needs --allow-upload)

Environment variables:
  OPENAI_API_KEY                        API key for the whisper-api backend
  MEDIA_TRANSCRIBER_WHISPER_COMMAND     Override the local Whisper command
  ${WHISPERCPP_COMMAND_ENV}  Override the whisper.cpp CLI command
  MEDIA_TRANSCRIBER_DFN_COMMAND         Override the DeepFilterNet command
  MEDIA_TRANSCRIBER_ALLOW_UPLOAD=1      Consent to remote enhancement uploads
  ${MODEL_PATH_ENV}          Model file for backends that load one

Examples:
  $ media-transcriber transcribe recording.mp4              Transcribe a single file
  $ media-transcriber transcribe meeting.mp4 ./out          Single file to specific folder
  $ media-transcriber transcribe ./recordings ./output      Batch transcribe a folder
  $ media-transcriber transcribe ./in ./out --enhance       Enhance degraded audio first
  $ media-transcriber transcribe ./in ./out -b parakeet -d cuda    GPU transcription with NVIDIA Parakeet
  $ media-transcriber transcribe ./in ./out -b whisper-api  Use OpenAI Whisper API
  $ media-transcriber transcribe ./in ./out --preset accurate  Use a higher-quality local model
  $ media-transcriber transcribe ./in ./out --model small      Use a specific backend model
  $ media-transcriber transcribe ./in ./out -f srt          Output only SRT subtitles
  $ media-transcriber enhance noisy.wav                     Enhance audio without transcribing
  $ media-transcriber doctor                                Check readiness
  $ media-transcriber setup whisper-local                   Guided local setup
  $ media-transcriber update                                Update media-transcriber
`)
  .action(async (input: string | undefined, output: string | undefined, opts: TranscribeOptions, command: Command) => {
    const jsonMode = opts.json === true;
    const settings = await loadSettingsForCli(jsonMode);

    // Recover from greedy `--enhance [engine]` consuming the input path when
    // placed before `<input>` (e.g. `media-transcriber --enhance clip.mp4` or
    // `media-transcriber --enhance ./in ./out`).
    const enhanceCli = command.getOptionValueSource("enhance") === "cli";
    const enhanceAudioCli = command.getOptionValueSource("enhanceAudio") === "cli";
    let actualInput = input;
    let actualOutput = output;
    let enhanceOption = opts.enhance;

    if (enhanceCli && typeof enhanceOption === "string") {
      const normalized = enhanceOption.trim().toLowerCase();
      const isKnownEnhanceValue = normalized === "none" || normalized === "off" || isEnhancerId(normalized);
      if (!isKnownEnhanceValue) {
        if (actualInput === undefined) {
          if (existsSync(enhanceOption)) {
            actualInput = enhanceOption;
            enhanceOption = true;
          } else {
            return await failCli(
              jsonMode,
              "input_not_found",
              `Input path does not exist: '${enhanceOption}' (if you meant an enhancement engine, pass '<input>' and one of: ${ENHANCER_IDS.join(", ")}, none).`,
              ExitCode.CONFIG_ERROR,
            );
          }
        } else if (actualOutput === undefined && existsSync(enhanceOption)) {
          actualOutput = actualInput;
          actualInput = enhanceOption;
          enhanceOption = true;
        }
      }
    }

    if (!actualInput) {
      return await failCli(
        jsonMode,
        "config_error",
        "Missing required argument '<input>'.",
        ExitCode.CONFIG_ERROR,
        undefined,
        [pc.gray("Usage: media-transcriber transcribe <input> [output] [options]")],
      );
    }

    // Resolve input: file or directory?
    if (!existsSync(actualInput)) {
      return await failCli(jsonMode, "input_not_found", `Input path does not exist: '${actualInput}'`, ExitCode.CONFIG_ERROR);
    }

    const inputStat = statSync(actualInput);
    const isSingleFile = inputStat.isFile();

    // Validate single-file extension
    if (isSingleFile && !isSupportedMediaFile(actualInput)) {
      const ext = extname(actualInput).toLowerCase();
      return await failCli(
        jsonMode,
        "unsupported_format",
        `Unsupported file format '${ext}'.\nSupported formats: ${SUPPORTED_FORMATS_DISPLAY}`,
        ExitCode.CONFIG_ERROR,
      );
    }

    // Guard against passing a second media file as `[output]`
    if (actualOutput) {
      const outputGuardError = guardOutputNotMediaFile(actualInput, actualOutput, isSingleFile, "transcribe");
      if (outputGuardError) {
        return await failCli(jsonMode, "config_error", outputGuardError, ExitCode.CONFIG_ERROR);
      }
    }

    // Resolve output folder (directory inputs default to <folder>/transcripts when unset)
    let defaultedFolderOutput = false;
    let outputFolder: string;
    if (actualOutput) {
      outputFolder = actualOutput;
    } else if (settings.transcribe.outputDir) {
      outputFolder = settings.transcribe.outputDir;
    } else if (isSingleFile) {
      outputFolder = dirname(actualInput);
    } else {
      outputFolder = join(actualInput, "transcripts");
      defaultedFolderOutput = true;
    }

    // Build config
    const inputFolder = isSingleFile ? dirname(actualInput) : actualInput;
    const outputFormats = effective(command, "format", opts.format ?? ["txt", "srt"], settings.transcribe.formats, ["txt", "srt"]);

    if (opts.model && opts.preset) {
      return await failCli(jsonMode, "config_error", "Use either --model or --preset, not both.", ExitCode.CONFIG_ERROR);
    }

    // Resolve the enhancement engine (optional extra, off by default)
    let enhancerName: "none" | EnhancerId = "none";
    if (enhanceCli || enhanceAudioCli) {
      if (enhanceOption === false) {
        enhancerName = "none";
      } else {
        const requested = typeof enhanceOption === "string" ? enhanceOption.trim().toLowerCase() : "basic";
        if (requested === "none" || requested === "off") {
          enhancerName = "none";
        } else if (!isEnhancerId(requested)) {
          const pathHint = existsSync(requested)
            ? "\nTip: put --enhance after the input path, or pass --enhance=basic."
            : "";
          return await failCli(
            jsonMode,
            "config_error",
            `Unknown enhancement engine '${requested}'. Available: ${ENHANCER_IDS.join(", ")}, none`,
            ExitCode.CONFIG_ERROR,
            undefined,
            [
              pc.gray(`Available engines: ${ENHANCER_IDS.join(", ")}, none`),
              pc.gray(`Run 'media-transcriber doctor --enhancer <name>' to check enhancer availability.${pathHint}`),
            ],
          );
        } else {
          enhancerName = requested;
        }
      }
    } else if (settings.transcribe.enhancer !== "none") {
      enhancerName = settings.transcribe.enhancer;
    }

    if (opts.enhanceAudio === true && !enhanceCli && !jsonMode) {
      console.error(pc.yellow("Note: --enhance-audio is deprecated; use --enhance [engine]"));
    }

    registerBuiltinBackends();
    const backendName = effective(command, "backend", opts.backend ?? "whisper-local", settings.transcribe.backend, "whisper-local");
    const backend = getBackend(backendName);

    if (!backend) {
      const available = listBackends().join(", ");
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown backend '${backendName}'. Available: ${available}`,
        ExitCode.CONFIG_ERROR,
        undefined,
        [
          pc.gray(`Available backends: ${available}`),
          pc.gray("Run 'media-transcriber doctor --all' to check backend availability."),
        ],
      );
    }

    const warnings: string[] = [];
    const supportsModelPath = Boolean(backend.prepareModel);
    const cliModelPath = command.getOptionValueSource("modelPath") === "cli";
    const explicitModelPath = supportsModelPath
      ? (opts.modelPath ?? process.env[MODEL_PATH_ENV])
      : undefined;
    if (cliModelPath && !supportsModelPath) {
      warnings.push(
        `--model-path is only used by local GGUF backends (transcribe-cpp); ignoring it for ${backend.displayName}.`,
      );
    }
    const cliModel = command.getOptionValueSource("model") === "cli" ? opts.model : undefined;
    const cliPreset = command.getOptionValueSource("preset") === "cli" ? opts.preset : undefined;
    const savedModel =
      settings.transcribe.model !== "" && backend.name === settings.transcribe.backend
        ? settings.transcribe.model
        : undefined;

    let selectedModel: string;
    if (cliModel) {
      selectedModel = cliModel;
    } else if (cliPreset) {
      selectedModel = modelForPreset(cliPreset, backend.name, backend.defaultModel);
      if (!hasPresetSupport(backend.name)) {
        warnings.push(
          `--preset '${cliPreset}' only applies to Whisper backends (whisper-local, faster-whisper, whisper-cpp); using '${backend.defaultModel}' for ${backend.displayName}.`,
        );
      }
    } else if (savedModel) {
      selectedModel = savedModel;
    } else {
      selectedModel = backend.defaultModel;
    }
    // A model file named without -m also names the model it holds.
    if (!cliModel && supportsModelPath && explicitModelPath) {
      selectedModel = (await identifyModelFile(explicitModelPath).catch(() => null))?.model.id ?? selectedModel;
    }
    let config: Config;
    try {
      config = configSchema.parse({
        inputFolder,
        outputFolder,
        tempFolder: join(outputFolder, "temp"),
        backend: backend.name,
        whisperModel: selectedModel,
        device: effective(command, "device", opts.device ?? "auto", settings.transcribe.device, "auto"),
        maxDurationSeconds: effectiveSplitThreshold(
          effective(command, "splitThreshold", opts.splitThreshold, settings.transcribe.splitThreshold, undefined),
          backend.capabilities().maxDurationSeconds,
        ),
        enhancer: enhancerName,
        enhanceProfile: effective(command, "enhanceProfile", opts.enhanceProfile, settings.transcribe.enhanceProfile, "asr"),
        enhanceOptions: {
          declick: effective(command, "declick", opts.declick === true, settings.enhanceOptions.declick, false),
          humNotch: effective(command, "humNotch", opts.humNotch !== false, settings.enhanceOptions.humNotch, true),
          howlNotch: effective(command, "howlNotch", opts.howlNotch === true, settings.enhanceOptions.howlNotch, false),
          dfnAttenLimDb: effective(command, "dfnAtten", opts.dfnAtten, settings.enhanceOptions.dfnAtten, undefined),
        },
        allowUpload: opts.allowUpload === true || process.env["MEDIA_TRANSCRIBER_ALLOW_UPLOAD"] === "1",
        keepIntermediateFiles: opts.keepTemp === true,
        openaiApiKey: opts.apiKey,
        outputFormats,
        localWhisperCommand: opts.whisperCommand ?? process.env[WHISPER_COMMAND_ENV],
        modelPath: explicitModelPath,
        transcriptStyle: effective(command, "style", opts.style, settings.transcribe.style, "clean"),
        language: effective(command, "language", opts.language, settings.transcribe.language || undefined, undefined),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return await failCli(jsonMode, "config_error", `Invalid configuration: ${msg}`, ExitCode.CONFIG_ERROR);
    }

    const modelError = validateBackendModel(backend, config.whisperModel);
    if (modelError) {
      return await failCli(jsonMode, "config_error", modelError, ExitCode.CONFIG_ERROR);
    }

    // Deprecations and no-op flag combinations surface as warnings, not failures.
    if (backend.name === "whisper-api" && config.whisperModel === "whisper-1") {
      warnings.push(
        "whisper-1 is deprecated by OpenAI and stops working on Feb 26, 2027. Migrate with: -m gpt-transcribe",
      );
    }
    if (config.enhancer === "none") {
      const ignoredEnhanceFlags: string[] = [];
      if (command.getOptionValueSource("enhanceProfile") === "cli") ignoredEnhanceFlags.push("--enhance-profile");
      if (command.getOptionValueSource("declick") === "cli") ignoredEnhanceFlags.push("--declick");
      if (command.getOptionValueSource("humNotch") === "cli") ignoredEnhanceFlags.push("--no-hum-notch");
      if (command.getOptionValueSource("howlNotch") === "cli") ignoredEnhanceFlags.push("--howl-notch");
      if (command.getOptionValueSource("dfnAtten") === "cli") ignoredEnhanceFlags.push("--dfn-atten");
      if (ignoredEnhanceFlags.length > 0) {
        warnings.push(
          `${ignoredEnhanceFlags.join(", ")} ${ignoredEnhanceFlags.length === 1 ? "has" : "have"} no effect without --enhance (enhancement is currently off).`,
        );
      }
    }
    if (command.getOptionValueSource("style") === "cli" && backend.name !== "transcribe-cpp") {
      warnings.push(
        `--style only applies to the transcribe-cpp backend (Cohere Transcribe); ignoring it for ${backend.displayName}.`,
      );
    }
    if (!jsonMode) {
      for (const warning of warnings) {
        console.error(pc.yellow(`Warning: ${warning}`));
      }
    }

    // Availability probes run concurrently (like doctor); results are
    // consumed in the original order so error precedence is unchanged.
    const ffmpegStatusPromise = checkFfmpeg();
    backend.init(config);
    const backendStatusPromise = backend.checkAvailability();

    let enhancerStatusPromise: Promise<DependencyStatus> | undefined;
    let enhancerDisplay: { displayName: string; name: string; requiresUpload: boolean } | undefined;
    if (config.enhancer !== "none") {
      registerBuiltinEnhancers();
      const enhancer = getEnhancer(config.enhancer);
      if (!enhancer) {
        const available = listEnhancers().join(", ");
        return await failCli(
          jsonMode,
          "config_error",
          `Unknown enhancer '${config.enhancer}'. Available enhancers: ${available}`,
          ExitCode.CONFIG_ERROR,
        );
      }
      if (enhancer.requiresUpload && !config.allowUpload) {
        if (!opts.dryRun) {
          return await failCli(
            jsonMode,
            "config_error",
            `Enhancer '${enhancer.displayName}' uploads audio to a remote service. Pass --allow-upload (or set MEDIA_TRANSCRIBER_ALLOW_UPLOAD=1) to consent.`,
            ExitCode.CONFIG_ERROR,
          );
        }
        warnings.push(
          `Enhancer '${enhancer.displayName}' uploads audio to a remote service and will require --allow-upload (or MEDIA_TRANSCRIBER_ALLOW_UPLOAD=1) when running.`,
        );
        if (!jsonMode) {
          console.error(pc.yellow(`Warning: ${warnings[warnings.length - 1]}`));
        }
        enhancerDisplay = enhancer;
      } else {
        enhancer.init(config);
        enhancerDisplay = enhancer;
        enhancerStatusPromise = enhancer.checkAvailability();
      }
    }

    const enhancerLabel = enhancerDisplay
      ? `${enhancerDisplay.displayName} (${config.enhanceProfile})`
      : undefined;

    // --- Dry-run mode: no downloads, no transcription, no mkdir ---
    if (opts.dryRun) {
      const [ffmpegStatus, backendStatus, enhancerStatus, dryFiles] = await Promise.all([
        ffmpegStatusPromise,
        backendStatusPromise,
        enhancerStatusPromise ?? Promise.resolve(undefined),
        isSingleFile
          ? Promise.resolve([actualInput])
          : findInputFiles(config.inputFolder, [config.outputFolder, config.tempFolder]),
      ]);

      let modelResolution: ModelResolution | undefined;
      let modelResolutionError: string | undefined;
      if (backend.checkModels) {
        try {
          modelResolution = await locateModel(config.whisperModel, {
            explicitPath: config.modelPath,
            scan: opts.modelScan !== false,
          });
        } catch (err) {
          modelResolutionError = err instanceof Error ? err.message : String(err);
        }
      }

      const plannedFiles = dryFiles.map((filePath) => {
        const outDir = isSingleFile
          ? config.outputFolder
          : resolveOutputDirForFile(filePath, config.inputFolder, config.outputFolder);
        const stem = basename(filePath, extname(filePath));
        return {
          input: filePath,
          outputs: outputFormats.map((fmt) => join(outDir, `${stem}.${fmt}`)),
        };
      });

      const ffmpegReady = ffmpegStatus.ffmpeg.available && ffmpegStatus.ffprobe.available;
      const ffmpegError = ffmpegReady
        ? undefined
        : [
            !ffmpegStatus.ffmpeg.available ? (ffmpegStatus.ffmpeg.error ?? "ffmpeg is not installed") : null,
            !ffmpegStatus.ffprobe.available ? (ffmpegStatus.ffprobe.error ?? "ffprobe is not installed") : null,
          ]
            .filter(Boolean)
            .join("; ");

      const payload = {
        dryRun: true,
        backend: backend.name,
        backendAvailable: backendStatus.available,
        ...(!backendStatus.available ? { backendError: backendStatus.error ?? "Backend is not available" } : {}),
        ...(!backendStatus.available && backendStatus.installHint ? { backendInstallHint: backendStatus.installHint } : {}),
        ffmpegAvailable: ffmpegReady,
        ...(ffmpegError ? { ffmpegError } : {}),
        model: config.whisperModel,
        ...(modelResolution ? { modelResolution } : {}),
        ...(modelResolutionError ? { modelError: modelResolutionError } : {}),
        device: config.device,
        formats: outputFormats,
        enhancer: config.enhancer,
        ...(enhancerStatus ? { enhancerAvailable: enhancerStatus.available } : {}),
        ...(enhancerStatus && !enhancerStatus.available && enhancerStatus.error ? { enhancerError: enhancerStatus.error } : {}),
        splitThreshold: config.maxDurationSeconds,
        outputFolder: config.outputFolder,
        files: plannedFiles,
        warnings,
      };
      if (jsonMode) {
        return await exitWithJson(payload, ExitCode.SUCCESS, true);
      }

      console.log(pc.bold("\n=== Dry Run (no files downloaded or written) ==="));
      const backendBadge = backendStatus.available
        ? pc.green("available")
        : pc.red(`not available${backendStatus.error ? `: ${backendStatus.error}` : ""}`);
      const ffmpegBadge = ffmpegReady ? pc.green("available") : pc.red("missing");
      console.log(`  Backend:      ${backend.displayName} (${backendBadge})`);
      console.log(`  FFmpeg:       ${ffmpegBadge}`);
      console.log(`  Model:        ${config.whisperModel}`);
      if (modelResolution) {
        const desc = describeModelResolution(modelResolution);
        console.log(`  Model file:   ${modelResolution.status === "error" ? pc.red(desc) : pc.gray(desc)}`);
      } else if (modelResolutionError) {
        console.log(`  Model file:   ${pc.red(modelResolutionError)}`);
      }
      console.log(`  Device:       ${config.device}`);
      console.log(`  Input:        ${isSingleFile ? actualInput : config.inputFolder}`);
      console.log(`  Output:       ${config.outputFolder}${defaultedFolderOutput ? pc.gray(" (default)") : ""}`);
      console.log(`  Formats:      ${outputFormats.join(", ")}`);
      console.log(`  Enhance:      ${enhancerLabel ?? "none"}`);
      console.log(`  Split at:     ${config.maxDurationSeconds}s`);
      console.log("");
      if (plannedFiles.length === 0) {
        console.log(pc.yellow(`No supported audio or video files found in '${config.inputFolder}'.`));
      } else {
        console.log(pc.cyan(`Planned files (${plannedFiles.length}):`));
        for (const item of plannedFiles) {
          console.log(`  ${item.input}`);
          for (const outPath of item.outputs) {
            console.log(pc.gray(`    -> ${outPath}`));
          }
        }
      }
      console.log("");
      process.exit(ExitCode.SUCCESS);
    }

    // Check FFmpeg
    const ffmpegStatus = await ffmpegStatusPromise;
    if (!ffmpegStatus.ffmpeg.available || !ffmpegStatus.ffprobe.available) {
      return await reportMissingFfmpeg(jsonMode, ffmpegStatus, config.backend, { warnings });
    }

    // Check backend availability
    const backendStatus = await backendStatusPromise;
    if (!backendStatus.available) {
      if (jsonMode) {
        const message = `Backend '${backend.displayName}' is not available${backendStatus.error ? `: ${backendStatus.error}` : "."}`;
        return await exitWithJson({ error: "missing_dependency", message, backend: backendStatus, warnings }, ExitCode.MISSING_DEPENDENCY);
      }
      console.error(pc.red(`\nBackend '${backend.displayName}' is not available: ${backendStatus.error}`));
      if (backendStatus.installHint) {
        console.error(pc.yellow(`  ${backendStatus.installHint}`));
      }
      console.error(pc.gray(`\nRun 'media-transcriber setup ${config.backend}' for guided setup, or 'media-transcriber doctor --backend ${config.backend}' for detailed diagnostics.\n`));
      process.exit(ExitCode.MISSING_DEPENDENCY);
    }

    // Check enhancer availability (when enhancement was requested)
    if (enhancerStatusPromise && enhancerDisplay) {
      const enhancerStatus = await enhancerStatusPromise;
      if (!enhancerStatus.available) {
        if (jsonMode) {
          const message = `Enhancer '${enhancerDisplay.displayName}' is not available${enhancerStatus.error ? `: ${enhancerStatus.error}` : "."}`;
          return await exitWithJson({ error: "missing_dependency", message, enhancer: enhancerStatus, warnings }, ExitCode.MISSING_DEPENDENCY);
        }
        console.error(pc.red(`\nEnhancer '${enhancerDisplay.displayName}' is not available: ${enhancerStatus.error}`));
        if (enhancerStatus.installHint) {
          console.error(pc.yellow(`  ${enhancerStatus.installHint}`));
        }
        console.error(pc.gray(`\nRun 'media-transcriber setup ${enhancerDisplay.name}' for guided setup, or 'media-transcriber doctor --enhancer ${enhancerDisplay.name}' for detailed diagnostics.\n`));
        process.exit(ExitCode.MISSING_DEPENDENCY);
      }
      if (!jsonMode && enhancerDisplay.requiresUpload) {
        console.error(pc.yellow(`\nNote: enhancement will upload audio to ${enhancerDisplay.displayName}.`));
      }
    }

    // In batch mode, verify there are input files before downloading multi-GB models.
    const batchInputFiles = isSingleFile
      ? undefined
      : await findInputFiles(config.inputFolder, [config.outputFolder, config.tempFolder]);
    if (batchInputFiles && batchInputFiles.length === 0) {
      if (jsonMode) {
        return await exitWithJson({
          error: "no_input_files",
          message: `No audio or video files found in '${config.inputFolder}'`,
          inputFolder: config.inputFolder,
          supportedFormats: SUPPORTED_EXTENSIONS,
          warnings,
        }, ExitCode.NO_INPUT_FILES);
      }
      console.error(pc.red(`No audio or video files found in '${config.inputFolder}'`));
      console.error(pc.yellow(`Supported formats: ${SUPPORTED_FORMATS_DISPLAY}`));
      console.error(pc.gray("\nRun 'media-transcriber doctor' to verify your setup.\n"));
      process.exit(ExitCode.NO_INPUT_FILES);
    }

    // Print configuration summary before prepareModel downloads multi-GB weights.
    if (!jsonMode) {
      if (defaultedFolderOutput) {
        console.error(pc.gray(`Output folder: ${config.outputFolder}`));
      }
      console.error(pc.green("\n=== Configuration ==="));
      console.error(pc.gray(`  Backend:   ${backend.displayName}`));
      console.error(pc.gray(`  Model:     ${config.whisperModel}`));
      console.error(pc.gray(`  Device:    ${config.device}`));
      console.error(pc.gray(`  Input:     ${isSingleFile ? actualInput : config.inputFolder}`));
      console.error(pc.gray(`  Output:    ${config.outputFolder}`));
      console.error(pc.gray(`  Formats:   ${outputFormats.join(", ")}`));
      if (enhancerLabel) {
        console.error(pc.gray(`  Enhance:   ${enhancerLabel}`));
      }
      if (!isSingleFile) {
        console.error(pc.gray(`  Split at:  ${config.maxDurationSeconds}s`));
      }
      console.error("");
    }

    const onProgress = jsonMode
      ? createJsonProgress()
      : isSingleFile
        ? createSingleFileProgress()
        : createHumanProgress();

    // Backends that load a model file settle on one here: downloads stream
    // model_progress events through the same progress callback.
    let modelFile: ModelFileReport | undefined;
    if (backend.prepareModel) {
      try {
        const resolved = await backend.prepareModel(config.whisperModel, {
          scan: opts.modelScan !== false,
          onProgress: (progress) => {
            onProgress({ event: "model_progress", ...progress });
          },
        });
        modelFile = {
          model: resolved.model.id,
          quant: resolved.quant,
          path: resolved.path,
          source: resolved.source,
          bytes: resolved.bytes,
        };
        if (!jsonMode) {
          console.error(pc.gray(`  Model file: ${modelFile.path} (${modelFile.quant}, ${modelFile.source})`));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (jsonMode) {
          return await exitWithJson({ error: "missing_dependency", message, warnings }, ExitCode.MISSING_DEPENDENCY);
        }
        console.error(pc.red(`\nNo usable model file for '${config.whisperModel}': ${message}`));
        console.error(pc.gray("\nRun 'media-transcriber models scan' to see the model files on this machine.\n"));
        process.exit(ExitCode.MISSING_DEPENDENCY);
      }
    }

    // --- Single file mode ---
    if (isSingleFile) {
      const startTime = Date.now();
      const result = await runSingleFile(actualInput, config, backend, onProgress);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const exitCode = result.success ? ExitCode.SUCCESS : ExitCode.GENERAL_ERROR;

      if (jsonMode) {
        return await exitWithJson({
          backend: backend.name,
          files: [result],
          summary: { totalFiles: 1, successful: result.success ? 1 : 0, failed: result.success ? 0 : 1, elapsed: Date.now() - startTime },
          ...(modelFile ? { modelFile } : {}),
          warnings,
        }, exitCode, true);
      }
      if (result.success) {
        const outputs = [result.output.txt, result.output.srt].filter(Boolean).join(", ");
        console.error(pc.green(`\n✓ Transcription complete → ${outputs} (${elapsed}s)`));
        for (const warning of result.warnings ?? []) {
          console.error(pc.yellow(`▲ ${warning}`));
        }
        console.error("");
      } else {
        console.error(pc.red(`\n✗ Transcription failed: ${result.error}\n`));
      }
      process.exit(exitCode);
    }

    // --- Batch mode ---
    const result = await runPipeline(config, backend, onProgress);
    const exitCode = result.summary.failed === 0
      ? ExitCode.SUCCESS
      : result.summary.successful > 0
        ? ExitCode.PARTIAL_SUCCESS
        : ExitCode.GENERAL_ERROR;

    if (jsonMode) {
      return await exitWithJson({
        backend: backend.name,
        ...result,
        ...(modelFile ? { modelFile } : {}),
        warnings,
      }, exitCode, true);
    }

    console.error(formatHuman(result));
    process.exit(exitCode);
  });
