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
import { configSchema } from "../../config/schema.js";
import {
  customizedSettingKeys,
  explainSettingsError,
  loadSettingsOrDefaults,
  SettingsError,
  updateSettingKey,
} from "../../config/settings.js";
import { invalidateProbeCache } from "../../deps/cache.js";
import { checkFfmpeg, resetFfmpegCheck } from "../../deps/ffmpeg.js";
import { describeModelResolution } from "../model-status.js";
import {
  getEnhancer,
  listEnhancers,
  registerBuiltinEnhancers,
} from "../../enhancers/registry.js";
import type { AudioEnhancer } from "../../enhancers/types.js";
import type { InstallOption } from "../setup-plan.js";
import { ExitCode } from "../../types/index.js";
import {
  buildSetupPlan,
  formatAvailableDetails,
  planToJson,
  recommendBackend,
  runSetupInstall,
  SPEECH_LM_SETUPS,
  UnknownSetupTargetError,
  type SetupPlan,
} from "../setup-plan.js";
import { exitWithJson, failCli } from "../shared.js";
const PATH_NOTE = "If your installer changed PATH, restart the terminal before retrying if discovery still fails.";
const NO_PYTHON_UV_HINT =
  "Neither uv nor Python was found on PATH. Install uv (https://docs.astral.sh/uv/) for automatic setup, or run 'media-transcriber setup whisper-api' for zero local dependencies.";

