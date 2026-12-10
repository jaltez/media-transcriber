import { Command } from "commander";
import { execa } from "execa";
import pc from "picocolors";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getBackend,
  listBackends,
  registerBuiltinBackends,
} from "../../backends/registry.js";
import type { TranscriptionBackend } from "../../backends/types.js";
import { configSchema, defaultConfig } from "../../config/schema.js";
import { checkCommand } from "../../deps/checker.js";
import { invalidateProbeCache } from "../../deps/cache.js";
import { checkFfmpeg, resetFfmpegCheck } from "../../deps/ffmpeg.js";
import {
  discoverLocalWhisper,
  findPythonCommand,
} from "../../deps/whisper.js";
import { discoverDeepFilterNet } from "../../deps/deepfilternet.js";
import { discoverParakeet } from "../../deps/parakeet.js";
import { discoverFasterWhisper } from "../../deps/faster-whisper.js";
import { discoverWhisperCpp, WHISPERCPP_COMMAND_ENV } from "../../deps/whisper-cpp.js";
import {
  discoverGranite,
  discoverVoxtral,
  GRANITE_UV_PACKAGES,
  VOXTRAL_UV_PACKAGES,
} from "../../deps/speech-lm.js";
import {
  discoverTranscribeCpp,
  transcribeCppPackages,
  TRANSCRIBE_CPP_VERSION,
} from "../../deps/transcribe-cpp.js";
import { describeModelResolution } from "../model-status.js";
import {
  getEnhancer,
  listEnhancers,
  registerBuiltinEnhancers,
} from "../../enhancers/registry.js";
import type { AudioEnhancer } from "../../enhancers/types.js";
import { ExitCode } from "../../types/index.js";

interface InstallOption {
  id: string;
  label: string;
  command: string;
  args: string[];
  display: string;
  availabilityCommand: string;
  availabilityArgs?: string[];
  /** Optional second command to run after this one succeeds (e.g. pipx inject) */
  followUp?: InstallOption;
}

export const setupCommand = new Command("setup")
  .description("Guided setup for dependencies and backend readiness")
  .argument("[backend]", "Backend or enhancer to set up: whisper-local, faster-whisper, whisper-cpp, parakeet, granite, voxtral, transcribe-cpp, whisper-api, deepfilternet, unise", defaultConfig.backend)
  .action(async (name: string) => {
    registerBuiltinBackends();
    registerBuiltinEnhancers();

    const enhancerName = name.trim().toLowerCase();
    const enhancer = getEnhancer(enhancerName);
    if (enhancer) {
      process.exit(await runEnhancerSetup(enhancer));
    }

    const backend = getBackend(name);
    if (!backend) {
      console.error(pc.red(`Unknown backend or enhancer '${name}'.`));
      console.error(pc.gray(`Backends:   ${listBackends().join(", ")}`));
      console.error(pc.gray(`Enhancers:  ${listEnhancers().join(", ")}`));
      process.exit(ExitCode.CONFIG_ERROR);
    }

    console.log(pc.bold(`\nMedia Transcriber Setup: ${backend.displayName}\n`));

    await setupFfmpeg();

    if (backend.name === "whisper-local") {
      await setupLocalWhisper();
    } else if (backend.name === "faster-whisper") {
      await setupFasterWhisper();
    } else if (backend.name === "whisper-cpp") {
      await setupWhisperCpp();
    } else if (backend.name === "parakeet") {
      await setupParakeet();
    } else if (backend.name === "granite") {
      await setupSpeechLm("granite");
    } else if (backend.name === "voxtral") {
      await setupSpeechLm("voxtral");
    } else if (backend.name === "transcribe-cpp") {
      await setupTranscribeCpp(backend);
    } else if (backend.name === "whisper-api") {
      await setupApiBackend(backend);
    } else {
      console.log(pc.yellow(`No guided setup flow is defined for '${backend.name}'.`));
    }

    const ready = await printFinalReadiness(backend);
    if (ready) {
      await maybeRunSmokeTest(backend);
    }

    process.exit(ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY);
  });

