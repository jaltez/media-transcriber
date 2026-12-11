import type {
  DependencyStatus,
  DevicePolicy,
  OutputFormat,
  TranscriptSegment,
} from "../types/index.js";
import type { Config } from "../config/schema.js";
import type { ModelProgressCallback, ModelResolution, ResolvedModel } from "../models/resolve.js";

export interface BackendCapabilities {
  maxInputBytes?: number;
  /**
   * Longest audio one transcription call takes. Backends that segment long
   * audio themselves declare it so the pipeline stops splitting at the
   * default threshold; unset keeps the default.
   */
  maxDurationSeconds?: number;
}

/** Options for a single transcription call */
export interface TranscribeOptions {
  inputFile: string;
  model: string;
  device: DevicePolicy;
  outputDir: string;
  outputFormats: OutputFormat[];
  /** Position report for long inputs: the fraction of the audio transcribed so far */
  onProgress?: (progress: { fraction: number }) => void;
}

/** Interface that every transcription backend must implement */
export interface TranscriptionBackend {
  /** Unique identifier for this backend */
  readonly name: string;

  /** Human-readable display name */
  readonly displayName: string;

  /** Default model for this backend */
  readonly defaultModel: string;

  /** Check if this backend's dependencies are available */
  checkAvailability(): Promise<DependencyStatus>;

  /** Run transcription on an audio file */
  transcribe(options: TranscribeOptions): Promise<TranscriptSegment>;

  /**
   * Backends that load a model file: make sure the weights for `model` are on
   * disk (downloading them if nothing local is found) and report where they
   * came from. Later transcribe() calls reuse the resolved file.
   */
  prepareModel?(
    model: string,
    options: { scan: boolean; onProgress?: ModelProgressCallback },
  ): Promise<ResolvedModel>;

  /** Backends that load a model file: where each supported model resolves here, without downloading */
  checkModels?(): Promise<ModelResolution[]>;

  /** List of model names this backend supports */
  supportedModels(): string[];

  /** Backend limits that affect preprocessing */
  capabilities(): BackendCapabilities;

  /** Initialize backend with config (e.g. API keys) */
  init(config: Config): void;
}

export function validateBackendModel(
  backend: TranscriptionBackend,
  model: string,
): string | null {
  const supported = backend.supportedModels();
  if (supported.includes(model)) {
    return null;
  }

  return `Model '${model}' is not supported by ${backend.displayName}. Supported models: ${supported.join(", ")}`;
}