export const setupCommand = new Command("setup")
  .description("Guided setup for dependencies and backend readiness")
  .argument("[backend]", "Backend, enhancer or dependency to set up: whisper-local, faster-whisper, whisper-cpp, parakeet, granite, voxtral, transcribe-cpp, whisper-api, deepfilternet, unise, ffmpeg")
  .option("--json", "Print what is missing and the install options on this machine, then exit")
  .option("--install <choice>", "Run one install option from the plan without prompts")
  .option("--set-default", "Save the selected backend as the default transcribe.backend when setup succeeds")
  .addHelpText("after", `
Examples:
  $ media-transcriber setup                                          Recommended guided setup
  $ media-transcriber setup transcribe-cpp --set-default             Set up and save as default
  $ media-transcriber setup transcribe-cpp --json                    Install options as JSON
  $ media-transcriber setup transcribe-cpp --install uv-env --json   Run one installer without prompts
`)
  .action(async (name: string | undefined, opts: { json?: boolean; install?: string; setDefault?: boolean }) => {
    registerBuiltinBackends();
    registerBuiltinEnhancers();

    const jsonMode = opts.json === true;
    const { settings } = await loadSettingsOrDefaults();
    const hasCustomBackend = customizedSettingKeys(settings).includes("transcribe.backend");
    const interactive = !jsonMode && opts.install === undefined && process.stdin.isTTY === true && process.stdout.isTTY === true;

    let targetName: string;
    if (name !== undefined) {
      targetName = name;
    } else if (hasCustomBackend) {
      targetName = settings.transcribe.backend;
      if (!jsonMode && opts.install === undefined) {
        console.log(pc.gray(`Using saved default backend: ${targetName}`));
      }
    } else {
      const rec = await recommendBackend();
      if (interactive) {
        console.log(pc.bold("\nMedia Transcriber Setup\n"));
        console.log(`${pc.cyan("Recommended:")} ${pc.bold(rec.backend)} ${pc.gray(`— ${rec.reason}`)}\n`);
        // Interactive-only; lazy-loaded to keep prompt import cost off non-interactive CLI runs.
        const { select } = await import("@inquirer/prompts");
        const seen = new Set<string>();
        const choices: Array<{ name: string; value: string; description?: string }> = [];
        for (let i = 0; i < rec.ranked.length; i++) {
          const entry = rec.ranked[i]!;
          seen.add(entry.name);
          const display = getBackend(entry.name)?.displayName ?? entry.name;
          choices.push({
            name: i === 0 ? `${entry.name} (${display}) — recommended` : `${entry.name} (${display})`,
            value: entry.name,
            description: entry.reason,
          });
        }
        for (const extra of listBackends()) {
          if (seen.has(extra)) continue;
          seen.add(extra);
          const display = getBackend(extra)?.displayName ?? extra;
          choices.push({ name: `${extra} (${display})`, value: extra });
        }
        choices.push({ name: "ffmpeg (FFmpeg audio/video tools only)", value: "ffmpeg" });
        choices.push({ name: "deepfilternet (Neural audio enhancement)", value: "deepfilternet" });

        targetName = await select({
          message: "Choose an engine or dependency to set up",
          choices,
        });
      } else {
        targetName = rec.backend;
        if (!jsonMode && opts.install === undefined) {
          console.log(pc.gray(`Recommended backend for this machine: ${targetName} (${rec.reason})`));
        }
      }
    }

    let plan: SetupPlan;
    try {
      plan = await buildSetupPlan(targetName);
    } catch (err) {
      if (err instanceof UnknownSetupTargetError) {
        const message = `Unknown backend or enhancer '${targetName}'. Available backends: ${listBackends().join(", ")}; enhancers: ${listEnhancers().join(", ")}; dependencies: ffmpeg`;
        if (jsonMode) {
          return await exitWithJson({ error: "config_error", message }, ExitCode.CONFIG_ERROR);
        }
        console.error(pc.red(`Unknown backend or enhancer '${targetName}'.`));
        console.error(pc.gray(`Backends:      ${listBackends().join(", ")}`));
        console.error(pc.gray(`Enhancers:     ${listEnhancers().join(", ")}`));
        console.error(pc.gray("Dependencies:  ffmpeg"));
        process.exit(ExitCode.CONFIG_ERROR);
      }
      throw err;
    }

    if (jsonMode && opts.install === undefined) {
      let setDefault = false;
      if (opts.setDefault && plan.target.kind === "backend" && plan.ready) {
        await saveDefaultBackendOrFail(plan.target.name, jsonMode);
        setDefault = true;
      }
      return await exitWithJson(
        { ...planToJson(plan), ...(setDefault ? { setDefault: true } : {}) },
        plan.ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY,
      );
    }

    if (opts.install !== undefined) {
      await runInstallFromPlan(targetName, plan, opts.install, jsonMode, opts.setDefault === true, settings.transcribe.backend);
    }

    if (plan.target.kind === "dependency") {
      console.log(pc.bold(`\nMedia Transcriber Setup: ${plan.target.displayName}\n`));
      await presentFfmpegPart(plan);
      const ready = await printFfmpegReadiness();
      process.exit(ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY);
    }

    const enhancer = plan.target.kind === "enhancer" ? getEnhancer(plan.target.name) : undefined;
    const backend = plan.target.kind === "backend" ? getBackend(plan.target.name) : undefined;

    if (!jsonMode) {
      console.log(pc.bold(`\nMedia Transcriber Setup: ${plan.target.displayName}${plan.target.experimental ? pc.yellow(" (experimental)") : ""}\n`));
      await presentFfmpegPart(plan);
      await presentToolPart(plan, enhancer, backend);
    }

    const ready = await printReadiness(enhancer, backend);
    if (ready && !jsonMode) {
      if (backend) {
        await maybePromoteDefaultBackend(backend.name, settings.transcribe.backend, opts.setDefault === true);
        await maybeRunSmokeTest(backend);
      } else if (enhancer) {
        await maybeRunEnhancerSmokeTest(enhancer);
      }
    }

    process.exit(ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY);
  });

async function saveDefaultBackendOrFail(backendName: string, jsonMode: boolean): Promise<void> {
  try {
    await updateSettingKey("transcribe.backend", backendName);
  } catch (err) {
    if (err instanceof SettingsError) {
      await failCli(jsonMode, "config_error", explainSettingsError(err), ExitCode.CONFIG_ERROR);
    }
    throw err;
  }
}

async function maybePromoteDefaultBackend(
  backendName: string,
  currentDefault: string,
  forceDefault: boolean,
): Promise<void> {
  if (forceDefault) {
    await saveDefaultBackendOrFail(backendName, false);
    console.log(pc.green(`✓ Saved '${backendName}' as your default transcription backend.\n`));
    return;
  }
  if (backendName === currentDefault) return;

  if (!process.stdin.isTTY) {
    console.log(pc.gray(`To make '${backendName}' your default backend, run:`));
    console.log(pc.gray(`  media-transcriber config set transcribe.backend ${backendName}\n`));
    return;
  }

  // Interactive-only; lazy-loaded to keep prompt import cost off non-interactive CLI runs.
  const { confirm } = await import("@inquirer/prompts");
  const makeDefault = await confirm({
    message: `Set '${backendName}' as your default transcription backend? (currently '${currentDefault}')`,
    default: true,
  });
  if (makeDefault) {
    await saveDefaultBackendOrFail(backendName, false);
    console.log(pc.green(`✓ Saved '${backendName}' as your default transcription backend.\n`));
  } else {
    console.log(pc.gray(`You can set it later with: media-transcriber config set transcribe.backend ${backendName}\n`));
  }
}

