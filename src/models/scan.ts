import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { cacheDirPath } from "../deps/cache.js";
import { readGgufHeader } from "./gguf.js";
import { CATALOG_MODEL_IDS, identifyGguf, type CatalogModel, type ModelArtifact } from "./catalog.js";

/** A model file matched to the catalogue */
export interface FoundModel {
  model: CatalogModel;
  quant: string;
  /** The official build this file has the size of; absent for any other size */
  artifact?: ModelArtifact;
  path: string;
  bytes: number;
  /** Label of the location the file was found in */
  source: string;
  /** SHA-256 comparison with the official artifact; absent unless the scan verified hashes */
  verification?: "verified" | "mismatch";
}

/** A speech-model file on this machine that media-transcriber cannot point a backend at */
export interface OtherModelFile {
  label: string;
  format: string;
  bytes: number;
  path: string;
  /** False while a download is still incomplete */
  complete: boolean;
  /** Label of the location the file was found in */
  location: string;
}

export interface ScanResult {
  models: FoundModel[];
  others: OtherModelFile[];
}

/** A place to look for model files */
export interface ScanLocation {
  path: string;
  /** Label reported for the files found here */
  label: string;
  /** A Hugging Face cache: one `models--org--name` folder per model */
  hub?: boolean;
}

export interface ScanOptions {
  /** Search these places instead of the default cache locations (none when empty) */
  locations?: ScanLocation[];
  /** Crawl the home folder (and the Windows profiles visible under WSL) on top of the known cache locations */
  deep?: boolean;
  /** Directories to crawl; replaces the default deep roots when given */
  paths?: string[];
  /** Hash every candidate and compare it with the official artifact */
  verify?: boolean;
}

/** Model families and file names that mark a path as speech-to-text */
const ASR_KEYWORDS = [
  "whisper",
  "parakeet",
  "cohere-transcribe",
  "cohere_asr",
  "voxtral",
  "granite-speech",
  "-speech-",
  "sensevoice",
  "moonshine",
  "qwen3-asr",
  "deepspeech",
  "asr",
];

const MODEL_EXTENSIONS: Record<string, true> = {
  ".gguf": true,
  ".safetensors": true,
  ".nemo": true,
  ".onnx": true,
  ".pt": true,
  ".pth": true,
  ".bin": true,
  ".tflite": true,
};

/** Directories that hold build output, package caches or browser caches, never model downloads */
const SKIP_DIRECTORIES: Record<string, true> = {
  "node_modules": true,
  ".git": true,
  ".svn": true,
  ".hg": true,
  "__pycache__": true,
  "site-packages": true,
  "dist-packages": true,
  "$recycle.bin": true,
  "system volume information": true,
  "windows": true,
  "winsxs": true,
  "temp": true,
  "cache": true,
  "code cache": true,
  "gpucache": true,
  "cacheddata": true,
  "cachedextensionvsixs": true,
  "ms-playwright": true,
  ".npm": true,
  ".pnpm-store": true,
  ".cargo": true,
  ".rustup": true,
  ".gradle": true,
  ".nuget": true,
  ".bun": true,
};

const WINDOWS_SYSTEM_PROFILES: Record<string, true> = {
  "all users": true,
  "default": true,
  "default user": true,
  "public": true,
  "desktop.ini": true,
};

/** Where unix-like systems keep per-application data (Windows uses AppData instead) */
const UNIX_APP_DATA = process.platform === "darwin" ? ["Library", "Application Support"] : [".local", "share"];

const HF_HUB = join(".cache", "huggingface", "hub");

function hasAsrKeyword(path: string): boolean {
  const lower = path.toLowerCase();
  return ASR_KEYWORDS.some((keyword) => lower.includes(keyword));
}

function isPartialDownload(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".part") || lower.endsWith(".incomplete");
}

