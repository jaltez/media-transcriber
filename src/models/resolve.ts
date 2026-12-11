import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, open, readFile, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cacheDirPath, invalidateProbeCache, PROBE_CACHE_KEYS, readProbeCache, writeProbeCache } from "../deps/cache.js";
import {
  CATALOG_MODEL_IDS,
  catalogModel,
  downloadUrl,
  type CatalogModel,
  type GgufQuant,
  type ModelArtifact,
} from "./catalog.js";
import { identifyModelFile, scanModels, sha256OfFile, type FoundModel, type ScanLocation, type ScanResult } from "./scan.js";

const FREE_SPACE_MARGIN_BYTES = 32 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 150;
const PROGRESS_BYTE_STEP = 1024 * 1024;

export interface ModelTransferProgress {
  model: string;
  action: "download" | "copy";
  bytes: number;
  totalBytes?: number;
  message?: string;
}

export type ModelProgressCallback = (progress: ModelTransferProgress) => void;

/** A catalogue model tied to the local file a run uses */
export interface ResolvedModel {
  model: CatalogModel;
  quant: string;
  bytes: number;
  /**
   * `verified`: SHA-256 equals the official artifact's. `size-match`: an
   * official artifact's exact size. `unverified`: any other size.
   */
  status: "verified" | "size-match" | "unverified";
  /** Label of the place the file came from */
  source: string;
  path: string;
}

/** A catalogue model without a usable local file */
export interface UnresolvedModel {
  model: CatalogModel;
  /** Quantization a download would fetch; empty when a configured path failed */
  quant: string;
  bytes: number;
  /** `download`: the file is not on disk. `error`: a path configured for the model does not resolve. */
  status: "download" | "error";
  source: "download" | "error";
  error?: string;
}

export type ModelResolution = ResolvedModel | UnresolvedModel;

export interface ResolveOptions {
  /** A file the caller pointed at; it must hold the requested model */
  explicitPath?: string;
  /** Search the known model locations. Off, only the saved pointer and the own cache are considered. */
  scan?: boolean;
  /** An earlier scan, so that several models resolve from one pass */
  scanResult?: ScanResult;
  /** Places to search instead of the default cache locations */
  locations?: ScanLocation[];
  /** Progress callback for model downloads */
  onProgress?: ModelProgressCallback;
}

/** The quantization a run prefers when several are on disk: the engine maker's recommended default first */
const QUANT_PREFERENCE: readonly string[] = ["Q8_0", "BF16", "F16", "F32", "Q6_K", "Q5_K_M", "Q4_K_M"];
/** The location a run prefers when several hold the same quantization */
const SOURCE_PREFERENCE: readonly string[] = ["own cache", "HF cache", "Handy", "app folder", "deep scan"];

function preference(order: readonly string[], value: string): number {
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
}

function resolvedCopy(found: FoundModel, source: string): ResolvedModel {
  return {
    model: found.model,
    quant: found.quant,
    bytes: found.bytes,
    status: found.verification === "verified" ? "verified" : found.artifact ? "size-match" : "unverified",
    source,
    path: found.path,
  };
}

function requireHoldsWith(found: FoundModel, model: CatalogModel): FoundModel {
  if (found.model.id !== model.id) {
    throw new Error(
      `${found.path} holds ${found.model.displayName}, not ${model.displayName}. ` +
      `Pass -m ${found.model.id}, or point at a ${model.displayName} file.`,
    );
  }
  return found;
}

/** Environment variable naming the model file for backends that load one */
export const MODEL_PATH_ENV = "MEDIA_TRANSCRIBER_MODEL_PATH";

/** Where the paths saved by `models use` live, below the cache directory */
export function modelPointersFile(): string {
  return join(cacheDirPath(), "models", "pointers.json");
}

export async function readModelPointers(): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(modelPointersFile(), "utf-8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export async function saveModelPointer(model: string, path: string): Promise<void> {
  const file = modelPointersFile();
  await mkdir(dirname(file), { recursive: true });
  const pointers = { ...(await readModelPointers()), [model]: resolve(path) };
  await writeFile(file, JSON.stringify(pointers, null, 2) + "\n", "utf-8");
}

/** Remove a saved path; the model searches and downloads again. Returns whether one existed. */
export async function deleteModelPointer(model: string): Promise<boolean> {
  const pointers = await readModelPointers();
  if (!(model in pointers)) return false;
  delete pointers[model];
  const file = modelPointersFile();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(pointers, null, 2) + "\n", "utf-8");
  return true;
}

