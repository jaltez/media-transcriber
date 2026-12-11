import { execa } from "execa";
import type { ModelResolution } from "../models/resolve.js";
import {
  getBackend,
  registerBuiltinBackends,
} from "../backends/registry.js";
import type { TranscriptionBackend } from "../backends/types.js";
import { configSchema } from "../config/schema.js";
import { checkCommand } from "../deps/checker.js";
import { invalidateProbeCache } from "../deps/cache.js";
import { checkFfmpeg, resetFfmpegCheck } from "../deps/ffmpeg.js";
import { discoverLocalWhisper, findPythonCommand } from "../deps/whisper.js";
import { discoverDeepFilterNet } from "../deps/deepfilternet.js";
import { discoverParakeet } from "../deps/parakeet.js";
import { discoverFasterWhisper } from "../deps/faster-whisper.js";
import { discoverWhisperCpp, WHISPERCPP_COMMAND_ENV } from "../deps/whisper-cpp.js";
import {
  discoverGranite,
  discoverVoxtral,
  GRANITE_UV_PACKAGES,
  VOXTRAL_UV_PACKAGES,
} from "../deps/speech-lm.js";
import {
  discoverTranscribeCpp,
  hasNvidiaGpu,
  transcribeCppPackages,
  TRANSCRIBE_CPP_VERSION,
} from "../deps/transcribe-cpp.js";
import {
  getEnhancer,
  registerBuiltinEnhancers,
} from "../enhancers/registry.js";
import type { DependencyStatus } from "../types/index.js";

