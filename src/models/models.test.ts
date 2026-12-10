import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CATALOG_MODEL_IDS, catalogModel, identifyGguf } from "./catalog.js";
import { parseGgufHeader, readGgufHeader } from "./gguf.js";
import { scanModels, type ScanLocation } from "./scan.js";
import { copyModelToCache, locateModel, pickModel, readModelPointers, saveModelPointer } from "./resolve.js";
import type { FoundModel } from "./scan.js";

const STRING = 8;
const ARRAY = 9;

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function u64(value: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

function ggufString(text: string): Buffer {
  return Buffer.concat([u64(Buffer.byteLength(text)), Buffer.from(text, "utf-8")]);
}

function gguf(version: number, ...kvs: Array<[key: string, type: number, value: Buffer]>): Buffer {
  const header = Buffer.alloc(24);
  header.write("GGUF", 0, "ascii");
  header.writeUInt32LE(version, 4);
  header.writeBigUInt64LE(1n, 8);
  header.writeBigUInt64LE(BigInt(kvs.length), 16);
  return Buffer.concat([
    header,
    ...kvs.map(([key, type, value]) => Buffer.concat([ggufString(key), u32(type), value])),
  ]);
}

/** A GGUF image with only the keys that identify a model; tensor data is left out. */
function modelHeader(architecture: string, name: string, fileType = 7): Buffer {
  return gguf(
    3,
    ["general.architecture", STRING, ggufString(architecture)],
    ["general.languages", ARRAY, Buffer.concat([u32(STRING), u64(2), ggufString("en"), ggufString("de")])],
    ["general.file_type", 4, u32(fileType)],
    ["general.name", STRING, ggufString(name)],
  );
}

describe("parseGgufHeader", () => {
  it("reads the identifying keys and skips every other value type", () => {
    const header = parseGgufHeader(
      gguf(
        3,
        ["general.architecture", STRING, ggufString("parakeet")],
        ["a.u8", 0, Buffer.from([1])],
        ["a.i8", 1, Buffer.from([-1])],
        ["a.u16", 2, Buffer.alloc(2)],
        ["a.i16", 3, Buffer.alloc(2)],
        ["a.i32", 5, Buffer.alloc(4)],
        ["a.f32", 6, Buffer.alloc(4)],
        ["a.bool", 7, Buffer.from([1])],
        ["a.u64", 10, u64(1)],
        ["a.i64", 11, Buffer.alloc(8)],
        ["a.f64", 12, Buffer.alloc(8)],
        ["a.numbers", ARRAY, Buffer.concat([u32(4), u64(3), u32(1), u32(2), u32(3)])],
        ["general.file_type", 4, u32(18)],
        ["general.name", STRING, ggufString("Parakeet Ultra")],
      ),
    );
    expect(header).toEqual({ architecture: "parakeet", name: "Parakeet Ultra", fileType: 18 });
  });

  it("accepts GGUF version 2 and rejects other files", () => {
    expect(parseGgufHeader(modelHeader("parakeet", "Parakeet Ultra"))).not.toBeNull();
    const version2 = modelHeader("parakeet", "Parakeet Ultra");
    version2.writeUInt32LE(2, 4);
    expect(parseGgufHeader(version2)).toEqual({ architecture: "parakeet", name: "Parakeet Ultra", fileType: 7 });

    expect(parseGgufHeader(Buffer.from("not a model file at all"))).toBeNull();
    const future = modelHeader("parakeet", "Parakeet Ultra");
    future.writeUInt32LE(99, 4);
    expect(parseGgufHeader(future)).toBeNull();
  });

  it("reports truncation while the buffer ends before the identifying keys", () => {
    const header = modelHeader("parakeet", "Parakeet Ultra");
    expect(parseGgufHeader(header.subarray(0, 12))).toBe("truncated");
    expect(parseGgufHeader(header.subarray(0, header.length - 4))).toBe("truncated");
  });
});

describe("readGgufHeader", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "media-transcriber-gguf-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads past a large tokenizer array to find the keys", async () => {
    const tokens = Buffer.concat([u32(STRING), u64(40000), ...Array.from({ length: 40000 }, () => ggufString("token"))]);
    const file = join(dir, "large-header.gguf");
    await writeFile(
      file,
      gguf(
        3,
        ["general.architecture", STRING, ggufString("cohere_v2")],
        ["tokenizer.ggml.tokens", ARRAY, tokens],
        ["general.file_type", 4, u32(7)],
        ["general.name", STRING, ggufString("Cohere Transcribe 2.0")],
      ),
    );

    expect(await readGgufHeader(file)).toEqual({
      architecture: "cohere_v2",
      name: "Cohere Transcribe 2.0",
      fileType: 7,
    });
  });

  it("returns null for missing and non-GGUF files", async () => {
    const file = join(dir, "weights.bin");
    await writeFile(file, Buffer.alloc(4096, 0xab));
    expect(await readGgufHeader(file)).toBeNull();
    expect(await readGgufHeader(join(dir, "absent.gguf"))).toBeNull();
  });
});