async function runEnhancerSetup(enhancer: AudioEnhancer): Promise<number> {
  console.log(pc.bold(`\nMedia Transcriber Setup: ${enhancer.displayName}${enhancer.experimental ? pc.yellow(" (experimental)") : ""}\n`));

  await setupFfmpeg();

  if (enhancer.name === "deepfilternet") {
    await setupDeepFilterNet();
  } else if (enhancer.name === "unise") {
    console.log("UniSE is a remote service: nothing to install locally.");
    console.log(pc.gray("It requires network access and per-run consent (--allow-upload)."));
  }

  enhancer.init(configSchema.parse({}));
  const status = await enhancer.checkAvailability();
  const ready = status.available;

  console.log("");
  if (ready) {
    console.log(pc.green(`Ready to enhance with '${enhancer.name}'${status.command ? pc.gray(` (${status.command})`) : ""}.`));
    await maybeRunEnhancerSmokeTest(enhancer);
  } else {
    console.log(pc.red(`Not ready: enhancer '${enhancer.displayName}' is not available.`));
    if (status.error) console.log(pc.red(`  ${status.error}`));
    if (status.installHint) console.log(pc.yellow(`  ${status.installHint}`));
    console.log(pc.gray(`Run 'media-transcriber doctor --enhancer ${enhancer.name}' for details.`));
  }
  console.log("");

  return ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY;
}

