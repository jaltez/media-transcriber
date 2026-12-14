import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../config/schema.js";
import type { TranscriptionBackend } from "../backends/types.js";
import type { ProgressEvent } from "../types/index.js";

vi.mock("./audio-splitter.js", () => ({
  getAudioDuration: vi.fn(async () => 30),
  splitAudio: vi.fn(async () => []),
}));

import {
  calculateSplitParts,
  calculateSplitPartsForConstraints,
  cleanupRunTemp,
  createRunTempFolder,
  effectiveSplitThreshold,
  findInputFiles,
  resolveOutputDirForFile,
  runPipeline,
} from "./orchestrator.js";

describe("calculateSplitParts", () => {
  it("does not over-split exact multiples", () => {
    expect(calculateSplitParts(1200, 600)).toBe(2);
  });

  it("rounds up when there is a remainder", () => {
    expect(calculateSplitParts(1201, 600)).toBe(3);
  });

  it("returns at least one part", () => {
    expect(calculateSplitParts(1, 600)).toBe(1);
  });
});

describe("calculateSplitPartsForConstraints", () => {
  it("uses the duration split count when it is larger", () => {
    expect(calculateSplitPartsForConstraints(1800, 600, 10, 100)).toBe(3);
  });

  it("uses the backend size split count when it is larger", () => {
    expect(calculateSplitPartsForConstraints(300, 600, 250, 100)).toBe(3);
  });

  it("returns one part when no constraint is exceeded", () => {
    expect(calculateSplitPartsForConstraints(300, 600, 50, 100)).toBe(1);
  });
});

describe("effectiveSplitThreshold", () => {
  it("keeps the pipeline default when the backend declares no limit", () => {
    expect(effectiveSplitThreshold(undefined, undefined)).toBe(1200);
  });

  it("lets an explicit threshold win", () => {
    expect(effectiveSplitThreshold(900, undefined)).toBe(900);
    expect(effectiveSplitThreshold(900, 86400)).toBe(900);
  });

  it("uses the backend's own limit by default and caps a larger request", () => {
    expect(effectiveSplitThreshold(undefined, 86400)).toBe(86400);
    expect(effectiveSplitThreshold(7200, 1800)).toBe(1800);
  });
});

describe("resolveOutputDirForFile", () => {
  it("keeps top-level files flat in outputRoot", () => {
    expect(resolveOutputDirForFile("/in/call.mp3", "/in", "/out")).toBe("/out");
  });

  it("mirrors nested relative subdirectories under outputRoot", () => {
    expect(resolveOutputDirForFile("/in/team-a/call.mp3", "/in", "/out")).toBe(
      join("/out", "team-a"),
    );
    expect(resolveOutputDirForFile("/in/2026/q4/call.mp3", "/in", "/out")).toBe(
      join("/out", "2026", "q4"),
    );
  });

  it("returns outputRoot for single-file roots or files outside inputRoot", () => {
    expect(resolveOutputDirForFile("/in/call.mp3", "/in/call.mp3", "/out")).toBe("/out");
    expect(resolveOutputDirForFile("/other/call.mp3", "/in", "/out")).toBe("/out");
  });
});