describe("identifyGguf", () => {
  const cohere = { architecture: "cohere_v2", name: "Cohere Transcribe 2.0", fileType: 7 };

  it("matches a model by architecture and name and its quantization by official size", () => {
    const identified = identifyGguf(cohere, 2352361856);
    expect(identified?.model.id).toBe("cohere-transcribe-2.0");
    expect(identified?.quant).toBe("Q8_0");
    expect(identified?.artifact?.sha256).toBe(catalogModel("cohere-transcribe-2.0")!.artifacts[2]!.sha256);
  });

  it("tells equally sized BF16 and F16 builds apart by the type tag", () => {
    expect(identifyGguf({ ...cohere, fileType: 32 }, 4343263616)?.quant).toBe("BF16");
    expect(identifyGguf({ ...cohere, fileType: 1 }, 4343263616)?.quant).toBe("F16");
  });

  it("labels a size that is not official by the type tag, without an artifact", () => {
    const identified = identifyGguf({ ...cohere, fileType: 18 }, 123456);
    expect(identified?.quant).toBe("Q6_K");
    expect(identified?.artifact).toBeUndefined();
  });

  it("does not match models outside the catalogue", () => {
    expect(identifyGguf({ architecture: "llama", name: "Llama 3", fileType: 1 }, 1)).toBeNull();
    expect(identifyGguf({ architecture: "parakeet", name: "Parakeet TDT 0.6B v3", fileType: 7 }, 1)).toBeNull();
  });
});

describe("pickModel", () => {
  const copy = (model: string, quant: string, source: string, verification?: "mismatch"): FoundModel => ({
    model: catalogModel(model)!,
    quant,
    path: `/${source}/${model}-${quant}.gguf`,
    bytes: 1,
    source,
    ...(verification ? { verification } : {}),
  });

  it("prefers Q8_0, then the nearest location", () => {
    const chosen = pickModel([
      copy("parakeet-ultra", "BF16", "own cache"),
      copy("parakeet-ultra", "Q4_K_M", "own cache"),
      copy("parakeet-ultra", "Q8_0", "deep scan"),
      copy("parakeet-ultra", "Q8_0", "HF cache"),
    ]);
    expect(chosen).toMatchObject({ quant: "Q8_0", source: "HF cache" });
  });

  it("never picks a file whose hash did not match the official one", () => {
    const chosen = pickModel([copy("parakeet-ultra", "Q8_0", "own cache", "mismatch")]);
    expect(chosen).toBeUndefined();
  });
});

