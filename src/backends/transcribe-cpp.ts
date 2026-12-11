import { execa } from "execa";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { TranscribeOptions, TranscriptionBackend } from "./types.js";
import type { Config } from "../config/schema.js";
import type { DependencyStatus, TranscriptSegment } from "../types/index.js";
import { CATALOG_MODEL_IDS, catalogModel } from "../models/catalog.js";
import { identifyModelFile, scanModels } from "../models/scan.js";
import { locateModel, resolveModel, type ModelProgressCallback, type ModelResolution, type ResolvedModel } from "../models/resolve.js";
import { discoverTranscribeCpp } from "../deps/transcribe-cpp.js";
import { writeTranscriptOutputs, type TranscriptPayload } from "./transcript-output.js";

const PROGRESS_PREFIX = "MEDIA_TRANSCRIBER_PROGRESS ";
/** The runtime segments audio of any length; this bounds one process to a day-long recording. */
const MAX_DURATION_SECONDS = 24 * 3600;

/**
 * Local GGUF backend on transcribe.cpp. Runs Cohere Transcribe 2 and Parakeet
 * Ultra from model files that may be this app's own download or another
 * application's (see `models scan`). The runtime segments long audio itself,
 * so inputs are not split before transcription.
 */
export class TranscribeCppBackend implements TranscriptionBackend {
  readonly name = "transcribe-cpp";
  readonly displayName = "transcribe.cpp (Cohere Transcribe 2, Parakeet Ultra)";
  readonly defaultModel = "cohere-transcribe-2.0";

  private modelPath?: string;
  private style: "verbatim" | "clean" = "clean";
  private language?: string;
  private resolved = new Map<string, ResolvedModel>();

  init(config: Config): void {
    this.modelPath = config.modelPath;
    this.style = config.transcriptStyle;
    this.language = config.language;
    this.resolved.clear();
  }

  async checkAvailability(): Promise<DependencyStatus> {
    const status = await discoverTranscribeCpp("auto");

    if (!status.available) {
      return {
        available: false,
        name: this.name,
        error: status.error ?? "transcribe.cpp runtime not found",
        installHint: status.installHint,
        source: status.source,
        command: status.command,
      };
    }

    return {
      available: true,
      name: this.name,
      version: status.version,
      source: status.source,
      command: status.command,
    };
  }

  async prepareModel(
    model: string,
    options: { scan: boolean; onProgress?: ModelProgressCallback },
  ): Promise<ResolvedModel> {
    const cached = this.resolved.get(model);
    if (cached) return cached;

    const resolved = await resolveModel(model, {
      explicitPath: this.modelPath,
      scan: options.scan,
      onProgress: options.onProgress,
    });
    this.resolved.set(model, resolved);
    return resolved;
  }

  async checkModels(): Promise<ModelResolution[]> {
    const scanResult = await scanModels();
    const statuses: ModelResolution[] = [];

    for (const id of CATALOG_MODEL_IDS) {
      const model = catalogModel(id)!;
      try {
        const explicit = this.modelPath && (await identifyModelFile(this.modelPath)).model.id === id;
        statuses.push(await locateModel(id, { explicitPath: explicit ? this.modelPath : undefined, scanResult }));
      } catch (error) {
        statuses.push({
          model,
          quant: "",
          bytes: 0,
          status: "error",
          source: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return statuses;
  }

  async transcribe(options: TranscribeOptions): Promise<TranscriptSegment> {
    const { inputFile, model, device, outputDir, outputFormats, onProgress } = options;

    if (!existsSync(inputFile)) {
      throw new Error(`Input file not found: ${inputFile}`);
    }

    const modelFile = await this.prepareModel(model, { scan: true });
    const runtime = await discoverTranscribeCpp(device);
    if (!runtime.available || !runtime.commandSpec) {
      throw new Error(
        `transcribe.cpp runtime is not available. ${runtime.installHint ?? ""}`.trim(),
      );
    }
    const commandSpec = runtime.commandSpec;

    await mkdir(outputDir, { recursive: true });

    const stem = basename(inputFile, extname(inputFile));
    const resultPath = join(outputDir, `${stem}.transcription.json`);
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      PYTHONIOENCODING: "utf-8",
    };

    const subprocess = execa(
      commandSpec.command,
      [
        ...commandSpec.args,
        "--model", modelFile.path,
        "--device", device,
        "--output", resultPath,
        "--style", this.style,
        "--language", this.language ?? "auto",
        inputFile,
      ],
      // stdout carries progress lines and is read as a stream below, so execa
      // must not also buffer it; stderr is buffered for the error report.
      { env, reject: false, buffer: { stdout: false, stderr: true } },
    );

    // Progress travels as prefixed lines on stdout; the runtime's own logs go to stderr.
    let pending = "";
    subprocess.stdout?.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf-8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith(PROGRESS_PREFIX)) continue;
        const progress = JSON.parse(line.slice(PROGRESS_PREFIX.length)) as { done: number; total: number };
        onProgress?.({ fraction: progress.total > 0 ? progress.done / progress.total : 1 });
      }
    });

    const result = await subprocess;
    if (typeof result.exitCode !== "number") {
      throw new Error(
        `transcribe.cpp did not launch via '${commandSpec.display}'. Run 'media-transcriber doctor --backend transcribe-cpp'.`,
      );
    }
    if (result.exitCode !== 0 || !existsSync(resultPath)) {
      const stderr = (result.stderr ?? "").trim();
      const tail = stderr.length > 800 ? `…${stderr.slice(-800)}` : stderr;
      throw new Error(
        `transcribe.cpp transcription failed (${model}):\n${tail || `exit code ${result.exitCode}`}`,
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
    return [...CATALOG_MODEL_IDS];
  }

  capabilities() {
    return { maxDurationSeconds: MAX_DURATION_SECONDS };
  }
}
