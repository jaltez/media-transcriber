import { Command } from "commander";
import pc from "picocolors";
import { checkFfmpeg } from "../../deps/ffmpeg.js";
import {
  registerBuiltinBackends,
  getBackend,
  listBackends,
} from "../../backends/registry.js";
import { configSchema, defaultConfig } from "../../config/schema.js";
import { explainSettingsError, loadSettingsOrDefaults } from "../../config/settings.js";
import { WHISPER_COMMAND_ENV } from "../../deps/whisper.js";
import type { DependencyStatus } from "../../types/index.js";
import { ExitCode } from "../../types/index.js";
import { arch, platform, version as nodeVersion } from "node:process";
import {
  getEnhancer,
  listEnhancers,
  registerBuiltinEnhancers,
} from "../../enhancers/registry.js";
import { setProbeCacheDisabled } from "../../deps/cache.js";
import { MODEL_PATH_ENV, type ModelResolution } from "../../models/resolve.js";
import { describeModelResolution } from "../model-status.js";
import { recommendBackend } from "../setup-plan.js";
import { exitWithJson, failCli } from "../shared.js";
interface DoctorOptions {
  backend?: string;
  enhancer?: string;
  apiKey?: string;
  whisperCommand?: string;
  modelPath?: string;
  all?: boolean;
  json?: boolean;
  /** commander maps --no-cache to cache === false */
  cache?: boolean;
  /** commander maps --no-remote to remote === false */
  remote?: boolean;
}

interface DoctorReport {
  system: {
    node: string;
    platform: string;
    arch: string;
  };
  selectedBackend: string;
  checkedAllBackends: boolean;
  dependencies: {
    ffmpeg: DependencyStatus;
    ffprobe: DependencyStatus;
  };
  backends: BackendReadiness[];
  selectedEnhancer?: string;
  enhancers: EnhancerReadiness[];
  ready: boolean;
  errors: string[];
  nextSteps: string[];
  recommended?: { backend: string; reason: string };
}

interface EnhancerReadiness {
  name: string;
  displayName: string;
  selected: boolean;
  available: boolean;
  version?: string;
  error?: string;
  installHint?: string;
  source?: string;
  command?: string;
  requiresUpload: boolean;
  experimental: boolean;
}

interface BackendReadiness {
  name: string;
  displayName: string;
  selected: boolean;
  available: boolean;
  version?: string;
  error?: string;
  installHint?: string;
  source?: string;
  command?: string;
  defaultModel: string;
  supportedModels: string[];
  /** For backends that load a model file: how each model resolves here */
  models?: ModelResolution[];
}