describe("scanModels and locateModel", () => {
  let root: string;
  let hub: string;
  let app: string;
  let previousCacheDir: string | undefined;
  let locations: ScanLocation[];

  /** A model file whose size is exactly the official artifact's (sparse: it takes no disk space). */
  async function officialSized(path: string, header: Buffer, bytes: number): Promise<void> {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, header);
    await truncate(path, bytes);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "media-transcriber-models-"));
    hub = join(root, "hub");
    app = join(root, "hex", "models");
    previousCacheDir = process.env["MEDIA_TRANSCRIBER_CACHE_DIR"];
    process.env["MEDIA_TRANSCRIBER_CACHE_DIR"] = join(root, "cache");
    locations = [
      { path: hub, label: "HF cache", hub: true },
      { path: app, label: "app folder" },
    ];

    await officialSized(
      join(hub, "models--handy-computer--cohere-transcribe-2.0-nano-gguf", "snapshots", "5c711e6", "cohere-transcribe-2.0-nano-Q4_K_M.gguf"),
      modelHeader("cohere_v2", "Cohere Transcribe 2.0 nano", 15),
      334728224,
    );
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "cohere-transcribe-2.0-Q8_0.gguf"), modelHeader("cohere_v2", "Cohere Transcribe 2.0"));
    await writeFile(join(app, "parakeet-tdt-0.6b-v3-Q8_0.gguf"), modelHeader("parakeet", "Parakeet TDT 0.6B v3"));
    await writeFile(join(app, "cohere-transcribe-2.0-Q8_0.gguf.part"), "half");
    // A model media-transcriber cannot run, and an interrupted download, in other caches.
    await mkdir(join(hub, "models--Systran--faster-whisper-small", "snapshots", "abc"), { recursive: true });
    await writeFile(join(hub, "models--Systran--faster-whisper-small", "snapshots", "abc", "model.bin"), "weights");
    await mkdir(join(hub, "models--handy-computer--cohere-transcribe-03-2026-gguf", "blobs"), { recursive: true });
    await writeFile(join(hub, "models--handy-computer--cohere-transcribe-03-2026-gguf", "blobs", "14d02f1a.sync.part"), "half");
  });

  afterEach(async () => {
    if (previousCacheDir === undefined) delete process.env["MEDIA_TRANSCRIBER_CACHE_DIR"];
    else process.env["MEDIA_TRANSCRIBER_CACHE_DIR"] = previousCacheDir;
    await rm(root, { recursive: true, force: true });
  });

  it("finds catalogue models and lists the other speech models beside them", async () => {
    const scan = await scanModels({ locations });

    expect(scan.models.map((found) => [found.model.id, found.quant, found.source, Boolean(found.artifact)])).toEqual([
      ["cohere-transcribe-2.0", "Q8_0", "app folder", false],
      ["cohere-transcribe-2.0-nano", "Q4_K_M", "HF cache", true],
    ]);
    // Directory listings come back in filesystem order; compare sorted.
    expect(
      scan.others
        .map((other) => `${other.label} | ${other.complete} | ${other.location}`)
        .sort(),
    ).toEqual([
      "Systran/faster-whisper-small | true | HF cache",
      "cohere-transcribe-2.0-Q8_0.gguf | false | app folder",
      "handy-computer/cohere-transcribe-03-2026-gguf | false | HF cache",
      "parakeet-tdt-0.6b-v3-Q8_0.gguf | true | app folder",
    ]);
  });

  it("lists a model once when a cache is reachable through two paths", async () => {
    const link = join(root, "hub-link");
    await symlink(hub, link, "dir");

    const scan = await scanModels({ locations: [{ path: link, label: "HF cache", hub: true }, ...locations] });
    expect(scan.models.filter((found) => found.model.id === "cohere-transcribe-2.0-nano")).toHaveLength(1);
  });

  it("flags a file of official size whose content differs when asked to verify", async () => {
    const scan = await scanModels({ locations, verify: true });
    const nano = scan.models.find((found) => found.model.id === "cohere-transcribe-2.0-nano")!;
    expect(nano.verification).toBe("mismatch");
    expect(scan.models.find((found) => found.model.id === "cohere-transcribe-2.0")!.verification).toBeUndefined();
  }, 20000);

  it("resolves each model to its local copy or to a download", async () => {
    expect(await locateModel("cohere-transcribe-2.0-nano", { locations })).toMatchObject({
      status: "size-match",
      quant: "Q4_K_M",
      source: "HF cache",
    });
    expect(await locateModel("cohere-transcribe-2.0", { locations })).toMatchObject({
      status: "unverified",
      source: "app folder",
    });
    expect(await locateModel("parakeet-ultra", { locations })).toEqual({
      model: catalogModel("parakeet-ultra"),
      quant: "Q8_0",
      bytes: 740363168,
      status: "download",
      source: "download",
    });
  });

  it("takes the file named explicitly, and refuses one that holds another model", async () => {
    const cohere = join(app, "cohere-transcribe-2.0-Q8_0.gguf");
    expect(await locateModel("cohere-transcribe-2.0", { explicitPath: cohere })).toMatchObject({
      status: "unverified",
      source: "explicit",
    });
    await expect(locateModel("parakeet-ultra", { explicitPath: cohere })).rejects.toThrow(
      /holds Cohere Transcribe 2\.0 \(2B\), not Parakeet Ultra \(0\.6B\)/,
    );
    await expect(locateModel("parakeet-ultra", { explicitPath: join(root, "missing.gguf") })).rejects.toThrow(
      /Model file not found/,
    );
  });

  it("prefers a saved path, and says so when that path is gone", async () => {
    const file = join(root, "elsewhere", "parakeet-ultra-Q8_0.gguf");
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await writeFile(file, modelHeader("parakeet", "Parakeet Ultra"));
    await saveModelPointer("parakeet-ultra", file);

    expect(await locateModel("parakeet-ultra", { locations: [] })).toMatchObject({
      status: "unverified",
      source: "pointer",
      path: file,
    });

    await rm(file);
    await expect(locateModel("parakeet-ultra", { locations: [] })).rejects.toThrow(/no longer resolves/);
  });

  it("falls back to the own cache when the search is off", async () => {
    const nano = modelHeader("cohere_v2", "Cohere Transcribe 2.0 nano");
    await mkdir(join(root, "cache", "transcribe.cpp"), { recursive: true });
    await writeFile(join(root, "cache", "transcribe.cpp", "cohere-transcribe-2.0-nano-Q8_0.gguf"), nano);

    expect(await locateModel("cohere-transcribe-2.0-nano", { scan: false })).toMatchObject({
      status: "unverified",
      source: "own cache",
    });
    expect(await locateModel("parakeet-ultra", { scan: false })).toMatchObject({ status: "download" });
  });

  it("rejects a model id outside the catalogue", async () => {
    await expect(locateModel("whisper-large-v3", { locations: [] })).rejects.toThrow(
      new RegExp(`Supported models: ${CATALOG_MODEL_IDS.join(", ")}`),
    );
  });

  it("copies the file a run would use into the own cache, where later runs take it from", async () => {
    const target = join(root, "cache", "transcribe.cpp", "cohere-transcribe-2.0-Q8_0.gguf");
    const original = join(app, "cohere-transcribe-2.0-Q8_0.gguf");
    await chmod(original, 0o777);

    expect(await copyModelToCache("cohere-transcribe-2.0", { locations })).toMatchObject({
      copied: true,
      path: target,
      quant: "Q8_0",
      from: original,
    });
    expect(await readFile(target)).toEqual(modelHeader("cohere_v2", "Cohere Transcribe 2.0"));
    if (process.platform !== "win32") expect((await stat(target)).mode & 0o777).toBe(0o644);
    // A later run searches the own cache too, and prefers it over the original location.
    const withOwnCache: ScanLocation[] = [{ path: join(root, "cache", "transcribe.cpp"), label: "own cache" }, ...locations];
    expect(await locateModel("cohere-transcribe-2.0", { locations: withOwnCache })).toMatchObject({ source: "own cache", path: target });
    expect(await copyModelToCache("cohere-transcribe-2.0", { locations: withOwnCache })).toMatchObject({ copied: false, path: target });
  });

  it("copies a named file and moves a saved path onto the copy", async () => {
    const file = join(root, "elsewhere", "parakeet-ultra-Q8_0.gguf");
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await writeFile(file, modelHeader("parakeet", "Parakeet Ultra"));
    await saveModelPointer("parakeet-ultra", file);
    const target = join(root, "cache", "transcribe.cpp", "parakeet-ultra-Q8_0.gguf");

    expect(await copyModelToCache("parakeet-ultra", { locations: [] })).toMatchObject({
      copied: true,
      path: target,
      movedPointer: file,
    });
    expect((await readModelPointers())["parakeet-ultra"]).toBe(target);
    expect(await locateModel("parakeet-ultra", { locations: [] })).toMatchObject({ source: "pointer", path: target });
  });

  it("refuses to replace a different file that already carries the target name", async () => {
    const target = join(root, "cache", "transcribe.cpp", "cohere-transcribe-2.0-Q8_0.gguf");
    const different = modelHeader("cohere_v2", "Cohere Transcribe 2.0", 18);
    const elsewhere = join(root, "elsewhere", "cohere-transcribe-2.0-Q8_0.gguf");
    await mkdir(join(root, "cache", "transcribe.cpp"), { recursive: true });
    await writeFile(target, different);
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await writeFile(elsewhere, modelHeader("cohere_v2", "Cohere Transcribe 2.0"));

    await expect(copyModelToCache("cohere-transcribe-2.0", { source: elsewhere })).rejects.toThrow(/already holds a different file/);
    expect(await readFile(target)).toEqual(different);
    expect(existsSync(`${target}.part`)).toBe(false);
  });

  it("explains when the model is not on this machine", async () => {
    await expect(copyModelToCache("parakeet-ultra", { locations: [] })).rejects.toThrow(/not on this machine yet/);
  });
});

describe("deep scan", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "media-transcriber-deep-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("crawls nested folders, skips build and cache folders, and reports other speech models", async () => {
    const skipped = join(root, "project", "node_modules", "vendor");
    const nested = join(root, "project", "recordings", "models");
    await mkdir(skipped, { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(join(skipped, "parakeet-ultra-Q8_0.gguf"), modelHeader("parakeet", "Parakeet Ultra"));
    await writeFile(join(nested, "parakeet-ultra-Q8_0.gguf"), modelHeader("parakeet", "Parakeet Ultra"));
    await writeFile(join(nested, "whisper-large.pt"), "weights");
    await writeFile(join(nested, "notes.txt"), "not a model");
    await writeFile(join(nested, "llama.gguf"), modelHeader("llama", "Llama 3"));

    const scan = await scanModels({ deep: true, paths: [root], locations: [] });
    expect(scan.models.map((found) => [found.model.id, found.source, found.path])).toEqual([
      ["parakeet-ultra", "deep scan", join(nested, "parakeet-ultra-Q8_0.gguf")],
    ]);
    expect(scan.others.map((other) => other.label)).toEqual(["whisper-large.pt"]);
  });
});