/** The outcome of bringing a model's file into the own cache */
export interface CopiedModel {
  model: CatalogModel;
  quant: string;
  /** The file in the own cache that runs load from now on */
  path: string;
  /** False when the own cache already held this very file */
  copied: boolean;
  /** The file that was copied; absent when nothing was copied */
  from?: string;
  /** The saved path that was moved onto the copy; absent when there was none to move */
  movedPointer?: string;
}

/**
 * Bring a model's file into the own cache, so that runs load it from this
 * filesystem instead of the network or Windows drive another application
 * keeps it on. The copy is checked against the original before it is used, a
 * path saved with `models use` is moved onto it, and later runs take the
 * model from there.
 */
export async function copyModelToCache(
  modelId: string,
  options: { source?: string; locations?: ScanLocation[]; onProgress?: ModelProgressCallback } = {},
): Promise<CopiedModel> {
  const located = await locateModel(modelId, { explicitPath: options.source, locations: options.locations });
  if (!("path" in located)) {
    throw new Error(
      `${located.model.displayName} is not on this machine yet. It is downloaded into the own cache on first use, so there is nothing to copy.`,
    );
  }

  // A file of official size gets the official name; any other keeps its own.
  const found = await identifyModelFile(located.path);
  const target = resolve(join(cacheDirPath(), "transcribe.cpp", found.artifact?.file ?? basename(found.path)));
  const original = await sha256OfFile(located.path);
  const held = (await realpath(target).catch(() => null)) === (await realpath(located.path))
    || (await sha256OfFile(target).catch(() => null)) === original;

  let copied = false;
  if (!held) {
    if (await stat(target).then(() => true, () => false)) {
      throw new Error(`${target} already holds a different file. Remove it, or rename the file to copy, and try again.`);
    }

    await mkdir(dirname(target), { recursive: true });
    const onProgress = options.onProgress;
    if (!onProgress) {
      process.stderr.write(`Copying ${located.model.displayName} (${located.quant}) into the own cache…\n`);
    }
    // The copy lands beside the target and replaces it only once it matches the original.
    const partPath = `${target}.part`;
    try {
      if (onProgress) {
        const totalBytes = located.bytes;
        const report = createProgressReporter(located.model.id, "copy", totalBytes, onProgress);
        report(0, true, "Copying to cache");
        const tracking = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            report(chunk.length);
            callback(null, chunk);
          },
        });
        await pipeline(createReadStream(located.path), tracking, createWriteStream(partPath));
        report(0, true, "Verifying copy");
      } else {
        await copyFile(located.path, partPath);
      }
      // A file on a Windows drive is world-writable as seen from WSL; the copy is not.
      await chmod(partPath, 0o644);
      if ((await sha256OfFile(partPath)) !== original) {
        throw new Error("the copy does not match the original");
      }
      await rename(partPath, target);
    } catch (error) {
      await rm(partPath, { force: true });
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to copy ${located.path} to ${target}: ${reason}`);
    }
    // Runs remember where a search found a model; make the next one look again.
    await invalidateProbeCache(PROBE_CACHE_KEYS.modelsFound);
    copied = true;
  }

  const saved = (await readModelPointers())[located.model.id];
  const movedPointer = saved && saved !== target ? saved : undefined;
  if (movedPointer) await saveModelPointer(located.model.id, target);

  return {
    model: located.model,
    quant: located.quant,
    path: target,
    copied,
    ...(copied ? { from: located.path } : {}),
    ...(movedPointer ? { movedPointer } : {}),
  };
}

/**
 * The copy of one model a run should use: the preferred quantization, from
 * the preferred location. A file whose hash did not match is never picked.
 */
export function pickModel(copies: FoundModel[]): FoundModel | undefined {
  const distance = (copy: FoundModel): [number, number, string] => [
    preference(QUANT_PREFERENCE, copy.quant),
    preference(SOURCE_PREFERENCE, copy.source),
    copy.path,
  ];
  return copies
    .filter((copy) => copy.verification !== "mismatch")
    .sort((a, b) => {
      const left = distance(a);
      const right = distance(b);
      return left[0] - right[0] || left[1] - right[1] || left[2].localeCompare(right[2]);
    })[0];
}

/**
 * The file a run of `modelId` uses, without downloading anything. Order: an
 * explicit path, the saved pointer, then a local copy (the own cache, and the
 * known model locations unless `scan` is off).
 */
export async function locateModel(
  modelId: string,
  options: ResolveOptions & { explicitPath: string },
): Promise<ResolvedModel>;
export async function locateModel(modelId: string, options?: ResolveOptions): Promise<ModelResolution>;
export async function locateModel(
  modelId: string,
  options: ResolveOptions = {},
): Promise<ModelResolution> {
  const model = catalogModel(modelId);
  if (!model) {
    throw new Error(`Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`);
  }

  if (options.explicitPath) {
    return resolvedCopy(requireHoldsWith(await identifyModelFile(options.explicitPath), model), "explicit");
  }

  const pointer = (await readModelPointers())[model.id];
  if (pointer) {
    let found: FoundModel;
    try {
      found = await identifyModelFile(pointer);
    } catch (error) {
      throw new Error(
        `The path saved for '${model.id}' no longer resolves (${error instanceof Error ? error.message : String(error)}). ` +
        `Update it with 'media-transcriber models use ${model.id} <file>'; saved paths live in ${modelPointersFile()}.`,
      );
    }
    return resolvedCopy(requireHoldsWith(found, model), "pointer");
  }

  let found: FoundModel | undefined;
  if (options.scan === false) {
    const artifacts = [...model.artifacts].sort(
      (a, b) => preference(QUANT_PREFERENCE, a.quant) - preference(QUANT_PREFERENCE, b.quant),
    );
    for (const artifact of artifacts) {
      const candidate = await identifyModelFile(
        join(cacheDirPath(), "transcribe.cpp", artifact.file),
      ).catch(() => null);
      if (candidate) {
        found = { ...candidate, source: "own cache" };
        break;
      }
    }
  } else {
    // A copy an earlier scan recorded is used while its file is unchanged: the search is slow on network and Windows mounts.
    const recalled = options.scanResult || options.locations
      ? undefined
      : await recallFoundModel(model.id);
    if (recalled) return resolvedCopy(recalled, recalled.source);
    const scan = options.scanResult ?? await scanModels({ locations: options.locations });
    await rememberFoundModels(scan.models);
    found = pickModel(scan.models.filter((copy) => copy.model.id === model.id));
  }
  if (found) return resolvedCopy(found, found.source);

  const artifact = model.artifacts.find((candidate) => candidate.quant === model.defaultQuant)!;
  return { model, quant: artifact.quant, bytes: artifact.bytes, status: "download", source: "download" };
}

/** A found model with the modification time of its file, which later runs check before trusting the record */
interface RememberedModel extends FoundModel {
  modifiedMs: number;
}

/**
 * The copy of `modelId` an earlier scan found, while its file is unchanged.
 * It spares a run the search, which is slow on network and Windows mounts.
 */
async function recallFoundModel(modelId: string): Promise<FoundModel | undefined> {
  const remembered = await readProbeCache<RememberedModel[]>(PROBE_CACHE_KEYS.modelsFound, () => true);
  if (!remembered) return undefined;

  const unchanged = await Promise.all(
    remembered
      .filter((found) => found.model.id === modelId)
      .map(async (found) => {
        const info = await stat(found.path).catch(() => null);
        return info && info.size === found.bytes && info.mtimeMs === found.modifiedMs ? found : null;
      }),
  );
  return pickModel(unchanged.filter((found): found is RememberedModel => found !== null));
}

async function rememberFoundModels(found: FoundModel[]): Promise<void> {
  const remembered = await Promise.all(
    found.map(async (model) => {
      const info = await stat(model.path).catch(() => null);
      return { ...model, modifiedMs: info?.mtimeMs ?? 0 };
    }),
  );
  await writeProbeCache(PROBE_CACHE_KEYS.modelsFound, remembered);
}

/**
 * The file a run of `modelId` uses, fetched into the own cache when no local
 * copy exists.
 */
export async function resolveModel(modelId: string, options: ResolveOptions = {}): Promise<ResolvedModel> {
  const located = await locateModel(modelId, options);
  if ("path" in located) return located;

  const { model, quant } = located;
  const artifact = model.artifacts.find((candidate) => candidate.quant === quant)!;
  const target = join(cacheDirPath(), "transcribe.cpp", artifact.file);
  await downloadModel(model, artifact, target, options.onProgress);
  await invalidateProbeCache(PROBE_CACHE_KEYS.modelsFound);
  return {
    model,
    quant: artifact.quant,
    bytes: artifact.bytes,
    status: "verified",
    source: "download",
    path: target,
  };
}

/**
 * Download a specific catalog model (and optional quantization) into the own cache.
 * Returns immediately if the official artifact already exists with the expected size.
 */
export async function downloadCatalogModel(
  modelId: string,
  options: { quant?: GgufQuant; onProgress?: ModelProgressCallback } = {},
): Promise<ResolvedModel> {
  const model = catalogModel(modelId);
  if (!model) {
    throw new Error(`Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`);
  }

  const quant = options.quant ?? model.defaultQuant;
  const artifact = model.artifacts.find((candidate) => candidate.quant === quant);
  if (!artifact) {
    const available = model.artifacts.map((candidate) => candidate.quant).join(", ");
    throw new Error(`Quantization '${quant}' is not available for '${model.id}'. Available: ${available}`);
  }

  const target = join(cacheDirPath(), "transcribe.cpp", artifact.file);
  const existing = await stat(target).catch(() => null);
  if (existing && existing.isFile() && existing.size === artifact.bytes) {
    return {
      model,
      quant: artifact.quant,
      bytes: artifact.bytes,
      status: "size-match",
      source: "own cache",
      path: target,
    };
  }

  await downloadModel(model, artifact, target, options.onProgress);
  await invalidateProbeCache(PROBE_CACHE_KEYS.modelsFound);
  return {
    model,
    quant: artifact.quant,
    bytes: artifact.bytes,
    status: "verified",
    source: "download",
    path: target,
  };
}

/**
 * Delete any cached artifact files (`.gguf` and `.gguf.part`) for `modelId`
 * inside the own cache directory and clear the saved pointer if it pointed there.
 */
export async function removeCachedModel(
  modelId: string,
): Promise<{ model: string; removed: string[]; bytesFreed: number; pointerCleared: boolean }> {
  const model = catalogModel(modelId);
  if (!model) {
    throw new Error(`Unknown model '${modelId}'. Supported models: ${CATALOG_MODEL_IDS.join(", ")}`);
  }

  const ownCacheDir = resolve(join(cacheDirPath(), "transcribe.cpp"));
  const removed: string[] = [];
  let bytesFreed = 0;

  for (const artifact of model.artifacts) {
    for (const candidate of [
      join(ownCacheDir, artifact.file),
      join(ownCacheDir, `${artifact.file}.part`),
    ]) {
      const info = await stat(candidate).catch(() => null);
      if (info && info.isFile()) {
        await rm(candidate, { force: true });
        removed.push(candidate);
        bytesFreed += info.size;
      }
    }
  }

  let pointerCleared = false;
  const pointers = await readModelPointers();
  const savedPointer = pointers[model.id];
  if (savedPointer) {
    const resolvedPointer = resolve(savedPointer);
    const rel = relative(ownCacheDir, resolvedPointer);
    const insideOwnCache =
      rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    if (insideOwnCache) {
      if (!removed.includes(resolvedPointer)) {
        const info = await stat(resolvedPointer).catch(() => null);
        if (info && info.isFile()) {
          await rm(resolvedPointer, { force: true });
          removed.push(resolvedPointer);
          bytesFreed += info.size;
        }
      }
      pointerCleared = await deleteModelPointer(model.id);
    }
  }

  if (removed.length > 0 || pointerCleared) {
    await invalidateProbeCache(PROBE_CACHE_KEYS.modelsFound);
  }

  return { model: model.id, removed, bytesFreed, pointerCleared };
}

function createProgressReporter(
  modelId: string,
  action: "download" | "copy",
  totalBytes: number,
  onProgress?: ModelProgressCallback,
  initialBytes = 0,
): (deltaBytes: number, force?: boolean, message?: string) => void {
  let bytes = initialBytes;
  let lastEmitTime = 0;
  let lastEmitBytes = initialBytes;

  return (deltaBytes: number, force = false, message?: string) => {
    bytes += deltaBytes;
    if (!onProgress) return;
    if (force && deltaBytes === 0 && !message && lastEmitTime > 0 && bytes === lastEmitBytes) {
      return;
    }
    const now = Date.now();
    if (
      force ||
      now - lastEmitTime >= PROGRESS_INTERVAL_MS ||
      bytes - lastEmitBytes >= PROGRESS_BYTE_STEP
    ) {
      lastEmitTime = now;
      lastEmitBytes = bytes;
      onProgress({
        model: modelId,
        action,
        bytes,
        totalBytes,
        ...(message ? { message } : {}),
      });
    }
  };
}

async function ensureFreeSpace(dir: string, requiredBytes: number): Promise<void> {
  let availableBytes: number;
  try {
    const fsStats = await statfs(dir);
    availableBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
  } catch {
    return;
  }
  if (!Number.isFinite(availableBytes) || availableBytes < 0) return;
  if (availableBytes < requiredBytes) {
    const neededGb = (requiredBytes / 1024 ** 3).toFixed(2);
    const availableGb = (availableBytes / 1024 ** 3).toFixed(2);
    throw new Error(
      `Not enough free disk space in ${dir}: need ${neededGb} GB, only ${availableGb} GB available.`,
    );
  }
}

/**
 * Fetch an official artifact into the own cache. The body lands in a `.part`
 * file that replaces the target only once its SHA-256 equals the published
 * digest, so an interrupted or corrupted download is never mistaken for a model.
 * Partial `.part` files are resumed via HTTP Range when supported.
 */
async function downloadModel(
  model: CatalogModel,
  artifact: ModelArtifact,
  target: string,
  onProgress?: ModelProgressCallback,
): Promise<void> {
  const url = downloadUrl(model, artifact);
  await mkdir(dirname(target), { recursive: true });

  const partPath = `${target}.part`;
  let existingBytes = 0;
  const partStat = await stat(partPath).catch(() => null);
  if (partStat && partStat.isFile()) {
    if (partStat.size === artifact.bytes) {
      if ((await sha256OfFile(partPath)) === artifact.sha256) {
        await rename(partPath, target);
        onProgress?.({
          model: model.id,
          action: "download",
          bytes: artifact.bytes,
          totalBytes: artifact.bytes,
        });
        return;
      }
      await rm(partPath, { force: true });
    } else if (partStat.size > 0 && partStat.size < artifact.bytes) {
      existingBytes = partStat.size;
    } else {
      await rm(partPath, { force: true });
    }
  }

  const remainingBytes = Math.max(0, artifact.bytes - existingBytes);
  await ensureFreeSpace(dirname(target), remainingBytes + FREE_SPACE_MARGIN_BYTES);

  if (!onProgress) {
    process.stderr.write(
      existingBytes > 0
        ? `Resuming ${model.displayName} (${artifact.quant}) from huggingface.co…\n`
        : `Downloading ${model.displayName} (${artifact.quant}) from huggingface.co…\n`,
    );
  }

  let response = await fetch(
    url,
    existingBytes > 0 ? { headers: { Range: `bytes=${existingBytes}-` } } : undefined,
  );
  if (existingBytes > 0 && response.status === 416) {
    await rm(partPath, { force: true });
    existingBytes = 0;
    response = await fetch(url);
  }
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${artifact.file}: HTTP ${response.status} ${response.statusText}`);
  }

  const resuming = existingBytes > 0 && response.status === 206;
  if (existingBytes > 0 && !resuming) {
    existingBytes = 0;
  }

  const report = createProgressReporter(
    model.id,
    "download",
    artifact.bytes,
    onProgress,
    existingBytes,
  );
  report(0, true, resuming ? "Resuming download" : "Starting download");

  const hash = resuming ? null : createHash("sha256");
  let checksumError = false;
  try {
    const handle = await open(partPath, resuming ? "a" : "w");
    try {
      for await (const rawChunk of response.body as AsyncIterable<Uint8Array>) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          if (bytesWritten <= 0) {
            throw new Error("Short write while saving model download");
          }
          offset += bytesWritten;
        }
        hash?.update(chunk);
        report(chunk.length);
      }
    } finally {
      await handle.close();
    }
    report(0, true);
    const digest = hash ? hash.digest("hex") : await sha256OfFile(partPath);
    if (digest !== artifact.sha256) {
      checksumError = true;
      throw new Error(`SHA-256 mismatch (got ${digest}, expected ${artifact.sha256})`);
    }
    await rename(partPath, target);
  } catch (error) {
    if (checksumError) {
      await rm(partPath, { force: true });
    } else {
      const partial = await stat(partPath).catch(() => null);
      if (!partial || !partial.isFile() || partial.size <= 0 || partial.size >= artifact.bytes) {
        await rm(partPath, { force: true });
      }
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to download ${artifact.file} from ${url}: ${reason}`);
  }
}