async function setupDeepFilterNet(): Promise<void> {
  const status = await discoverDeepFilterNet();
  if (status.available) {
    console.log(`${pc.green("✓")} DeepFilterNet is available${status.command ? pc.gray(` (${status.command})`) : ""}`);
    return;
  }

  if (status.error?.includes("torchaudio")) {
    console.log(pc.red(status.error));
  } else {
    console.log(pc.yellow("No usable DeepFilterNet installation was found."));
  }

  const options = await availableInstallOptions(await dfnInstallOptions());
  const selected = await chooseInstallOption(
    "Choose a DeepFilterNet install path",
    options,
    dfnManualCommands(),
  );
  if (selected) {
    await runInstall(selected);
    console.log(pc.gray("If your installer changed PATH, restart the terminal before retrying if discovery still fails."));
  }
}
async function maybeRunEnhancerSmokeTest(enhancer: AudioEnhancer): Promise<void> {
  if (enhancer.requiresUpload) {
    // The smoke test runs denoise without upload consent; remote engines
    // would refuse it, and setup offers no consent flag.
    return;
  }
  if (enhancer.name === "basic") {
    // Pure ffmpeg filter; the availability check already proved ffmpeg works.
    return;
  }

  // Prompts are interactive-only; lazy-loading keeps their ~45 ms import cost
  // off every CLI invocation (deliberate dynamic-import exception).
  const { confirm } = await import("@inquirer/prompts");
  const run = await confirm({
    message: "Run an optional smoke test? This may download the model on first use.",
    default: false,
  });
  if (!run) return;

  const workDir = await mkdtemp(join(tmpdir(), "media-transcriber-enhancer-"));
  try {
    const inputFile = join(workDir, "smoke.wav");
    await execa("ffmpeg", [
      "-f", "lavfi",
      "-i", "sine=frequency=440:duration=2",
      "-f", "lavfi",
      "-i", "anoisesrc=color=pink:duration=2",
      "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first",
      "-ar", "48000",
      "-c:a", "pcm_s16le",
      "-y", inputFile,
    ], { stdio: "ignore" });

    await enhancer.denoise({ inputFile, tempFolder: workDir, allowUpload: false });
    console.log(pc.green("Smoke test completed successfully."));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(pc.red(`Smoke test failed: ${message}`));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function setupFfmpeg(): Promise<void> {
  const status = await checkFfmpeg();
  if (status.ffmpeg.available && status.ffprobe.available) {
    console.log(`${pc.green("✓")} FFmpeg and ffprobe are available`);
    return;
  }

  console.log(pc.yellow("FFmpeg or ffprobe is missing."));
  const options = await availableInstallOptions(ffmpegInstallOptions());
  const selected = await chooseInstallOption(
    "Choose an FFmpeg install method",
    options,
    ffmpegManualCommands(),
  );
  if (selected) {
    await runInstall(selected);
  }
}

async function setupLocalWhisper(): Promise<void> {
  const status = await discoverLocalWhisper();
  if (status.available) {
    console.log(`${pc.green("✓")} Local Whisper is available${status.command ? pc.gray(` (${status.command})`) : ""}`);
    return;
  }

  console.log(pc.yellow("No usable local Whisper installation was found."));
  const options = await availableInstallOptions(await whisperInstallOptions());
  const selected = await chooseInstallOption(
    "Choose a local Whisper install path",
    options,
    whisperManualCommands(),
  );
  if (selected) {
    await runInstall(selected);
    console.log(pc.gray("If your installer changed PATH, restart the terminal before retrying if discovery still fails."));
  }
}

async function setupParakeet(): Promise<void> {
  const status = await discoverParakeet();
  if (status.available) {
    console.log(`${pc.green("✓")} NVIDIA NeMo is available${status.version ? pc.gray(` (${status.version})`) : ""}${status.command ? pc.gray(` via ${status.command}`) : ""}`);
    console.log(pc.gray("Model weights (~1.2 GB) download automatically on the first transcription."));
    return;
  }

  console.log(pc.yellow("No usable NVIDIA NeMo installation was found."));
  const options = await availableInstallOptions(await parakeetInstallOptions());
  const selected = await chooseInstallOption(
    "Choose a Parakeet runtime path",
    options,
    parakeetManualCommands(),
  );
  if (selected) {
    await runInstall(selected);
    console.log(pc.gray("Model weights (~1.2 GB) download automatically on the first transcription."));
  }
}

async function parakeetInstallOptions(): Promise<InstallOption[]> {
  const options: InstallOption[] = [
    {
      id: "uv-env",
      label: "Use a uv-managed NeMo environment (recommended; no global install)",
      command: "uv",
      args: [
        "run", "--no-project",
        "--with", "nemo-toolkit[asr]",
        "python", "-c", "import nemo.collections.asr",
      ],
      display: 'uv run --no-project --with "nemo-toolkit[asr]" python -c "import nemo.collections.asr"',
      availabilityCommand: "uv",
    },
  ];

  const python = await findPythonCommand();
  if (python) {
    options.push({
      id: "pip",
      label: "Install NVIDIA NeMo in the active Python (large download)",
      command: python.command,
      args: [...python.args, "-m", "pip", "install", "-U", "nemo-toolkit[asr]"],
      display: `${python.display} -m pip install -U "nemo-toolkit[asr]"`,
      availabilityCommand: python.command,
      availabilityArgs: [...python.args, "--version"],
    });
  }

  return options;
}

function parakeetManualCommands(): string[] {
  return [
    'uv run --no-project --with "nemo-toolkit[asr]" python -c "import nemo.collections.asr"',
    'python -m pip install -U "nemo-toolkit[asr]"',
    "# Requires ffmpeg on PATH (already checked above) and ~1.2 GB of model",
    "# weights per model, downloaded automatically on first use.",
  ];
}

async function setupFasterWhisper(): Promise<void> {
  const status = await discoverFasterWhisper();
  if (status.available) {
    console.log(`${pc.green("✓")} faster-whisper is available${status.version ? pc.gray(` (${status.version})`) : ""}${status.command ? pc.gray(` via ${status.command}`) : ""}`);
    console.log(pc.gray("Whisper turbo weights (~1.6 GB) download automatically on the first transcription."));
    return;
  }

  console.log(pc.yellow("No usable faster-whisper installation was found."));
  const options = await availableInstallOptions(await fasterWhisperInstallOptions());
  const selected = await chooseInstallOption(
    "Choose a Faster-Whisper runtime path",
    options,
    fasterWhisperManualCommands(),
  );
  if (selected) {
    await runInstall(selected);
    console.log(pc.gray("Whisper turbo weights (~1.6 GB) download automatically on the first transcription."));
  }
}

async function fasterWhisperInstallOptions(): Promise<InstallOption[]> {
  const options: InstallOption[] = [
    {
      id: "uv-env",
      label: "Use a uv-managed faster-whisper environment (recommended; no global install)",
      command: "uv",
      args: [
        "run", "--no-project",
        "--with", "faster-whisper",
        "python", "-c", "import faster_whisper",
      ],
      display: 'uv run --no-project --with faster-whisper python -c "import faster_whisper"',
      availabilityCommand: "uv",
    },
  ];

  const python = await findPythonCommand();
  if (python) {
    options.push({
      id: "pip",
      label: "Install faster-whisper in the active Python",
      command: python.command,
      args: [...python.args, "-m", "pip", "install", "-U", "faster-whisper"],
      display: `${python.display} -m pip install -U faster-whisper`,
      availabilityCommand: python.command,
      availabilityArgs: [...python.args, "--version"],
    });
  }

  return options;
}

function fasterWhisperManualCommands(): string[] {
  return [
    'uv run --no-project --with faster-whisper python -c "import faster_whisper"',
    "python -m pip install -U faster-whisper",
    "# Requires ffmpeg on PATH (already checked above). Whisper turbo weights",
    "# (~1.6 GB) download automatically on first use.",
  ];
}

async function setupWhisperCpp(): Promise<void> {
  const status = await discoverWhisperCpp();
  if (status.available) {
    console.log(`${pc.green("✓")} whisper.cpp CLI is available${status.command ? pc.gray(` (${status.command})`) : ""}`);
    console.log(pc.gray("ggml weights download automatically on the first transcription (~574 MB for turbo)."));
    return;
  }

  console.log(pc.yellow("No whisper.cpp CLI was found."));
  printManualCommands(whisperCppManualCommands());
}

function whisperCppManualCommands(): string[] {
  return [
    "brew install whisper-cpp                    # macOS",
    "conda install -c conda-forge whispercpp     # conda",
    "# Build from source: https://github.com/ggml-org/whisper.cpp",
    `export ${WHISPERCPP_COMMAND_ENV}="/path/to/whisper-cli"`,
    "# ggml weights download automatically on first use (~574 MB for turbo).",
  ];
}

async function setupTranscribeCpp(backend: TranscriptionBackend): Promise<void> {
  const status = await discoverTranscribeCpp("auto");
  if (status.available) {
    console.log(`${pc.green("✓")} transcribe.cpp runtime is available${status.version ? pc.gray(` (${status.version})`) : ""}${status.command ? pc.gray(` via ${status.command}`) : ""}`);
  } else {
    console.log(pc.yellow("No usable transcribe.cpp runtime was found."));
    const options = await availableInstallOptions(await transcribeCppInstallOptions());
    const selected = await chooseInstallOption(
      "Choose a transcribe.cpp runtime path",
      options,
      transcribeCppManualCommands(),
    );
    if (selected) {
      await runInstall(selected);
      console.log(pc.gray("If your installer changed PATH, restart the terminal before retrying if discovery still fails."));
    }
  }

  // Where each model would come from on this machine, before anything is fetched.
  for (const model of (await backend.checkModels?.()) ?? []) {
    const text = describeModelResolution(model);
    console.log(`  ${model.model.id}: ${model.status === "error" ? pc.red(text) : pc.gray(text)}`);
  }
}

async function transcribeCppInstallOptions(): Promise<InstallOption[]> {
  const packages = transcribeCppPackages(false);
  const uvArgs = ["run", "--no-project", ...packages.flatMap((pkg) => ["--with", pkg])];
  const options: InstallOption[] = [
    {
      id: "uv-env",
      label: "Use a uv-managed environment (recommended; no global install)",
      command: "uv",
      args: [...uvArgs, "python", "-c", "import transcribe_cpp"],
      display: `uv ${uvArgs.join(" ")} python -c "import transcribe_cpp"`,
      availabilityCommand: "uv",
    },
  ];

  const python = await findPythonCommand();
  if (python) {
    options.push({
      id: "pip",
      label: "Install transcribe-cpp in the active Python",
      command: python.command,
      args: [...python.args, "-m", "pip", "install", `transcribe-cpp==${TRANSCRIBE_CPP_VERSION}`, "numpy"],
      display: `${python.display} -m pip install "transcribe-cpp==${TRANSCRIBE_CPP_VERSION}" numpy`,
      availabilityCommand: python.command,
      availabilityArgs: [...python.args, "--version"],
    });
  }

  return options;
}

function transcribeCppManualCommands(): string[] {
  const packages = transcribeCppPackages(false);
  return [
    `uv ${["run", "--no-project", ...packages.flatMap((pkg) => ["--with", pkg])].join(" ")} python -c "import transcribe_cpp"`,
    `python -m pip install "transcribe-cpp==${TRANSCRIBE_CPP_VERSION}" numpy`,
    "# uv is recommended: on NVIDIA GPUs the uv environment also gets the CUDA build.",
    "# Model files (GGUF) are reused from other apps when present; otherwise they",
    "# download on first use (~2.2 GB for Cohere Transcribe 2.0 Q8_0).",
  ];
}

interface SpeechLmSetup {
  display: string;
  probeImport: string;
  uvPackages: string[];
  modelNote: string;
}

const SPEECH_LM_SETUPS: Record<"granite" | "voxtral", SpeechLmSetup> = {
  granite: {
    display: "IBM Granite Speech",
    probeImport: "import transformers, torchaudio",
    uvPackages: [...GRANITE_UV_PACKAGES],
    modelNote: "Granite Speech weights (~4 GB) download automatically on the first transcription.",
  },
  voxtral: {
    display: "Mistral Voxtral",
    probeImport: "import transformers, mistral_common",
    uvPackages: [...VOXTRAL_UV_PACKAGES],
    modelNote: "Voxtral weights (~7 GB) download automatically on the first transcription.",
  },
};

async function setupSpeechLm(name: "granite" | "voxtral"): Promise<void> {
  const setup = SPEECH_LM_SETUPS[name];
  const status = name === "granite" ? await discoverGranite() : await discoverVoxtral();
  if (status.available) {
    console.log(`${pc.green("✓")} ${setup.display} runtime is available${status.version ? pc.gray(` (${status.version})`) : ""}${status.command ? pc.gray(` via ${status.command}`) : ""}`);
    console.log(pc.gray(setup.modelNote));
    return;
  }

  console.log(pc.yellow(`No usable ${setup.display} runtime was found.`));
  const options = await availableInstallOptions(await speechLmInstallOptions(setup));
  const selected = await chooseInstallOption(
    `Choose a ${setup.display} runtime path`,
    options,
    speechLmManualCommands(setup),
  );
  if (selected) {
    await runInstall(selected);
    console.log(pc.gray(setup.modelNote));
  }
}

async function speechLmInstallOptions(setup: SpeechLmSetup): Promise<InstallOption[]> {
  const uvArgs = setup.uvPackages.flatMap((pkg) => ["--with", pkg]);
  const options: InstallOption[] = [
    {
      id: "uv-env",
      label: "Use a uv-managed environment (recommended; no global install)",
      command: "uv",
      args: [
        "run", "--no-project",
        ...uvArgs,
        "python", "-c", setup.probeImport,
      ],
      display: `uv run --no-project ${setup.uvPackages.map((pkg) => `--with "${pkg}"`).join(" ")} python -c "${setup.probeImport}"`,
      availabilityCommand: "uv",
    },
  ];

  const python = await findPythonCommand();
  if (python) {
    options.push({
      id: "pip",
      label: "Install into the active Python (large download)",
      command: python.command,
      args: [...python.args, "-m", "pip", "install", "-U", ...setup.uvPackages],
      display: `${python.display} -m pip install -U ${setup.uvPackages.map((pkg) => `"${pkg}"`).join(" ")}`,
      availabilityCommand: python.command,
      availabilityArgs: [...python.args, "--version"],
    });
  }

  return options;
}

function speechLmManualCommands(setup: SpeechLmSetup): string[] {
  return [
    `uv run --no-project ${setup.uvPackages.map((pkg) => `--with "${pkg}"`).join(" ")} python -c "${setup.probeImport}"`,
    `python -m pip install -U ${setup.uvPackages.map((pkg) => `"${pkg}"`).join(" ")}`,
    "# Requires ffmpeg on PATH (already checked above).",
    `# ${setup.modelNote}`,
  ];
}

async function setupApiBackend(backend: TranscriptionBackend): Promise<void> {
  const config = configSchema.parse({
    backend: backend.name,
    whisperModel: backend.defaultModel,
  });
  backend.init(config);
  const status = await backend.checkAvailability();
  if (status.available) {
    console.log(`${pc.green("✓")} OPENAI_API_KEY is visible to this process`);
    return;
  }

  console.log(pc.yellow("OpenAI API key is not configured."));
  console.log(pc.gray("Use one of these approaches; setup will not store your key:"));
  if (process.platform === "win32") {
    console.log(pc.gray("  PowerShell session: $env:OPENAI_API_KEY=\"sk-...\""));
    console.log(pc.gray("  User env var:      [Environment]::SetEnvironmentVariable(\"OPENAI_API_KEY\", \"sk-...\", \"User\")"));
  } else {
    console.log(pc.gray("  Current shell: export OPENAI_API_KEY=\"sk-...\""));
    console.log(pc.gray("  One run:       media-transcriber transcribe input.mp3 -b whisper-api --api-key sk-..."));
  }
}

async function printFinalReadiness(backend: TranscriptionBackend): Promise<boolean> {
  const ffmpeg = await checkFfmpeg();
  const config = configSchema.parse({
    backend: backend.name,
    whisperModel: backend.defaultModel,
  });
  backend.init(config);
  const backendStatus = await backend.checkAvailability();
  const ready = ffmpeg.ffmpeg.available && ffmpeg.ffprobe.available && backendStatus.available;

  console.log("");
  if (ready) {
    console.log(pc.green(`Ready to transcribe with '${backend.name}'.`));
  } else {
    console.log(pc.red(`Not ready for '${backend.name}' yet.`));
    if (!ffmpeg.ffmpeg.available) console.log(pc.red("  - ffmpeg is missing"));
    if (!ffmpeg.ffprobe.available) console.log(pc.red("  - ffprobe is missing"));
    if (!backendStatus.available) console.log(pc.red(`  - ${backend.displayName}: ${backendStatus.error ?? "not available"}`));
    console.log(pc.gray(`Run 'media-transcriber doctor --backend ${backend.name}' for details.`));
  }
  console.log("");

  return ready;
}

async function maybeRunSmokeTest(backend: TranscriptionBackend): Promise<void> {
  const { confirm } = await import("@inquirer/prompts");
  const smokeTestNote: Record<string, string> = {
    "whisper-api": "This makes a tiny API transcription request.",
    parakeet: "First use downloads the NeMo environment and Parakeet model weights (~1.2 GB).",
    "faster-whisper": "First use builds the uv environment and downloads Whisper turbo weights (~1.6 GB).",
    "whisper-cpp": "First use downloads quantized ggml weights (~574 MB).",
    granite: "First use downloads the Granite runtime and model weights (~4 GB).",
    voxtral: "First use downloads the Voxtral runtime and model weights (~7 GB).",
    "transcribe-cpp": "First use downloads the model (~2.2 GB for Cohere Transcribe 2.0) unless a local copy is found.",
  };
  const run = await confirm({
    message: `Run an optional smoke test? ${smokeTestNote[backend.name] ?? "This may download the selected Whisper model."}`,
    default: false,
  });

  if (!run) return;

  const workDir = await mkdtemp(join(tmpdir(), "media-transcriber-setup-"));
  try {
    const inputFile = join(workDir, "smoke.mp3");
    await execa("ffmpeg", [
      "-f", "lavfi",
      "-i", "sine=frequency=1000:duration=1",
      "-ac", "1",
      "-ar", "16000",
      "-q:a", "9",
      "-y", inputFile,
    ], { stdio: "ignore" });

    const outputDir = join(workDir, "out");
    const config = configSchema.parse({
      inputFolder: workDir,
      outputFolder: outputDir,
      tempFolder: join(workDir, "temp"),
      backend: backend.name,
      whisperModel: backend.defaultModel,
      device: "auto",
      outputFormats: ["txt"],
    });
    backend.init(config);
    await backend.transcribe({
      inputFile,
      model: config.whisperModel,
      device: config.device,
      outputDir,
      outputFormats: config.outputFormats,
    });
    console.log(pc.green("Smoke test completed successfully."));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(pc.red(`Smoke test failed: ${message}`));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function chooseInstallOption(
  message: string,
  options: InstallOption[],
  manualCommands: string[],
): Promise<InstallOption | null> {
  const { confirm, select } = await import("@inquirer/prompts");
  if (options.length === 0) {
    printManualCommands(manualCommands);
    return null;
  }

  if (options.length === 1) {
    const option = options[0]!;
    const shouldRun = await confirm({
      message: `Run '${option.display}'?`,
      default: false,
    });
    if (!shouldRun) {
      printManualCommands(manualCommands);
      return null;
    }
    return option;
  }

  const choice = await select({
    message,
    choices: [
      ...options.map((option) => ({
        name: option.label,
        value: option.id,
        description: option.display,
      })),
      {
        name: "Print commands only",
        value: "manual",
        description: "Do not run an installer from setup",
      },
    ],
  });

  if (choice === "manual") {
    printManualCommands(manualCommands);
    return null;
  }

  const option = options.find((candidate) => candidate.id === choice) ?? null;
  if (!option) return null;

  const shouldRun = await confirm({
    message: `Run '${option.display}'?`,
    default: false,
  });

  if (!shouldRun) {
    printManualCommands(manualCommands);
    return null;
  }

  return option;
}

async function runInstall(option: InstallOption): Promise<void> {
  try {
    await execa(option.command, option.args, { stdio: "inherit" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(pc.red(`Installer failed: ${message}`));
    return;
  }

  // Discovery results cached before the install are now stale (e.g. a
  // negative whisper probe); drop them so the readiness check below and the
  // next doctor/transcribe run see the freshly installed tool. The in-process
  // ffmpeg memo must be reset too, or setup reports a stale "not ready".
  await invalidateProbeCache();
  resetFfmpegCheck();

  if (!option.followUp) return;
  try {
    await execa(option.followUp.command, option.followUp.args, { stdio: "inherit" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(pc.red(`Install succeeded, but the follow-up failed: ${message}`));
    console.log(pc.yellow(`Rerun: ${option.followUp.display}`));
  }
}

async function availableInstallOptions(options: InstallOption[]): Promise<InstallOption[]> {
  const statuses = await Promise.all(
    options.map((option) => checkCommand(option.availabilityCommand, option.availabilityArgs ?? ["--version"])),
  );
  return options.filter((_, index) => statuses[index]!.available);
}

function ffmpegInstallOptions(): InstallOption[] {
  if (process.platform === "win32") {
    return [
      {
        id: "winget",
        label: "Install FFmpeg with winget",
        command: "winget",
        args: ["install", "--id", "Gyan.FFmpeg", "-e"],
        display: "winget install --id Gyan.FFmpeg -e",
        availabilityCommand: "winget",
      },
      {
        id: "scoop",
        label: "Install FFmpeg with Scoop",
        command: "scoop",
        args: ["install", "ffmpeg"],
        display: "scoop install ffmpeg",
        availabilityCommand: "scoop",
      },
    ];
  }

  if (process.platform === "darwin") {
    return [{
      id: "brew",
      label: "Install FFmpeg with Homebrew",
      command: "brew",
      args: ["install", "ffmpeg"],
      display: "brew install ffmpeg",
      availabilityCommand: "brew",
    }];
  }

  return [
    {
      id: "apt",
      label: "Install FFmpeg with apt",
      command: "sudo",
      args: ["apt", "install", "-y", "ffmpeg"],
      display: "sudo apt install -y ffmpeg",
      availabilityCommand: "apt",
    },
    {
      id: "dnf",
      label: "Install FFmpeg with dnf",
      command: "sudo",
      args: ["dnf", "install", "-y", "ffmpeg"],
      display: "sudo dnf install -y ffmpeg",
      availabilityCommand: "dnf",
    },
    {
      id: "pacman",
      label: "Install FFmpeg with pacman",
      command: "sudo",
      args: ["pacman", "-S", "--noconfirm", "ffmpeg"],
      display: "sudo pacman -S --noconfirm ffmpeg",
      availabilityCommand: "pacman",
    },
  ];
}

async function dfnInstallOptions(): Promise<InstallOption[]> {
  const options: InstallOption[] = [
    {
      id: "uv-tool",
      label: "Install deepfilternet with uv tool (recommended)",
      command: "uv",
      args: ["tool", "install", "deepfilternet", "--with", "torch", "--with", "torchaudio<2.9"],
      display: 'uv tool install deepfilternet --with torch --with "torchaudio<2.9"',
      availabilityCommand: "uv",
    },
    {
      id: "pipx",
      label: "Install deepfilternet with pipx",
      command: "pipx",
      args: ["install", "deepfilternet"],
      display: "pipx install deepfilternet && pipx inject deepfilternet torch \"torchaudio<2.9\"",
      availabilityCommand: "pipx",
      followUp: {
        id: "pipx-inject",
        label: "Inject torch and torchaudio into the pipx environment",
        command: "pipx",
        args: ["inject", "deepfilternet", "torch", "torchaudio<2.9"],
        display: "pipx inject deepfilternet torch \"torchaudio<2.9\"",
        availabilityCommand: "pipx",
      },
    },
  ];

  const python = await findPythonCommand();
  if (python) {
    options.push({
      id: "pip",
      label: "Install deepfilternet in active Python",
      command: python.command,
      args: [...python.args, "-m", "pip", "install", "-U", "deepfilternet", "torch", "torchaudio<2.9"],
      display: `${python.display} -m pip install -U deepfilternet torch "torchaudio<2.9"`,
      availabilityCommand: python.command,
      availabilityArgs: [...python.args, "--version"],
    });
  }

  return options;
}

function dfnManualCommands(): string[] {
  return [
    'uv tool install deepfilternet --with torch --with "torchaudio<2.9"',
    'pipx install deepfilternet && pipx inject deepfilternet torch "torchaudio<2.9"',
    'python -m pip install -U deepfilternet torch "torchaudio<2.9"',
    "# No-Python alternative: download the precompiled Rust binary from",
    "# https://github.com/Rikorose/DeepFilterNet/releases (embeds DeepFilterNet2,",
    "# no --dfn-atten support) and put it on your PATH as 'deep-filter'",
  ];
}

async function whisperInstallOptions(): Promise<InstallOption[]> {
  const options: InstallOption[] = [
    {
      id: "uv-tool",
      label: "Install openai-whisper with uv tool",
      command: "uv",
      args: ["tool", "install", "openai-whisper"],
      display: "uv tool install openai-whisper",
      availabilityCommand: "uv",
    },
    {
      id: "pipx",
      label: "Install openai-whisper with pipx",
      command: "pipx",
      args: ["install", "openai-whisper"],
      display: "pipx install openai-whisper",
      availabilityCommand: "pipx",
    },
  ];

  const python = await findPythonCommand();
  if (python) {
    options.push({
      id: "pip",
      label: "Install openai-whisper in active Python",
      command: python.command,
      args: [...python.args, "-m", "pip", "install", "-U", "openai-whisper"],
      display: `${python.display} -m pip install -U openai-whisper`,
      availabilityCommand: python.command,
      availabilityArgs: [...python.args, "--version"],
    });
  }

  return options;
}

function ffmpegManualCommands(): string[] {
  if (process.platform === "win32") {
    return ["winget install --id Gyan.FFmpeg -e", "scoop install ffmpeg"];
  }
  if (process.platform === "darwin") {
    return ["brew install ffmpeg"];
  }
  return ["sudo apt install ffmpeg", "sudo dnf install ffmpeg", "sudo pacman -S ffmpeg"];
}

function whisperManualCommands(): string[] {
  return [
    "uv tool install openai-whisper",
    "pipx install openai-whisper",
    "python -m pip install -U openai-whisper",
  ];
}

function printManualCommands(commands: string[]): void {
  console.log(pc.gray("Run one of these commands, then rerun setup or doctor:"));
  for (const command of commands) {
    console.log(pc.gray(`  ${command}`));
  }
}