async function fileSize(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

async function listDirectory(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Windows user profiles this process can reach: the native one on Windows,
 * and the ones a WSL distro mounts under /mnt/c otherwise.
 */
async function windowsProfiles(): Promise<string[]> {
  if (process.platform === "win32") {
    return process.env["USERPROFILE"] ? [process.env["USERPROFILE"]] : [];
  }
  if (process.platform !== "linux") return [];

  const mounted = "/mnt/c/Users";
  const entries = await listDirectory(mounted);
  return entries
    .filter((name) => !WINDOWS_SYSTEM_PROFILES[name.toLowerCase()])
    .map((name) => join(mounted, name));
}

/**
 * Describe a GGUF file by its header, or explain why media-transcriber cannot
 * use it.
 */
export async function identifyModelFile(path: string): Promise<FoundModel> {
  const size = await fileSize(path);
  if (size === null) throw new Error(`Model file not found: ${path}`);

  const header = await readGgufHeader(path);
  if (!header) throw new Error(`Not a GGUF model file: ${path}`);

  const identified = identifyGguf(header, size);
  if (!identified) {
    throw new Error(
      `${path} holds "${header.name}" (${header.architecture}), which media-transcriber cannot run. ` +
      `Supported models: ${CATALOG_MODEL_IDS.join(", ")}`,
    );
  }

  return {
    model: identified.model,
    quant: identified.quant,
    path,
    bytes: size,
    source: "explicit",
    ...(identified.artifact ? { artifact: identified.artifact } : {}),
  };
}

/**
 * Find the catalogue models on this machine and, alongside them, the other
 * speech-model files that live here (including interrupted downloads).
 *
 * The known cache locations are always checked; `deep` adds a crawl.
 */
export async function scanModels(options: ScanOptions = {}): Promise<ScanResult> {
  const models = new Map<string, FoundModel>();
  const others = new Map<string, OtherModelFile>();
  const seen = new Set<string>();

  /** Record a file once per real path: symlinked caches reach the same file twice. */
  const remember = async <T>(target: Map<string, T>, path: string, value: T): Promise<boolean> => {
    const real = await realpath(path).catch(() => null);
    if (!real || seen.has(real)) return false;
    seen.add(real);
    target.set(real, value);
    return true;
  };

  /**
   * Classify a GGUF file. Returns true only for a catalogue model; an unknown
   * speech model is listed on its own unless it sits in a cache repository,
   * which is listed as a whole.
   */
  const inspectGguf = async (path: string, source: string, listUnknown = true): Promise<boolean> => {
    const size = await fileSize(path);
    if (size === null) return false;
    const header = await readGgufHeader(path);
    if (!header) return false;

    const identified = identifyGguf(header, size);
    if (identified) {
      return remember(models, path, {
        model: identified.model,
        quant: identified.quant,
        path,
        bytes: size,
        source,
        ...(identified.artifact ? { artifact: identified.artifact } : {}),
      });
    }
    if (listUnknown && hasAsrKeyword(path)) {
      await remember(others, path, {
        label: basename(path),
        format: "GGUF",
        bytes: size,
        path,
        complete: true,
        location: source,
      });
    }
    return false;
  };

  const inspectFile = async (path: string, source: string): Promise<void> => {
    const name = basename(path);
    if (name.toLowerCase().endsWith(".gguf")) {
      await inspectGguf(path, source);
      return;
    }
    if (!hasAsrKeyword(path)) return;

    const size = await fileSize(path);
    if (size === null) return;
    const extension = extname(name.toLowerCase());
    if (isPartialDownload(name)) {
      const label = name.replace(/\.(sync\.part|part|incomplete)$/i, "");
      await remember(others, path, {
        label,
        format: extname(label).slice(1) || "download",
        bytes: size,
        path,
        complete: false,
        location: source,
      });
    } else if (MODEL_EXTENSIONS[extension]) {
      await remember(others, path, {
        label: name,
        format: extension.slice(1),
        bytes: size,
        path,
        complete: true,
        location: source,
      });
    }
  };

  /** One `models--org--name` folder of a Hugging Face cache: blobs by hash, snapshots by name. */
  const inspectHubRepo = async (repoDir: string, label: string): Promise<void> => {
    const repo = basename(repoDir).slice("models--".length).replace("--", "/");
    const files = new Set<string>();
    let completeBytes = 0;
    let partialBytes = 0;
    let usable = false;

    const snapshots = join(repoDir, "snapshots");
    for (const revision of await listDirectory(snapshots)) {
      const dir = join(snapshots, revision);
      for (const name of await listDirectory(dir)) {
        const path = join(dir, name);
        const realFile = await realpath(path).catch(() => null);
        const size = await fileSize(path);
        if (!realFile || size === null || files.has(realFile)) continue;
        files.add(realFile);
        completeBytes += size;
        if (name.toLowerCase().endsWith(".gguf")) {
          usable = (await inspectGguf(path, label, false)) || usable;
        }
      }
    }
    for (const name of await listDirectory(join(repoDir, "blobs"))) {
      if (isPartialDownload(name)) partialBytes += (await fileSize(join(repoDir, "blobs", name))) ?? 0;
    }

    // A repository that yielded a usable model is accounted for; the rest is listed for visibility.
    if (usable || !hasAsrKeyword(repo)) return;
    await remember(others, repoDir, {
      label: repo,
      format: "HF cache",
      bytes: completeBytes + partialBytes,
      path: repoDir,
      complete: partialBytes === 0 && files.size > 0,
      location: label,
    });
  };

  // Model folders are flat; Hugging Face caches are scanned per repository.
  const locations = options.locations ?? (await knownLocations());
  // Listings are latency-bound (network and 9p mounts), so inspect in parallel.
  await Promise.all(
    locations.filter((location) => !location.hub).map(async (folder) => {
      const names = await listDirectory(folder.path);
      await Promise.all(names.map((name) => inspectFile(join(folder.path, name), folder.label)));
    }),
  );
  const hubs = await Promise.all(
    locations.filter((location) => location.hub).map(async (location) => ({
      label: location.label,
      real: await realpath(location.path).catch(() => null),
    })),
  );
  const hubsSeen = new Set<string>();
  const repositories: Array<{ dir: string; label: string }> = [];
  for (const hub of hubs) {
    const real = hub.real;
    if (!real || hubsSeen.has(real)) continue;
    hubsSeen.add(real);
    const repos = await listDirectory(real);
    repositories.push(...repos.filter((name) => name.startsWith("models--")).map((name) => ({ dir: join(real, name), label: hub.label })));
  }
  await Promise.all(repositories.map((repo) => inspectHubRepo(repo.dir, repo.label)));

  if (options.deep || (options.paths && options.paths.length > 0)) {
    const roots = options.paths?.length
      ? options.paths
      : [homedir(), ...(await windowsProfiles())];
    const pending = roots.map((root) => resolve(root));

    // Directory listings are latency-bound (network and 9p mounts especially), so crawl in parallel.
    const workers = Array.from({ length: 16 }, async () => {
      while (pending.length > 0) {
        const dir = pending.pop()!;
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          const path = join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) {
            if (SKIP_DIRECTORIES[entry.name.toLowerCase()]) continue;
            if (entry.name.startsWith("models--") && basename(dir).toLowerCase() === "hub") {
              await inspectHubRepo(path, "HF cache");
            } else {
              pending.push(path);
            }
            continue;
          }
          if (!entry.isFile()) continue;
          const extension = extname(entry.name.toLowerCase());
          if (
            extension === ".gguf" ||
            isPartialDownload(entry.name) ||
            (MODEL_EXTENSIONS[extension] && hasAsrKeyword(path))
          ) {
            await inspectFile(path, "deep scan");
          }
        }
      }
    });
    await Promise.all(workers);
  }

  if (options.verify) {
    await Promise.all(
      [...models.values()]
        .filter((found) => found.artifact)
        .map(async (found) => {
          found.verification =
            (await sha256OfFile(found.path)) === found.artifact!.sha256 ? "verified" : "mismatch";
        }),
    );
  }

  return { models: [...models.values()], others: [...others.values()] };
}

