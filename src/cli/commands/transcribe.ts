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
  isQualityPreset,
  modelForPreset,
  type QualityPreset,
} from "../../config/presets.js";
import { WHISPER_COMMAND_ENV } from "../../deps/whisper.js";
import { WHISPERCPP_COMMAND_ENV } from "../../deps/whisper-cpp.js";
import { validateBackendModel } from "../../backends/types.js";
import { identifyModelFile } from "../../models/scan.js";
import { MODEL_PATH_ENV } from "../../models/resolve.js";
import { effectiveSplitThreshold, findInputFiles, runPipeline, runSingleFile } from "../../pipeline/orchestrator.js";
import { formatJson, formatHuman } from "../../output/formatter.js";
import { createHumanProgress, createJsonProgress, createSingleFileProgress } from "../../output/progress.js";
import pc from "picocolors";
import { join, dirname, extname } from "node:path";
import { existsSync, statSync } from "node:fs";

const SUPPORTED_FORMATS_DISPLAY = SUPPORTED_EXTENSIONS.map(e => e.slice(1)).join(", ");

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
  noModelScan?: boolean;
  style?: "verbatim" | "clean";
  language?: string;
  json?: boolean;
}



function parseEnhanceProfile(value: string): "asr" | "master" {
  const profile = value.trim().toLowerCase();
  if (profile !== "asr" && profile !== "master") {
    throw new InvalidArgumentError("Unknown enhancement profile. Valid profiles: asr, master");
  }
  return profile;
}

function parseStyle(value: string): "verbatim" | "clean" {
  const style = value.trim().toLowerCase();
  if (style !== "verbatim" && style !== "clean") {
    throw new InvalidArgumentError("Unknown transcript style. Valid styles: verbatim, clean");
  }
  return style;
}