describe("findInputFiles and runPipeline", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "media-transcriber-orch-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("skips excluded output and temp directories inside inputFolder", async () => {
    const inputDir = join(root, "in");
    const outDir = join(inputDir, "output");
    const tmpDir = join(inputDir, ".temp");
    const subDir = join(inputDir, "nested");
    await mkdir(outDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    await mkdir(subDir, { recursive: true });

    await writeFile(join(inputDir, "root.mp3"), "audio");
    await writeFile(join(subDir, "clip.wav"), "audio");
    await writeFile(join(outDir, "should-skip.mp3"), "audio");
    await writeFile(join(tmpDir, "temp-part.mp3"), "audio");

    const found = await findInputFiles(inputDir, [outDir, tmpDir]);
    expect(found).toEqual([join(subDir, "clip.wav"), join(inputDir, "root.mp3")].sort());
  });

  it("mirrors nested basenames without overwriting, emits 0-based fractions, and preserves sibling temp runs", async () => {
    const inputDir = join(root, "in");
    const outDir = join(inputDir, "out");
    const tempDir = join(inputDir, ".temp");
    const siblingRunDir = join(tempDir, "run-other-process");
    await mkdir(join(inputDir, "a"), { recursive: true });
    await mkdir(join(inputDir, "b"), { recursive: true });
    await mkdir(siblingRunDir, { recursive: true });

    const fileA = join(inputDir, "a", "call.mp3");
    const fileB = join(inputDir, "b", "call.mp3");
    await writeFile(fileA, "audio-a");
    await writeFile(fileB, "audio-b");
    await writeFile(join(siblingRunDir, "keep.mp3"), "concurrent-run");

    const backend: TranscriptionBackend = {
      name: "stub",
      displayName: "Stub",
      defaultModel: "stub-model",
      init() {},
      async checkAvailability() {
        return { available: true, name: "stub" };
      },
      supportedModels() {
        return ["stub-model"];
      },
      capabilities() {
        return {};
      },
      async transcribe({ inputFile, outputDir, onProgress }) {
        await mkdir(outputDir, { recursive: true });
        onProgress?.({ fraction: 0.5 });
        onProgress?.({ fraction: 1 });
        const txtFile = join(outputDir, "out.txt");
        const marker = await readFile(inputFile, "utf-8");
        await writeFile(txtFile, `transcript:${marker}`);
        return { txtFile, srtFile: null, partNumber: 1 };
      },
    };

    const events: ProgressEvent[] = [];
    const result = await runPipeline(
      {
        ...defaultConfig,
        inputFolder: inputDir,
        outputFolder: outDir,
        tempFolder: tempDir,
        outputFormats: ["txt"],
        enhancer: "none",
      },
      backend,
      (event) => events.push(event),
    );

    expect(result.summary.totalFiles).toBe(2);
    expect(result.summary.successful).toBe(2);
    expect(await readFile(join(outDir, "a", "call.txt"), "utf-8")).toBe("transcript:audio-a");
    expect(await readFile(join(outDir, "b", "call.txt"), "utf-8")).toBe("transcript:audio-b");

    const transcribeProgress = events.filter(
      (e): e is Extract<ProgressEvent, { event: "step_progress" }> =>
        e.event === "step_progress" && e.step === "transcribe",
    );
    expect(transcribeProgress.map((e) => e.fraction)).toEqual([0, 0.5, 1, 0, 0.5, 1]);

    // Sibling run directory is untouched while this run's temp directory is cleaned up.
    expect(existsSync(siblingRunDir)).toBe(true);
  });

  it("carries backend warnings into the file result", async () => {
    const inputDir = join(root, "warn-in");
    const outDir = join(inputDir, "out");
    const tempDir = join(inputDir, ".temp");
    await mkdir(inputDir, { recursive: true });
    const file = join(inputDir, "call.mp3");
    await writeFile(file, "audio");

    const backend: TranscriptionBackend = {
      name: "stub",
      displayName: "Stub",
      defaultModel: "stub-model",
      init() {},
      async checkAvailability() {
        return { available: true, name: "stub" };
      },
      supportedModels() {
        return ["stub-model"];
      },
      capabilities() {
        return {};
      },
      async transcribe({ outputDir }) {
        await mkdir(outputDir, { recursive: true });
        const txtFile = join(outputDir, "out.txt");
        await writeFile(txtFile, "partial transcript");
        return {
          txtFile,
          srtFile: null,
          partNumber: 1,
          warnings: ["2:00-2:30 (30s) skipped: the decoder hit its generation cap"],
        };
      },
    };

    const result = await runPipeline(
      {
        ...defaultConfig,
        inputFolder: inputDir,
        outputFolder: outDir,
        tempFolder: tempDir,
        outputFormats: ["txt"],
        enhancer: "none",
      },
      backend,
    );

    expect(result.summary.successful).toBe(1);
    expect(result.files[0]!.warnings).toEqual(["2:00-2:30 (30s) skipped: the decoder hit its generation cap"]);
  });

  it("createRunTempFolder and cleanupRunTemp preserve sibling files in a pre-existing temp folder", async () => {
    const baseTemp = join(root, "temp");
    const preExistingFile = join(baseTemp, "user-keep.txt");
    const siblingDir = join(baseTemp, "user-subfolder");
    await mkdir(siblingDir, { recursive: true });
    await writeFile(preExistingFile, "do not delete");

    const runTemp = await createRunTempFolder(baseTemp);
    const runArtifact = join(runTemp, "work.wav");
    await writeFile(runArtifact, "intermediate");
    expect(existsSync(runArtifact)).toBe(true);

    await cleanupRunTemp(runTemp, baseTemp);

    expect(existsSync(runTemp)).toBe(false);
    expect(existsSync(baseTemp)).toBe(true);
    expect(existsSync(preExistingFile)).toBe(true);
    expect(await readFile(preExistingFile, "utf-8")).toBe("do not delete");
    expect(existsSync(siblingDir)).toBe(true);
  });

  it("cleanupRunTemp removes baseTemp when it becomes empty", async () => {
    const baseTemp = join(root, "fresh-temp");
    const runTemp = await createRunTempFolder(baseTemp);
    await writeFile(join(runTemp, "part.wav"), "intermediate");

    await cleanupRunTemp(runTemp, baseTemp);

    expect(existsSync(runTemp)).toBe(false);
    expect(existsSync(baseTemp)).toBe(false);
  });
});