/** The places applications keep models: Hugging Face caches and per-application model folders. */
async function knownLocations(): Promise<ScanLocation[]> {
  const hubOverrides = [
    process.env["HF_HUB_CACHE"],
    process.env["HUGGINGFACE_HUB_CACHE"],
    process.env["HF_HOME"] && join(process.env["HF_HOME"], "hub"),
  ].filter((hub): hub is string => Boolean(hub));
  const hubs = [join(homedir(), HF_HUB), ...hubOverrides].map((path) => ({
    path,
    label: "HF cache",
    hub: true,
  }));
  const locations: ScanLocation[] = [
    { path: join(cacheDirPath(), "transcribe.cpp"), label: "own cache" },
    { path: join(cacheDirPath(), "whisper.cpp"), label: "whisper.cpp cache" },
    { path: join(homedir(), ".cache", "whisper"), label: "Whisper cache" },
  ];
  const profiles: Array<{ path: string; windows: boolean }> = [
    { path: homedir(), windows: process.platform === "win32" },
    ...(await windowsProfiles()).map((path) => ({ path, windows: true })),
  ];

  for (const profile of profiles) {
    hubs.push({ path: join(profile.path, HF_HUB), label: "HF cache", hub: true });
    const roaming = profile.windows
      ? join(profile.path, "AppData", "Roaming")
      : join(profile.path, ...UNIX_APP_DATA);
    // Handy, a dictation app built on transcribe.cpp, keeps its models next to its settings.
    locations.push({ path: join(roaming, "com.pais.handy", "models"), label: "Handy" });
    // Other desktop apps keep downloaded models in "<app data>/<app>/models".
    const appData = profile.windows
      ? join(profile.path, "AppData", "Local")
      : join(profile.path, ...UNIX_APP_DATA);
    const apps = await listDirectory(appData);
    await Promise.all(
      apps.map(async (app) => {
        const path = join(appData, app, "models");
        if (await fileSize(path) !== null) locations.push({ path, label: "app folder" });
      }),
    );
  }

  return [...locations, ...hubs];
}