async function runInstallFromPlan(
  name: string,
  plan: SetupPlan,
  choiceId: string,
  jsonMode: boolean,
  setDefault: boolean,
  currentDefault: string,
): Promise<never> {
  const option = [...plan.ffmpeg.options, ...plan.tool.options].find(candidate => candidate.id === choiceId);
  const fail = async (message: string): Promise<never> => {
    if (jsonMode) {
      await exitWithJson({ error: "install_error", message, install: { ok: false, message }, plan: planToJson(plan) }, ExitCode.GENERAL_ERROR);
    }
    console.error(pc.red(message));
    process.exit(ExitCode.GENERAL_ERROR);
  };

  if (!option) {
    return await fail(`No install option '${choiceId}' is available for ${plan.target.name} on this machine.`);
  }
  if (option.command === "sudo") {
    return await fail(`'${option.display}' needs a terminal for a password prompt. Run it yourself, then check again.`);
  }

  let ok = true;
  let installMessage: string | undefined;

  if (jsonMode) {
    process.stderr.write(`${JSON.stringify({ event: "install_start", command: option.display })}\n`);
    const result = await runSetupInstall(name, choiceId, (line) => {
      process.stderr.write(`${JSON.stringify({ event: "install_output", line })}\n`);
    });
    ok = result.ok;
    installMessage = result.message;
    process.stderr.write(`${JSON.stringify({ event: "install_done", ok, ...(installMessage ? { message: installMessage } : {}) })}\n`);
  } else {
    ok = await runInstall(option);
  }

  if (jsonMode) {
    const fresh = await buildSetupPlan(name);
    let savedDefault = false;
    if (ok && fresh.ready && setDefault && fresh.target.kind === "backend") {
      await saveDefaultBackendOrFail(fresh.target.name, true);
      savedDefault = true;
    }
    return await exitWithJson({
      install: { ok, ...(installMessage ? { message: installMessage } : {}) },
      plan: planToJson(fresh),
      ...(savedDefault ? { setDefault: true } : {}),
    }, ok ? (fresh.ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY) : ExitCode.GENERAL_ERROR);
  }

  const backend = plan.target.kind === "backend" ? getBackend(plan.target.name) : undefined;
  const ready = await printReadiness(
    plan.target.kind === "enhancer" ? getEnhancer(plan.target.name) : undefined,
    backend,
  );
  if (ok && ready && backend) {
    await maybePromoteDefaultBackend(backend.name, currentDefault, setDefault);
  }
  process.exit(ok ? (ready ? ExitCode.SUCCESS : ExitCode.MISSING_DEPENDENCY) : ExitCode.GENERAL_ERROR);
}

async function presentFfmpegPart(plan: SetupPlan): Promise<void> {
  if (plan.ffmpeg.ready) {
    console.log(`${pc.green("✓")} FFmpeg and ffprobe are available`);
    return;
  }

  console.log(pc.yellow("FFmpeg or ffprobe is missing."));
  const selected = await chooseInstallOption(
    "Choose an FFmpeg install method",
    plan.ffmpeg.options,
    plan.ffmpeg.manualCommands,
  );
  if (selected) {
    await runInstall(selected);
  }
}

