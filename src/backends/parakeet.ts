import { execa } from "execa";
import { mkdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { TranscriptionBackend, TranscribeOptions } from "./types.js";
import type { Config } from "../config/schema.js";
import type { DependencyStatus, TranscriptSegment } from "../types/index.js";
import {
  discoverParakeet,
  type ParakeetCommandSpec,
} from "../deps/parakeet.js";
import { invalidateProbeCache, PROBE_CACHE_KEYS } from "../deps/cache.js";
import { writeTranscriptOutputs, type TranscriptPayload } from "./transcript-output.js";

/**
 * Local NVIDIA Parakeet backend. Runs Parakeet TDT models through NVIDIA
 * NeMo (discovered in the active Python or a uv-managed environment) and
 * converts the timestamped output to txt/srt itself.
 */
export class ParakeetBackend implements TranscriptionBackend {
  readonly name = "parakeet";
  readonly displayName = "NVIDIA Parakeet (local)";
  readonly defaultModel = "parakeet-tdt-0.6b-v3";

  private commandSpec: ParakeetCommandSpec | null = null;

  init(_config: Config): void {
    this.commandSpec = null;
  }

  async checkAvailability(): Promise<DependencyStatus> {
    const result = await discoverParakeet();

    if (!result.available) {
      return {
        available: false,
        name: this.name,
        error: result.error ?? "NVIDIA NeMo not found",
        installHint: result.installHint,
        source: result.source,
        command: result.command,
      };
    }

    this.commandSpec = result.commandSpec ?? null;

    return {
      available: true,
      name: this.name,
      version: result.version,
      source: result.source,
      command: result.command,
    };
  }

  async transcribe(options: TranscribeOptions): Promise<TranscriptSegment> {
    const { inputFile, model, device, outputDir, outputFormats } = options;

    if (!existsSync(inputFile)) {
      throw new Error(`Input file not found: ${inputFile}`);
    }

    const commandSpec = this.commandSpec ?? (await discoverParakeet()).commandSpec;
    if (!commandSpec) {
      throw new Error("NVIDIA NeMo is not available. Run 'media-transcriber setup parakeet'.");
    }

    await mkdir(outputDir, { recursive: true });

    const stem = basename(inputFile, extname(inputFile));
    const resultPath = join(outputDir, `${stem}.transcription.json`);

    const env: Record<string, string> = { ...process.env as Record<string, string>, PYTHONIOENCODING: "utf-8" };
    if (device === "cuda") {
      env["CUDA_VISIBLE_DEVICES"] = "0";
    }

    const launch = (spec: ParakeetCommandSpec) =>
      execa(
        spec.command,
        [
          ...spec.args,
          "--model", model,
          "--device", device,
          "--output", resultPath,
          inputFile,
        ],
        { env, reject: false },
      );

    let result = await launch(commandSpec);
    if (typeof result.exitCode !== "number") {
      // execa with reject:false resolves spawn failures (ENOENT from a stale
      // cached spec) instead of throwing; a missing exit code means the
      // command never launched. Rediscover once and retry before failing.
      await invalidateProbeCache(PROBE_CACHE_KEYS.parakeet);
      const rediscovered = await discoverParakeet();
      if (!rediscovered.available || !rediscovered.commandSpec) {
        throw new Error(
          `NeMo is no longer reachable via '${commandSpec.display}'. ${rediscovered.error ?? ""}`.trim(),
        );
      }
      this.commandSpec = rediscovered.commandSpec;
      result = await launch(rediscovered.commandSpec);
    }

    if (result.exitCode !== 0 || !existsSync(resultPath)) {
      const stderr = (result.stderr ?? "").trim();
      const tail = stderr.length > 800 ? `…${stderr.slice(-800)}` : stderr;
      throw new Error(
        `Parakeet transcription failed (${model}):\n${tail || `exit code ${result.exitCode}`}`,
      );
    }

    let payload: TranscriptPayload;
    try {
      payload = JSON.parse(await readFile(resultPath, "utf-8")) as TranscriptPayload;
    } finally {
      await rm(resultPath, { force: true });
    }

    return writeTranscriptOutputs(payload, { outputDir, stem, outputFormats });
  }

  supportedModels(): string[] {
    return ["parakeet-tdt-0.6b-v3", "parakeet-tdt-0.6b-v2"];
  }

  capabilities() {
    return {};
  }
}