export const doctorCommand = new Command("doctor")
  .description("Check readiness for transcription backends and audio enhancers")
  .option("-b, --backend <name>", "Backend readiness path to check: whisper-local, faster-whisper, whisper-cpp, parakeet, granite, voxtral, transcribe-cpp, whisper-api")
  .option("--enhancer <name>", "Enhancer readiness path to check (basic, deepfilternet, unise)")
  .option("--api-key <key>", "API key for API backend readiness (env: OPENAI_API_KEY)")
  .option("--whisper-command <command>", `Local Whisper command override (env: ${WHISPER_COMMAND_ENV})`)
  .option("--model-path <file>", `Model file for backends that load one (env: ${MODEL_PATH_ENV})`)
  .option("--all", "Show all backend availability without making optional backends fatal")
  .option("--json", "Machine-readable JSON output for scripts and AI agents")
  .option("--no-cache", "Bypass the probe cache and re-run all dependency discovery")
  .option("--no-remote", "Skip probing remote services such as UniSE unless explicitly selected via --enhancer")
  .action(async (opts: DoctorOptions) => {
    registerBuiltinBackends();
    registerBuiltinEnhancers();

    if (opts.cache === false) {
      setProbeCacheDisabled();
    }

    const jsonMode = opts.json === true;
    const { settings, error: settingsError } = await loadSettingsOrDefaults();

    let selectedBackend = opts.backend ?? settings.transcribe.backend;
    let savedBackendError: string | undefined;
    if (!getBackend(selectedBackend)) {
      const available = listBackends().join(", ");
      if (opts.backend !== undefined) {
        return await failCli(
          jsonMode,
          "config_error",
          `Unknown backend '${selectedBackend}'. Available backends: ${available}`,
          ExitCode.CONFIG_ERROR,
        );
      }
      savedBackendError = `Saved backend '${selectedBackend}' is unknown (available: ${available}); checking '${defaultConfig.backend}' instead.`;
      selectedBackend = defaultConfig.backend;
    }

    const explicitEnhancer = opts.enhancer !== undefined;
    const selectedEnhancerName = explicitEnhancer
      ? opts.enhancer!.trim().toLowerCase()
      : (settings.transcribe.enhancer !== "none" ? settings.transcribe.enhancer : undefined);
    if (explicitEnhancer && (!selectedEnhancerName || !getEnhancer(selectedEnhancerName))) {
      return await failCli(
        jsonMode,
        "config_error",
        `Unknown enhancer '${selectedEnhancerName}'. Available enhancers: ${listEnhancers().join(", ")}`,
        ExitCode.CONFIG_ERROR,
      );
    }
    // FFmpeg, backends, and enhancers are independent probes; run them all
    // concurrently so the slowest (a torch-importing CLI probe) bounds the
    // total instead of their sum.
    const backendNames = opts.all ? listBackends() : [selectedBackend];

    const backendsPromise = Promise.all(
      backendNames.map(async (name) => {
        const backend = getBackend(name)!;
        const config = configSchema.parse({
          backend: name,
          whisperModel: backend.defaultModel,
          openaiApiKey: opts.apiKey,
          localWhisperCommand: opts.whisperCommand ?? process.env[WHISPER_COMMAND_ENV],
          modelPath: opts.modelPath ?? process.env[MODEL_PATH_ENV],
        });
        backend.init(config);
        const status = await backend.checkAvailability();
        const models = backend.checkModels ? await backend.checkModels() : undefined;
        return {
          name: backend.name,
          displayName: backend.displayName,
          selected: backend.name === selectedBackend,
          available: status.available,
          version: status.version,
          error: status.error,
          installHint: status.installHint,
          source: status.source,
          command: status.command,
          defaultModel: backend.defaultModel,
          supportedModels: backend.supportedModels(),
          models,
        } satisfies BackendReadiness;
      }),
    );

    const enhancersPromise = Promise.all(
      listEnhancers().map(async (name) => {
        const enhancer = getEnhancer(name)!;
        const enhancerSelected = enhancer.name === selectedEnhancerName;
        // Remote enhancers are only probed when explicitly requested via --enhancer
        // (or under --all unless --no-remote is set): plain doctor must never phone home.
        enhancer.init(configSchema.parse({}));
        const probe = !enhancer.requiresUpload
          || (enhancerSelected && explicitEnhancer)
          || (opts.all === true && opts.remote !== false);
        const status = probe ? await enhancer.checkAvailability() : null;
        return {
          name: enhancer.name,
          displayName: enhancer.displayName,
          selected: enhancerSelected,
          available: status?.available ?? false,
          version: status?.version,
          error: status?.error ?? (probe ? undefined : "remote service (not probed)"),
          installHint: status?.installHint,
          source: status?.source,
          command: status?.command,
          requiresUpload: enhancer.requiresUpload,
          experimental: enhancer.experimental === true,
        } satisfies EnhancerReadiness;
      }),
    );

    const [ffmpegStatus, backends, enhancers] = await Promise.all([
      checkFfmpeg(),
      backendsPromise,
      enhancersPromise,
    ]);

    const selectedStatus = backends.find((backend) => backend.name === selectedBackend)!;
    const errors: string[] = [];
    const nextSteps: string[] = [];

    if (settingsError) {
      errors.push(explainSettingsError(settingsError));
      nextSteps.push("Fix settings with 'media-transcriber config set <key> <value>' or reset with 'media-transcriber config reset'.");
    }
    if (savedBackendError) {
      errors.push(savedBackendError);
      nextSteps.push("Run 'media-transcriber config set transcribe.backend <name>' to fix your default backend.");
    }

    const ffmpegMissing = !ffmpegStatus.ffmpeg.available || !ffmpegStatus.ffprobe.available;
    if (!ffmpegStatus.ffmpeg.available) errors.push("ffmpeg is missing");
    if (!ffmpegStatus.ffprobe.available) errors.push("ffprobe is missing");
    if (!selectedStatus.available) {
      errors.push(`${selectedStatus.displayName} is not available`);
    }

    for (const model of selectedStatus.models ?? []) {
      if (model.status !== "error") continue;
      errors.push(`Model '${model.model.id}': ${model.error ?? "cannot be resolved"}`);
      nextSteps.push(`Run 'media-transcriber models scan' or 'media-transcriber models forget ${model.model.id}' to fix model resolution.`);
    }

    const recommendation = await recommendBackend(
      backends.map((b) => ({ name: b.name, available: b.available })),
    );

    if (ffmpegMissing && selectedStatus.available) {
      nextSteps.push("Run 'media-transcriber setup ffmpeg' for guided FFmpeg setup.");
    } else if (!selectedStatus.available && recommendation.backend !== selectedBackend) {
      nextSteps.push(
        `Run 'media-transcriber setup ${recommendation.backend} --set-default' (recommended: ${recommendation.reason}).`,
      );
      nextSteps.push(
        `Or run 'media-transcriber setup ${selectedBackend}' to keep '${selectedBackend}'.`,
      );
    } else if (!selectedStatus.available) {
      nextSteps.push(`Run 'media-transcriber setup ${selectedBackend}' for guided setup.`);
      nextSteps.push(`Run 'media-transcriber doctor --backend ${selectedBackend}' after setup to verify readiness.`);
    }

    const selectedEnhancerStatus = selectedEnhancerName
      ? enhancers.find((e) => e.name === selectedEnhancerName)
      : undefined;
    const enhancerSkippedRemote = selectedEnhancerStatus !== undefined
      && selectedEnhancerStatus.requiresUpload
      && !explicitEnhancer
      && !(opts.all === true && opts.remote !== false);
    const enhancerFailed = selectedEnhancerStatus !== undefined
      && !selectedEnhancerStatus.available
      && !enhancerSkippedRemote;
    if (enhancerFailed) {
      errors.push(`Enhancer ${selectedEnhancerStatus.displayName} is not available`);
      if (selectedEnhancerStatus.name === "basic") {
        nextSteps.push("Run 'media-transcriber setup ffmpeg' for guided FFmpeg setup.");
      } else {
        nextSteps.push(`Run 'media-transcriber setup ${selectedEnhancerStatus.name}' for guided enhancer setup.`);
      }
    }

    const uniqueNextSteps = [...new Set(nextSteps)];
    const report: DoctorReport = {
      system: {
        node: nodeVersion,
        platform,
        arch,
      },
      selectedBackend,
      checkedAllBackends: opts.all === true,
      dependencies: ffmpegStatus,
      backends,
      selectedEnhancer: selectedEnhancerName,
      enhancers,
      ready: errors.length === 0,
      errors,
      nextSteps: uniqueNextSteps,
      recommended: {
        backend: recommendation.backend,
        reason: recommendation.reason,
      },
    };

    if (jsonMode) {
      return await exitWithJson(report, report.ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY, true);
    }
    console.log(pc.bold("\nMedia Transcriber Doctor\n"));

    console.log(pc.cyan("System"));
    console.log(pc.gray(`  Node.js:  ${nodeVersion}`));
    console.log(pc.gray(`  Platform: ${platform} ${arch}`));
    console.log("");

    console.log(pc.cyan("Dependencies"));
    printDependency("ffmpeg ", ffmpegStatus.ffmpeg, true);
    printDependency("ffprobe", ffmpegStatus.ffprobe, true);
    console.log("");

    console.log(pc.cyan(opts.all ? "Backends" : "Selected Backend"));
    for (const backend of backends) {
      const marker = backend.selected ? pc.bold("*") : " ";
      if (backend.available) {
        const details = [backend.version, backend.source && `source: ${backend.source}`]
          .filter(Boolean)
          .join("; ");
        console.log(` ${marker} ${pc.green("✓")} ${backend.displayName}  ${pc.gray(details || "Available")}`);
        if (backend.command) {
          console.log(pc.gray(`      command: ${backend.command}`));
        }
      } else {
        const color = backend.selected ? pc.red : pc.yellow;
        console.log(` ${marker} ${color("✗")} ${backend.displayName}  ${color(backend.error ?? "Not available")}`);
        if (backend.installHint) {
          console.log(pc.gray(`      ${backend.installHint}`));
        }
      }
      console.log(pc.gray(`      default model: ${backend.defaultModel}`));
      if (backend.supportedModels.length > 0) {
        console.log(pc.gray(`      models:        ${backend.supportedModels.join(", ")}`));
      }
      for (const model of backend.models ?? []) {
        const text = describeModelResolution(model);
        console.log(pc.gray(`      ${model.model.id}: `) + (model.status === "error" ? pc.red(text) : pc.gray(text)));
      }
    }
    console.log("");

    console.log(pc.cyan("Enhancers (audio enhancement, optional)"));
    for (const enhancer of enhancers) {
      const marker = enhancer.selected ? pc.bold("*") : " ";
      const label = enhancer.experimental
        ? `${enhancer.displayName} ${pc.yellow("[experimental]")}`
        : enhancer.displayName;
      if (enhancer.available) {
        const details = [enhancer.version, enhancer.source && `source: ${enhancer.source}`]
          .filter(Boolean)
          .join("; ");
        console.log(` ${marker} ${pc.green("✓")} ${label}  ${pc.gray(details || "Available")}`);
        if (enhancer.command) {
          console.log(pc.gray(`      command: ${enhancer.command}`));
        }
      } else {
        const color = enhancer.selected ? pc.red : pc.yellow;
        console.log(` ${marker} ${color("✗")} ${label}  ${color(enhancer.error ?? "Not available")}`);
        if (enhancer.installHint) {
          console.log(pc.gray(`      ${enhancer.installHint}`));
        }
      }
      if (enhancer.requiresUpload) {
        console.log(pc.gray("      uploads audio to a remote service (--allow-upload required)"));
      }
    }
    console.log("");

    if (report.ready) {
      console.log(pc.green(`Ready to transcribe with '${selectedBackend}'.\n`));
    } else {
      const target = enhancerFailed && selectedEnhancerStatus && (explicitEnhancer || (selectedStatus.available && !ffmpegMissing))
        ? `enhancer '${selectedEnhancerStatus.displayName}'`
        : `'${selectedBackend}'`;
      console.log(pc.red(`Not ready for ${target}.`));
      for (const error of errors) {
        console.log(pc.red(`  - ${error}`));
      }
      console.log("");
      for (const step of uniqueNextSteps) {
        console.log(pc.gray(step));
      }
      console.log("");
    }

    process.exit(report.ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY);
  });

function printDependency(
  label: string,
  status: DependencyStatus,
  required: boolean,
): void {
  if (status.available) {
    console.log(`  ${pc.green("✓")} ${label}  ${pc.gray(status.version ?? "found")}`);
    return;
  }

  const color = required ? pc.red : pc.yellow;
  console.log(`  ${color("✗")} ${label}  ${color(status.error ?? "Not found")}`);
  if (status.installHint) {
    console.log(pc.gray(`    ${status.installHint}`));
  }
}