async function presentToolPart(plan: SetupPlan, enhancer: AudioEnhancer | undefined, backend: TranscriptionBackend | undefined): Promise<void> {
  const part = plan.tool;
  const status = part.status;
  const details = (version?: string, command?: string): string => {
    const formatted = formatAvailableDetails(version, command);
    return formatted ? pc.gray(formatted) : "";
  };

  if (enhancer) {
    if (enhancer.name === "unise") {
      for (const line of part.info ?? []) console.log(pc.gray(line));
      return;
    }
    if (enhancer.name === "basic") return;

    if (part.ready) {
      console.log(`${pc.green("✓")} DeepFilterNet is available${details(undefined, status.command)}`);
      return;
    }
    if (status.error?.includes("torchaudio")) {
      console.log(pc.red(status.error));
    } else {
      console.log(pc.yellow("No usable DeepFilterNet installation was found."));
    }
    const selected = await chooseInstallOption("Choose a DeepFilterNet install path", part.options, part.manualCommands, NO_PYTHON_UV_HINT);
    if (selected) {
      await runInstall(selected);
      console.log(pc.gray(PATH_NOTE));
    }
    return;
  }

  switch (backend!.name) {
    case "whisper-local": {
      if (part.ready) {
        console.log(`${pc.green("✓")} Local Whisper is available${details(undefined, status.command)}`);
        return;
      }
      console.log(pc.yellow("No usable local Whisper installation was found."));
      const selected = await chooseInstallOption("Choose a local Whisper install path", part.options, part.manualCommands, NO_PYTHON_UV_HINT);
      if (selected) {
        await runInstall(selected);
        console.log(pc.gray(PATH_NOTE));
      }
      return;
    }
    case "faster-whisper": {
      if (part.ready) {
        console.log(`${pc.green("✓")} faster-whisper is available${details(status.version, status.command)}`);
        console.log(pc.gray("Whisper turbo weights (~1.6 GB) download automatically on the first transcription."));
        return;
      }
      console.log(pc.yellow("No usable faster-whisper installation was found."));
      const selected = await chooseInstallOption("Choose a Faster-Whisper runtime path", part.options, part.manualCommands, NO_PYTHON_UV_HINT);
      if (selected) {
        await runInstall(selected);
        console.log(pc.gray("Whisper turbo weights (~1.6 GB) download automatically on the first transcription."));
      }
      return;
    }
    case "whisper-cpp": {
      if (part.ready) {
        console.log(`${pc.green("✓")} whisper.cpp CLI is available${details(undefined, status.command)}`);
        console.log(pc.gray("ggml weights download automatically on the first transcription (~574 MB for turbo)."));
        return;
      }
      console.log(pc.yellow("No whisper.cpp CLI was found."));
      printManualCommands(part.manualCommands);
      return;
    }
    case "parakeet": {
      if (part.ready) {
        console.log(`${pc.green("✓")} NVIDIA NeMo is available${details(status.version, status.command)}`);
        console.log(pc.gray("Model weights (~1.2 GB) download automatically on the first transcription."));
        return;
      }
      console.log(pc.yellow("No usable NVIDIA NeMo installation was found."));
      const selected = await chooseInstallOption("Choose a Parakeet runtime path", part.options, part.manualCommands, NO_PYTHON_UV_HINT);
      if (selected) {
        await runInstall(selected);
        console.log(pc.gray("Model weights (~1.2 GB) download automatically on the first transcription."));
      }
      return;
    }
    case "granite":
    case "voxtral": {
      const setup = SPEECH_LM_SETUPS[backend!.name as "granite" | "voxtral"];
      if (part.ready) {
        console.log(`${pc.green("✓")} ${setup.display} runtime is available${details(status.version, status.command)}`);
        console.log(pc.gray(setup.modelNote));
        return;
      }
      console.log(pc.yellow(`No usable ${setup.display} runtime was found.`));
      const selected = await chooseInstallOption(`Choose a ${setup.display} runtime path`, part.options, part.manualCommands, NO_PYTHON_UV_HINT);
      if (selected) {
        await runInstall(selected);
        console.log(pc.gray(setup.modelNote));
      }
      return;
    }
    case "transcribe-cpp": {
      if (part.ready) {
        console.log(`${pc.green("✓")} transcribe.cpp runtime is available${details(status.version, status.command)}`);
      } else {
        console.log(pc.yellow("No usable transcribe.cpp runtime was found."));
        const selected = await chooseInstallOption("Choose a transcribe.cpp runtime path", part.options, part.manualCommands, NO_PYTHON_UV_HINT);
        if (selected) {
          await runInstall(selected);
          console.log(pc.gray(PATH_NOTE));
        }
      }

      // Where each model would come from on this machine, before anything is fetched.
      if (plan.models && plan.models.length > 0) {
        console.log("");
        console.log(pc.cyan("Models:"));
        for (const model of plan.models) {
          const text = describeModelResolution(model);
          console.log(`  ${model.model.id}: ${model.status === "error" ? pc.red(text) : pc.gray(text)}`);
        }
      }
      return;
    }
    case "whisper-api": {
      if (part.ready) {
        console.log(`${pc.green("✓")} OPENAI_API_KEY is visible to this process`);
        return;
      }
      console.log(pc.yellow("OpenAI API key is not configured."));
      for (const line of part.info ?? []) console.log(pc.gray(line));
      return;
    }
    default:
      console.log(pc.yellow(`No guided setup flow is defined for '${backend!.name}'.`));
  }
}