function parseAttenDb(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 40) {
    throw new InvalidArgumentError("Must be an integer between 0 and 40 (dB).");
  }
  return parsed;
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
  .argument("<input>", "Audio/video file or folder to transcribe")
  .argument("[output]", "Output folder (default: next to input file, required for folders)")
  .option("-m, --model <name>", "Backend model name (depends on --backend; see Backends below)")
  .option("--preset <name>", "Quality preset: fast, balanced, accurate (maps to base, small, large-v3 on whisper-local, faster-whisper, whisper-cpp)", parsePreset)
  .option("-d, --device <type>", "Processing device: auto, cuda, or cpu (default: auto)")
  .option("-b, --backend <name>", "Transcription backend: whisper-local, faster-whisper, whisper-cpp, parakeet, granite, voxtral, transcribe-cpp, whisper-api", "whisper-local")
  .option("--split-threshold <seconds>", "Split files longer than this many seconds (default: 1200, or the backend's own limit)", parseSeconds)
  .option("--enhance [engine]", "Enhance audio before transcription: basic, deepfilternet, unise (default engine: basic)")
  .addOption(new Option("--enhance-audio", "Deprecated alias for --enhance basic").hideHelp())
  .option("--enhance-profile <profile>", "Enhancement post-processing: asr (transcription) or master (listening)", parseEnhanceProfile)
  .option("--declick", "Add declicking to the enhancement chain")
  .option("--no-hum-notch", "Skip mains-hum analysis and notch filtering during enhancement")
  .option("--howl-notch", "Also notch sustained feedback howls detected during enhancement")
  .option("--dfn-atten <dB>", "DeepFilterNet attenuation limit in dB, 0-40 (protects speech in mixed content)", parseAttenDb)
  .option("--allow-upload", "Consent to upload audio for remote enhancement engines (env: MEDIA_TRANSCRIBER_ALLOW_UPLOAD)")
  .option("--keep-temp", "Keep intermediate files in output/temp folder")
  .option("--api-key <key>", "API key for the backend (env: OPENAI_API_KEY)", process.env["OPENAI_API_KEY"])
  .option("--whisper-command <command>", `Local Whisper command override (env: ${WHISPER_COMMAND_ENV})`)
  .option("--model-path <file>", `Model file to use instead of searching or downloading (env: ${MODEL_PATH_ENV})`)
  .option("--no-model-scan", "Do not reuse model files other applications downloaded: use the saved path, the own cache, or download")
  .option("--style <style>", "Cohere Transcribe output: clean drops fillers and repetitions, verbatim keeps them (default: clean)", parseStyle)
  .option("--language <code>", "Spoken language for models that take a hint, as an ISO 639-1 code such as en or es (default: detected)")
  .option("-f, --format <formats>", "Output formats, comma-separated: txt, srt", parseFormats)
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
  .action(async (input: string, output: string | undefined, opts: TranscribeOptions, command: Command) => {
    const jsonMode = opts.json === true;
    const settings = await loadSettingsForCli(jsonMode);

    // Resolve input: file or directory?
    if (!existsSync(input)) {
      const msg = `Input path does not exist: '${input}'`;
      if (jsonMode) {
        console.log(JSON.stringify({ error: "input_not_found", message: msg }));
      } else {
        console.error(pc.red(msg));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }

    const inputStat = statSync(input);
    const isSingleFile = inputStat.isFile();

    // Validate single-file extension
    if (isSingleFile) {
      const ext = extname(input).toLowerCase();
      if (!(SUPPORTED_EXTENSIONS as readonly string[]).includes(ext)) {
        const msg = `Unsupported file format '${ext}'.\nSupported formats: ${SUPPORTED_FORMATS_DISPLAY}`;
        if (jsonMode) {
          console.log(JSON.stringify({ error: "unsupported_format", message: msg }));
        } else {
          console.error(pc.red(msg));
        }
        process.exit(ExitCode.CONFIG_ERROR);
      }
    }

    // Resolve output folder
    const outputFolder = output
      ? output
      : (settings.transcribe.outputDir || undefined)
        ?? (isSingleFile
          ? dirname(input)
          : null);

    if (!outputFolder) {
      const msg = "Output folder is required when transcribing a directory.\n"
        + pc.gray("Usage: media-transcriber transcribe <folder> <output>");
      if (jsonMode) {
        console.log(JSON.stringify({ error: "missing_output", message: "Output folder is required when transcribing a directory." }));
      } else {
        console.error(pc.red(msg));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }

    // Build config
    const inputFolder = isSingleFile ? dirname(input) : input;
    const outputFormats = effective(command, "format", opts.format ?? ["txt", "srt"], settings.transcribe.formats, ["txt", "srt"]);

    if (opts.model && opts.preset) {
      const msg = "Use either --model or --preset, not both.";
      if (jsonMode) {
        console.log(JSON.stringify({ error: "config_error", message: msg }));
      } else {
        console.error(pc.red(msg));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }
    // Resolve the enhancement engine (optional extra, off by default)
    let enhancerName: "none" | EnhancerId = "none";
    if (command.getOptionValueSource("enhance") === "cli" || command.getOptionValueSource("enhanceAudio") === "cli") {
      const requested = typeof opts.enhance === "string" ? opts.enhance.trim().toLowerCase() : "basic";
      if (!isEnhancerId(requested)) {
        const msg = `Unknown enhancement engine '${requested}'.\nAvailable engines: ${ENHANCER_IDS.join(", ")}\nRun 'media-transcriber doctor --enhancer <name>' to check enhancer availability.`;
        if (jsonMode) {
          console.log(JSON.stringify({ error: "config_error", message: `Unknown enhancement engine '${requested}'. Available: ${ENHANCER_IDS.join(", ")}` }));
        } else {
          console.error(pc.red(msg));
        }
        process.exit(ExitCode.CONFIG_ERROR);
      }
      enhancerName = requested;
    } else if (settings.transcribe.enhancer !== "none") {
      enhancerName = settings.transcribe.enhancer;
    }
    if (opts.enhanceAudio === true && typeof opts.enhance !== "string" && opts.enhance !== true) {
      console.error(pc.yellow("Note: --enhance-audio is deprecated; use --enhance [engine]"));
    }

    registerBuiltinBackends();
    const backendName = effective(command, "backend", opts.backend ?? "whisper-local", settings.transcribe.backend, "whisper-local");
    const backend = getBackend(backendName);

    if (!backend) {
      const available = listBackends().join(", ");
      const msg = `Unknown backend '${backendName}'.\nAvailable backends: ${available}\nRun 'media-transcriber doctor --all' to check backend availability.`;
      if (jsonMode) {
        console.log(JSON.stringify({ error: "config_error", message: `Unknown backend '${backendName}'. Available: ${available}` }));
      } else {
        console.error(pc.red(msg));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }

    const explicitModelPath = opts.modelPath ?? process.env[MODEL_PATH_ENV];
    const savedModel = command.getOptionValueSource("model") !== "cli" && settings.transcribe.model !== ""
      ? settings.transcribe.model
      : undefined;
    let selectedModel = opts.model
      ?? savedModel
      ?? (opts.preset ? modelForPreset(opts.preset, backend.name, backend.defaultModel) : backend.defaultModel);
    // A model file named without -m also names the model it holds.
    if (!opts.model && explicitModelPath) {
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
      if (jsonMode) {
        console.log(JSON.stringify({ error: "config_error", message: msg }));
      } else {
        console.error(pc.red(`Invalid configuration: ${msg}`));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }

    const modelError = validateBackendModel(backend, config.whisperModel);
    if (modelError) {
      if (jsonMode) {
        console.log(JSON.stringify({ error: "config_error", message: modelError }));
      } else {
        console.error(pc.red(modelError));
      }
      process.exit(ExitCode.CONFIG_ERROR);
    }

    // Deprecations surface as warnings, not failures: whisper-1 keeps working
    // until OpenAI shuts it down, and existing configs must not break early.
    const warnings: string[] = [];
    if (backend.name === "whisper-api" && config.whisperModel === "whisper-1") {
      warnings.push(
        "whisper-1 is deprecated by OpenAI and stops working on Feb 26, 2027. Migrate with: -m gpt-transcribe",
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
        const msg = `Unknown enhancer '${config.enhancer}'. Available enhancers: ${available}`;
        if (jsonMode) {
          console.log(JSON.stringify({ error: "config_error", message: msg }));
        } else {
          console.error(pc.red(msg));
        }
        process.exit(ExitCode.CONFIG_ERROR);
      }
      if (enhancer.requiresUpload && !config.allowUpload) {
        const msg =
          `Enhancer '${enhancer.displayName}' uploads audio to a remote service. ` +
          "Pass --allow-upload (or set MEDIA_TRANSCRIBER_ALLOW_UPLOAD=1) to consent.";
        if (jsonMode) {
          console.log(JSON.stringify({ error: "config_error", message: msg }));
        } else {
          console.error(pc.red(msg));
        }
        process.exit(ExitCode.CONFIG_ERROR);
      }
      enhancer.init(config);
      enhancerDisplay = enhancer;
      enhancerStatusPromise = enhancer.checkAvailability();
    }

    // Check FFmpeg
    const ffmpegStatus = await ffmpegStatusPromise;
    if (!ffmpegStatus.ffmpeg.available || !ffmpegStatus.ffprobe.available) {
      if (jsonMode) {
        console.log(JSON.stringify({ error: "missing_dependency", dependencies: ffmpegStatus, warnings }));
      } else {
        console.error(pc.red("\nFFmpeg is required but not installed."));
        if (!ffmpegStatus.ffmpeg.available && ffmpegStatus.ffmpeg.installHint) {
          console.error(pc.yellow(`  ${ffmpegStatus.ffmpeg.installHint}`));
        }
        if (!ffmpegStatus.ffprobe.available && ffmpegStatus.ffprobe.installHint) {
          console.error(pc.yellow(`  ${ffmpegStatus.ffprobe.installHint}`));
        }
        console.error(pc.gray(`\nRun 'media-transcriber setup ${config.backend}' for guided setup, or 'media-transcriber doctor' for detailed diagnostics.\n`));
      }
      process.exit(ExitCode.MISSING_DEPENDENCY);
    }

    // Check backend availability
    const backendStatus = await backendStatusPromise;
    if (!backendStatus.available) {
      if (jsonMode) {
        console.log(JSON.stringify({ error: "missing_dependency", backend: backendStatus, warnings }));
      } else {
        console.error(pc.red(`\nBackend '${backend.displayName}' is not available: ${backendStatus.error}`));
        if (backendStatus.installHint) {
          console.error(pc.yellow(`  ${backendStatus.installHint}`));
        }
        console.error(pc.gray(`\nRun 'media-transcriber setup ${config.backend}' for guided setup, or 'media-transcriber doctor --backend ${config.backend}' for detailed diagnostics.\n`));
      }
      process.exit(ExitCode.MISSING_DEPENDENCY);
    }

    // Check enhancer availability (when enhancement was requested)
    if (enhancerStatusPromise && enhancerDisplay) {
      const enhancerStatus = await enhancerStatusPromise;
      if (!enhancerStatus.available) {
        if (jsonMode) {
          console.log(JSON.stringify({ error: "missing_dependency", enhancer: enhancerStatus, warnings }));
        } else {
          console.error(pc.red(`\nEnhancer '${enhancerDisplay.displayName}' is not available: ${enhancerStatus.error}`));
          if (enhancerStatus.installHint) {
            console.error(pc.yellow(`  ${enhancerStatus.installHint}`));
          }
          console.error(pc.gray(`\nRun 'media-transcriber setup ${enhancerDisplay.name}' for guided setup, or 'media-transcriber doctor --enhancer ${enhancerDisplay.name}' for detailed diagnostics.\n`));
        }
        process.exit(ExitCode.MISSING_DEPENDENCY);
      }
      if (!jsonMode && enhancerDisplay.requiresUpload) {
        console.error(pc.yellow(`\nNote: enhancement will upload audio to ${enhancerDisplay.displayName}.`));
      }
    }
    let enhancerLabel = enhancerDisplay
      ? `${enhancerDisplay.displayName} (${config.enhanceProfile})`
      : undefined;

    // Backends that load a model file settle on one here: a download happens
    // once, up front, and the choice is reported before any transcription.
    let modelFile: ModelFileReport | undefined;
    if (backend.prepareModel) {
      try {
        const resolved = await backend.prepareModel(config.whisperModel, { scan: opts.noModelScan !== true });
        modelFile = {
          model: resolved.model.id,
          quant: resolved.quant,
          path: resolved.path,
          source: resolved.source,
          bytes: resolved.bytes,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (jsonMode) {
          console.log(JSON.stringify({ error: "missing_dependency", message, warnings }));
        } else {
          console.error(pc.red(`\nNo usable model file for '${config.whisperModel}': ${message}`));
          console.error(pc.gray("\nRun 'media-transcriber models scan' to see the model files on this machine.\n"));
        }
        process.exit(ExitCode.MISSING_DEPENDENCY);
      }
    }


    // --- Single file mode ---
    if (isSingleFile) {
      if (!jsonMode) {
        console.error(pc.green(`\n=== Configuration ===`));
        console.error(pc.gray(`  Backend:   ${backend.displayName}`));
        console.error(pc.gray(`  Model:     ${config.whisperModel}`));
        if (modelFile) {
          console.error(pc.gray(`  Model file: ${modelFile.path} (${modelFile.quant}, ${modelFile.source})`));
        }
        console.error(pc.gray(`  Device:    ${config.device}`));
        console.error(pc.gray(`  Input:     ${input}`));
        console.error(pc.gray(`  Output:    ${outputFolder}`));
        console.error(pc.gray(`  Formats:   ${outputFormats.join(", ")}`));
        if (enhancerLabel) {
          console.error(pc.gray(`  Enhance:   ${enhancerLabel}`));
        }
      }

      const startTime = Date.now();
      const onProgress = jsonMode ? createJsonProgress() : createSingleFileProgress();
      const result = await runSingleFile(input, config, backend, onProgress);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

      if (jsonMode) {
        console.log(formatJson({ backend: backend.name, files: [result], summary: { totalFiles: 1, successful: result.success ? 1 : 0, failed: result.success ? 0 : 1, elapsed: Date.now() - startTime }, ...(modelFile ? { modelFile } : {}), warnings }));
      } else if (result.success) {
        const outputs = [result.output.txt, result.output.srt].filter(Boolean).join(", ");
        console.error(pc.green(`\n✓ Transcription complete → ${outputs} (${elapsed}s)\n`));
      } else {
        console.error(pc.red(`\n✗ Transcription failed: ${result.error}\n`));
      }

      process.exit(result.success ? ExitCode.SUCCESS : ExitCode.GENERAL_ERROR);
    }

    // --- Batch mode ---

    // Check for input files
    const inputFiles = await findInputFiles(config.inputFolder);
    if (inputFiles.length === 0) {
      if (jsonMode) {
        console.log(JSON.stringify({
          error: "no_input_files",
          inputFolder: config.inputFolder,
          supportedFormats: SUPPORTED_EXTENSIONS,
          warnings,
        }));
      } else {
        console.error(pc.red(`No audio or video files found in '${config.inputFolder}'`));
        console.error(pc.yellow(`Supported formats: ${SUPPORTED_FORMATS_DISPLAY}`));
        console.error(pc.gray("\nRun 'media-transcriber doctor' to verify your setup.\n"));
      }
      process.exit(ExitCode.NO_INPUT_FILES);
    }

    // Display config
    if (!jsonMode) {
      console.error(pc.green("\n=== Configuration ==="));
      console.error(pc.gray(`  Backend:   ${backend.displayName}`));
      console.error(pc.gray(`  Model:     ${config.whisperModel}`));
      if (modelFile) {
        console.error(pc.gray(`  Model file: ${modelFile.path} (${modelFile.quant}, ${modelFile.source})`));
      }
      console.error(pc.gray(`  Device:    ${config.device}`));
      console.error(pc.gray(`  Input:     ${config.inputFolder}`));
      console.error(pc.gray(`  Output:    ${config.outputFolder}`));
      console.error(pc.gray(`  Formats:   ${outputFormats.join(", ")}`));
      if (enhancerLabel) {
        console.error(pc.gray(`  Enhance:   ${enhancerLabel}`));
      }
      console.error(pc.gray(`  Split at:  ${config.maxDurationSeconds}s`));
      console.error("");
    }

    // Run pipeline
    const onProgress = jsonMode ? createJsonProgress() : createHumanProgress();
    const result = await runPipeline(config, backend, onProgress);

    // Output results
    if (jsonMode) {
      console.log(formatJson({ backend: backend.name, ...result, ...(modelFile ? { modelFile } : {}), warnings }));
    } else {
      console.error(formatHuman(result));
    }

    // Exit code
    if (result.summary.failed === 0) {
      process.exit(ExitCode.SUCCESS);
    } else if (result.summary.successful > 0) {
      process.exit(ExitCode.PARTIAL_SUCCESS);
    } else {
      process.exit(ExitCode.GENERAL_ERROR);
    }
  });