export interface InstallOption {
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

export class UnknownSetupTargetError extends Error {}

export interface InstallChoice {
  id: string;
  group: "ffmpeg" | "tool";
  label: string;
  display: string;
  needsTerminal: boolean;
}

export interface SetupPart {
  ready: boolean;
  missing?: Array<"ffmpeg" | "ffprobe">;
  status: DependencyStatus;
  options: InstallOption[];
  manualCommands: string[];
  note?: string;
  info?: string[];
}

export interface SetupPlan {
  target: { kind: "backend" | "enhancer" | "dependency"; name: string; displayName: string; experimental: boolean };
  ffmpeg: SetupPart;
  tool: SetupPart;
  models?: ModelResolution[];
  ready: boolean;
}

const PATH_NOTE = "If your installer changed PATH, restart the terminal before retrying if discovery still fails.";

export interface BackendAvailabilityHint {
  name: string;
  available: boolean;
}

export interface BackendRecommendation {
  backend: string;
  reason: string;
  ranked: Array<{ name: string; reason: string }>;
}

export interface RecommendEnvironment {
  platform?: NodeJS.Platform;
  arch?: string;
  hasNvidia?: boolean;
  hasUv?: boolean;
  hasBrew?: boolean;
}

const PREFERRED_READY_LOCAL_BACKENDS = [
  "transcribe-cpp",
  "faster-whisper",
  "whisper-cpp",
  "parakeet",
  "whisper-local",
  "granite",
  "voxtral",
] as const;

/**
 * Recommend the best transcription backend for this machine, preferring an
 * already-ready local engine (modern/fast ones first) and otherwise ranking by
 * hardware and available package managers.
 */
export async function recommendBackend(
  backends?: BackendAvailabilityHint[],
  env?: RecommendEnvironment,
): Promise<BackendRecommendation> {
  const platform = env?.platform ?? process.platform;
  const [hasNvidia, hasUv, hasBrew] = await Promise.all([
    env?.hasNvidia !== undefined ? Promise.resolve(env.hasNvidia) : hasNvidiaGpu(),
    env?.hasUv !== undefined ? Promise.resolve(env.hasUv) : checkCommand("uv", ["--version"]).then((s) => s.available),
    env?.hasBrew !== undefined
      ? Promise.resolve(env.hasBrew)
      : platform === "darwin"
        ? checkCommand("brew", ["--version"]).then((s) => s.available)
        : Promise.resolve(false),
  ]);

  const ranked: Array<{ name: string; reason: string }> = [];
  const seen = new Set<string>();
  const add = (name: string, reason: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    ranked.push({ name, reason });
  };

  if (backends && backends.length > 0) {
    const readySet = new Set(backends.filter((b) => b.available).map((b) => b.name));
    for (const name of PREFERRED_READY_LOCAL_BACKENDS) {
      if (readySet.has(name)) {
        add(name, "Already installed and ready on this machine");
      }
    }
  }

  if (hasNvidia) {
    add("transcribe-cpp", "Fast native GGUF engine with NVIDIA CUDA acceleration (Cohere Transcribe 2 & Parakeet Ultra)");
    add("faster-whisper", "Fast CTranslate2 Whisper engine with CUDA support");
    add("parakeet", "NVIDIA NeMo Parakeet TDT, optimized for NVIDIA GPUs");
    add("whisper-local", "Standard OpenAI Whisper CLI (heavier PyTorch install)");
    add("whisper-api", "Cloud OpenAI API — zero local setup (requires OPENAI_API_KEY)");
  } else if (platform === "darwin") {
    if (hasBrew && !hasUv) {
      add("whisper-cpp", "Native whisper.cpp with Metal acceleration via Homebrew (no Python required)");
      add("transcribe-cpp", "Fast native GGUF engine (Cohere Transcribe 2 & Parakeet Ultra)");
    } else {
      add("transcribe-cpp", "Fast native GGUF engine (Cohere Transcribe 2 & Parakeet Ultra)");
      add("whisper-cpp", "Native whisper.cpp with Metal acceleration via Homebrew (no Python required)");
    }
    add("faster-whisper", "Fast CTranslate2 Whisper engine");
    add("whisper-local", "Standard OpenAI Whisper CLI (heavier PyTorch install)");
    add("whisper-api", "Cloud OpenAI API — zero local setup (requires OPENAI_API_KEY)");
  } else {
    add("transcribe-cpp", "Fast native GGUF engine (Cohere Transcribe 2 & Parakeet Ultra; lighter than PyTorch Whisper)");
    add("faster-whisper", "Fast CTranslate2 Whisper with INT8 CPU acceleration");
    add("whisper-cpp", "Native C++ whisper.cpp with quantized models (no Python)");
    add("whisper-local", "Standard OpenAI Whisper CLI (heavier PyTorch install)");
    add("whisper-api", "Cloud OpenAI API — zero local setup (requires OPENAI_API_KEY)");
  }

  const top = ranked[0]!;
  return { backend: top.name, reason: top.reason, ranked };
}

export async function availableInstallOptions(options: InstallOption[]): Promise<InstallOption[]> {
  const statuses = await Promise.all(
    options.map((option) => checkCommand(option.availabilityCommand, option.availabilityArgs ?? ["--version"])),
  );
  return options.filter((_, index) => statuses[index]!.available);
}

export function ffmpegInstallOptions(platform: NodeJS.Platform = process.platform): InstallOption[] {
  if (platform === "win32") {
    return [
      {
        id: "winget",
        label: "Install FFmpeg with winget",
        command: "winget",
        args: ["install", "--id", "Gyan.FFmpeg", "-e", "--accept-source-agreements", "--accept-package-agreements"],
        display: "winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements",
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

  if (platform === "darwin") {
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

function ffmpegManualCommands(): string[] {
  if (process.platform === "win32") {
    return ["winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements", "scoop install ffmpeg"];
  }
  if (process.platform === "darwin") {
    return ["brew install ffmpeg"];
  }
  return ["sudo apt install ffmpeg", "sudo dnf install ffmpeg", "sudo pacman -S ffmpeg"];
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

function whisperManualCommands(): string[] {
  return [
    "uv tool install openai-whisper",
    "pipx install openai-whisper",
    "python -m pip install -U openai-whisper",
  ];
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

function whisperCppManualCommands(): string[] {
  return [
    "brew install whisper-cpp                    # macOS",
    "conda install -c conda-forge whispercpp     # conda",
    "# Build from source: https://github.com/ggml-org/whisper.cpp",
    `export ${WHISPERCPP_COMMAND_ENV}="/path/to/whisper-cli"`,
    "# ggml weights download automatically on first use (~574 MB for turbo).",
  ];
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

export const SPEECH_LM_SETUPS: Record<"granite" | "voxtral", SpeechLmSetup> = {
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

function apiBackendInfo(): string[] {
  if (process.platform === "win32") {
    return [
      "Use one of these approaches; setup will not store your key:",
      '  PowerShell session: $env:OPENAI_API_KEY="sk-..."',
      '  User env var:      [Environment]::SetEnvironmentVariable("OPENAI_API_KEY", "sk-...", "User")',
    ];
  }
  return [
    "Use one of these approaches; setup will not store your key:",
    '  Current shell: export OPENAI_API_KEY="sk-..."',
    "  One run:       media-transcriber transcribe input.mp3 -b whisper-api --api-key sk-...",
  ];
}

/**
 * Everything the setup flow needs about one target, without any prompting:
 * probe statuses, runnable install options and manual commands. Used by the
 * interactive CLI flow and by `setup --json` / `setup --install`.
 */
export async function buildSetupPlan(name: string): Promise<SetupPlan> {
  registerBuiltinBackends();
  registerBuiltinEnhancers();

  const ffmpegStatus = await checkFfmpeg();
  const missing = [
    ffmpegStatus.ffmpeg.available ? null : "ffmpeg",
    ffmpegStatus.ffprobe.available ? null : "ffprobe",
  ].filter((entry): entry is "ffmpeg" | "ffprobe" => entry !== null);
  const ffmpegPart: SetupPart = {
    ready: ffmpegStatus.ffmpeg.available && ffmpegStatus.ffprobe.available,
    missing,
    status: ffmpegStatus.ffmpeg,
    options: await availableInstallOptions(ffmpegInstallOptions()),
    manualCommands: ffmpegManualCommands(),
  };

  const key = name.trim().toLowerCase();
  if (key === "ffmpeg") {
    const target = { kind: "dependency" as const, name: "ffmpeg", displayName: "FFmpeg", experimental: false };
    return {
      target,
      ffmpeg: ffmpegPart,
      tool: {
        ready: true,
        status: { available: true, name: "ffmpeg" },
        options: [],
        manualCommands: [],
      },
      ready: ffmpegPart.ready,
    };
  }

  const enhancer = getEnhancer(key);
  if (enhancer) {
    let tool: SetupPart;
    if (enhancer.name === "deepfilternet") {
      const status = await discoverDeepFilterNet();
      tool = {
        ready: status.available,
        status,
        options: await availableInstallOptions(await dfnInstallOptions()),
        manualCommands: dfnManualCommands(),
        note: PATH_NOTE,
      };
    } else if (enhancer.name === "unise") {
      enhancer.init(configSchema.parse({}));
      const status = await enhancer.checkAvailability();
      tool = {
        ready: status.available,
        status,
        options: [],
        manualCommands: [],
        info: [
          "UniSE is a remote service: nothing to install locally.",
          "It requires network access and per-run consent (--allow-upload).",
        ],
      };
    } else {
      enhancer.init(configSchema.parse({}));
      const status = await enhancer.checkAvailability();
      tool = { ready: status.available, status, options: [], manualCommands: [] };
    }
    return {
      target: { kind: "enhancer", name: enhancer.name, displayName: enhancer.displayName, experimental: enhancer.experimental === true },
      ffmpeg: ffmpegPart,
      tool,
      ready: ffmpegPart.ready && tool.ready,
    };
  }

  const backend = getBackend(name);
  if (backend) {
    const target = { kind: "backend" as const, name: backend.name, displayName: backend.displayName, experimental: false };
    const result = await buildBackendPart(backend);
    return {
      target,
      ffmpeg: ffmpegPart,
      tool: result.tool,
      ...(result.models ? { models: result.models } : {}),
      ready: ffmpegPart.ready && result.tool.ready,
    };
  }

  throw new UnknownSetupTargetError(name);
}

async function buildBackendPart(backend: TranscriptionBackend): Promise<{ tool: SetupPart; models?: ModelResolution[] }> {
  switch (backend.name) {
    case "whisper-local": {
      const status = await discoverLocalWhisper();
      return {
        tool: {
          ready: status.available,
          status,
          options: await availableInstallOptions(await whisperInstallOptions()),
          manualCommands: whisperManualCommands(),
          note: PATH_NOTE,
        },
      };
    }
    case "faster-whisper": {
      const status = await discoverFasterWhisper();
      return {
        tool: {
          ready: status.available,
          status,
          options: await availableInstallOptions(await fasterWhisperInstallOptions()),
          manualCommands: fasterWhisperManualCommands(),
          note: "Whisper turbo weights (~1.6 GB) download automatically on the first transcription.",
        },
      };
    }
    case "whisper-cpp": {
      const status = await discoverWhisperCpp();
      return {
        tool: {
          ready: status.available,
          status,
          options: [],
          manualCommands: whisperCppManualCommands(),
          note: "ggml weights download automatically on the first transcription (~574 MB for turbo).",
        },
      };
    }
    case "parakeet": {
      const status = await discoverParakeet();
      return {
        tool: {
          ready: status.available,
          status,
          options: await availableInstallOptions(await parakeetInstallOptions()),
          manualCommands: parakeetManualCommands(),
          note: "Model weights (~1.2 GB) download automatically on the first transcription.",
        },
      };
    }
    case "granite":
    case "voxtral": {
      const setup = SPEECH_LM_SETUPS[backend.name];
      const status = backend.name === "granite" ? await discoverGranite() : await discoverVoxtral();
      return {
        tool: {
          ready: status.available,
          status,
          options: await availableInstallOptions(await speechLmInstallOptions(setup)),
          manualCommands: speechLmManualCommands(setup),
          note: setup.modelNote,
        },
      };
    }
    case "transcribe-cpp": {
      const status = await discoverTranscribeCpp("auto");
      const models = (await backend.checkModels?.()) ?? [];
      return {
        tool: {
          ready: status.available,
          status,
          options: await availableInstallOptions(await transcribeCppInstallOptions()),
          manualCommands: transcribeCppManualCommands(),
          note: PATH_NOTE,
        },
        models,
      };
    }
    case "whisper-api": {
      backend.init(configSchema.parse({ backend: backend.name, whisperModel: backend.defaultModel }));
      const status = await backend.checkAvailability();
      return {
        tool: {
          ready: status.available,
          status,
          options: [],
          manualCommands: [],
          info: apiBackendInfo(),
        },
      };
    }
    default:
      throw new UnknownSetupTargetError(backend.name);
  }
}

export function formatAvailableDetails(version?: string, command?: string): string {
  const parts: string[] = [];
  if (version) parts.push(version);
  if (command) parts.push(version ? `via ${command}` : command);
  return parts.length > 0 ? ` (${parts.join(" ")})` : "";
}

export function toInstallChoice(option: InstallOption, group: "ffmpeg" | "tool"): InstallChoice {
  return {
    id: option.id,
    group,
    label: option.label,
    display: option.display,
    needsTerminal: option.command === "sudo",
  };
}

/** The public shape `setup --json` prints and the TUI parses. */
export function planToJson(plan: SetupPlan) {
  return {
    target: plan.target,
    ffmpeg: {
      ready: plan.ffmpeg.ready,
      missing: plan.ffmpeg.missing ?? [],
      ...(plan.ffmpeg.status.error ? { error: plan.ffmpeg.status.error } : {}),
      ...(plan.ffmpeg.status.installHint ? { installHint: plan.ffmpeg.status.installHint } : {}),
      options: plan.ffmpeg.options.map(option => toInstallChoice(option, "ffmpeg")),
      manualCommands: plan.ffmpeg.manualCommands,
    },
    tool: {
      ready: plan.tool.ready,
      ...(plan.tool.status.version ? { version: plan.tool.status.version } : {}),
      ...(plan.tool.status.command ? { command: plan.tool.status.command } : {}),
      ...(plan.tool.status.error ? { error: plan.tool.status.error } : {}),
      ...(plan.tool.status.installHint ? { installHint: plan.tool.status.installHint } : {}),
      ...(plan.tool.note ? { note: plan.tool.note } : {}),
      ...(plan.tool.info ? { info: plan.tool.info } : {}),
      options: plan.tool.options.map(option => toInstallChoice(option, "tool")),
      manualCommands: plan.tool.manualCommands,
    },
    ...(plan.models ? { models: plan.models } : {}),
    ready: plan.ready,
  };
}

/**
 * Run one installer with its output streamed line by line. Never spawns a
 * sudo command (callers must filter those out first).
 */
export async function runInstallOption(option: InstallOption, onLine: (line: string) => void): Promise<{ ok: boolean; message?: string }> {
  const subprocess = execa(option.command, option.args, {
    all: true,
    buffer: false,
    reject: false,
    stdin: "ignore",
  });
  const tail: string[] = [];
  const recordLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    tail.push(trimmed);
    if (tail.length > 5) tail.shift();
    onLine(line);
  };
  const reader = (async () => {
    if (!subprocess.all) return;
    let pending = "";
    for await (const chunk of subprocess.all) {
      pending += chunk.toString();
      let newlineAt = pending.indexOf("\n");
      while (newlineAt >= 0) {
        const line = pending.slice(0, newlineAt).replace(/\r$/, "");
        pending = pending.slice(newlineAt + 1);
        if (line.trim()) recordLine(line);
        newlineAt = pending.indexOf("\n");
      }
    }
    if (pending.trim()) recordLine(pending.trim());
  })().catch(() => undefined);

  const [result] = await Promise.all([subprocess, reader]);
  if (result.exitCode !== 0) {
    const detail = tail.length > 0 ? `: ${tail[tail.length - 1]}` : ".";
    return { ok: false, message: `Installer failed with exit code ${result.exitCode}${detail}` };
  }
  return { ok: true };
}

/**
 * Run one install option of a target's plan without prompts. Refuses sudo
 * options (they need a terminal password prompt) and always invalidates probe
 * caches afterwards so partial or follow-up failures never leave stale state.
 */
export async function runSetupInstall(target: string, choiceId: string, onLine: (line: string) => void): Promise<{ ok: boolean; message?: string }> {
  const plan = await buildSetupPlan(target);
  const option = [...plan.ffmpeg.options, ...plan.tool.options].find(candidate => candidate.id === choiceId);
  if (!option) {
    return { ok: false, message: `No install option '${choiceId}' is available for ${target} on this machine.` };
  }
  if (option.command === "sudo") {
    return { ok: false, message: `'${option.display}' needs a terminal for a password prompt. Run it yourself, then check again.` };
  }

  try {
    const result = await runInstallOption(option, onLine);
    if (!result.ok) return result;

    if (option.followUp) {
      const followUpResult = await runInstallOption(option.followUp, onLine);
      if (!followUpResult.ok) {
        return { ok: false, message: `Install succeeded, but the follow-up failed: ${followUpResult.message ?? "unknown error"}` };
      }
    }

    return { ok: true };
  } finally {
    await invalidateProbeCache();
    resetFfmpegCheck();
  }
}