async function printReadiness(enhancer: AudioEnhancer | undefined, backend: TranscriptionBackend | undefined): Promise<boolean> {
  if (enhancer) return printEnhancerReadiness(enhancer);
  if (backend) return printFinalReadiness(backend);
  return printFfmpegReadiness();
}

async function printFfmpegReadiness(): Promise<boolean> {
  const status = await checkFfmpeg();
  const ready = status.ffmpeg.available && status.ffprobe.available;
  console.log("");
  if (ready) {
    console.log(pc.green("FFmpeg and ffprobe are ready."));
  } else {
    console.log(pc.red("FFmpeg or ffprobe is still missing."));
  }
  console.log("");
  return ready;
}

async function printEnhancerReadiness(enhancer: AudioEnhancer): Promise<boolean> {
  enhancer.init(configSchema.parse({}));
  const status = await enhancer.checkAvailability();
  const ready = status.available;

  console.log("");
  if (ready) {
    console.log(pc.green(`Ready to enhance with '${enhancer.name}'${status.command ? pc.gray(` (${status.command})`) : ""}.`));
  } else {
    console.log(pc.red(`Not ready: enhancer '${enhancer.displayName}' is not available.`));
    if (status.error) console.log(pc.red(`  ${status.error}`));
    if (status.installHint) console.log(pc.yellow(`  ${status.installHint}`));
    console.log(pc.gray(`Run 'media-transcriber doctor --enhancer ${enhancer.name}' for details.`));
  }
  console.log("");

  return ready;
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
  if (!process.stdin.isTTY) return;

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
  if (!process.stdin.isTTY) return;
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
  missingRuntimeHint?: string,
): Promise<InstallOption | null> {
  if (options.length === 0) {
    if (missingRuntimeHint) {
      console.log(pc.yellow(missingRuntimeHint));
    }
    printManualCommands(manualCommands);
    return null;
  }

  if (!process.stdin.isTTY) {
    printManualCommands(manualCommands);
    console.log(pc.gray("Non-interactive terminal: pass '--install <id>' to run an installer without prompts:"));
    for (const opt of options) {
      console.log(pc.gray(`  --install ${opt.id}  (${opt.display})`));
    }
    return null;
  }

  // Interactive-only; lazy-loaded to keep prompt import cost off non-interactive CLI runs.
  const { confirm, select } = await import("@inquirer/prompts");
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

async function runInstall(option: InstallOption): Promise<boolean> {
  try {
    try {
      await execa(option.command, option.args, { stdio: "inherit" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(pc.red(`Installer failed: ${message}`));
      return false;
    }

    if (!option.followUp) return true;
    try {
      await execa(option.followUp.command, option.followUp.args, { stdio: "inherit" });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(pc.red(`Install succeeded, but the follow-up failed: ${message}`));
      console.log(pc.yellow(`Rerun: ${option.followUp.display}`));
      return false;
    }
  } finally {
    // Discovery results cached before the install are now stale (e.g. a
    // negative whisper probe); drop them so the readiness check below and the
    // next doctor/transcribe run see the freshly installed tool. The in-process
    // ffmpeg memo must be reset too, or setup reports a stale "not ready".
    await invalidateProbeCache();
    resetFfmpegCheck();
  }
}

function printManualCommands(commands: string[]): void {
  console.log(pc.gray("Run one of these commands, then rerun setup or doctor:"));
  for (const command of commands) {
    console.log(pc.gray(`  ${command}`));
  }
}
