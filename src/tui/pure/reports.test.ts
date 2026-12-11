import { describe, expect, it } from "vitest";
import {
  buildModelsCopyArgs,
  buildModelsDownloadArgs,
  buildModelsForgetArgs,
  buildModelsRemoveArgs,
  buildModelsScanArgs,
  buildModelsUseArgs,
  buildSetupInstallArgs,
  buildSetupPlanArgs,
  buildUpdateCheckArgs,
  buildUpdateInstallArgs,
  parseModelAction,
  parseModelDownload,
  parseModelDownloadProgress,
  parseModelRemove,
  parseScanReport,
  parseSetupInstallEvent,
  parseSetupPlan,
  parseUpdateReport,
} from "./reports.js";

describe("argv builders", () => {
  it("builds models scan with the requested depth and paths", () => {
    expect(buildModelsScanArgs()).toEqual(["models", "scan", "--json"]);
    expect(buildModelsScanArgs({ deep: true })).toEqual(["models", "scan", "--json", "--deep"]);
    expect(buildModelsScanArgs({ verify: true, paths: ["/a", "/b"] }))
      .toEqual(["models", "scan", "--json", "--verify", "--path", "/a", "--path", "/b"]);
  });

  it("builds models use, copy, forget, download, and remove", () => {
    expect(buildModelsUseArgs("parakeet-ultra", "/m/a.gguf"))
      .toEqual(["models", "use", "parakeet-ultra", "/m/a.gguf", "--json"]);
    expect(buildModelsCopyArgs("parakeet-ultra"))
      .toEqual(["models", "copy", "parakeet-ultra", "--json"]);
    expect(buildModelsCopyArgs("parakeet-ultra", "/m/a.gguf"))
      .toEqual(["models", "copy", "parakeet-ultra", "/m/a.gguf", "--json"]);
    expect(buildModelsForgetArgs("parakeet-ultra"))
      .toEqual(["models", "forget", "parakeet-ultra", "--json"]);
    expect(buildModelsDownloadArgs("cohere-transcribe-2.0"))
      .toEqual(["models", "download", "cohere-transcribe-2.0", "--json"]);
    expect(buildModelsDownloadArgs("cohere-transcribe-2.0", "Q8_0"))
      .toEqual(["models", "download", "cohere-transcribe-2.0", "--quant", "Q8_0", "--json"]);
    expect(buildModelsRemoveArgs("cohere-transcribe-2.0"))
      .toEqual(["models", "remove", "cohere-transcribe-2.0", "--json"]);
  });
  it("builds setup, install, and update calls", () => {
    expect(buildSetupPlanArgs("transcribe-cpp")).toEqual(["setup", "transcribe-cpp", "--json"]);
    expect(buildSetupInstallArgs("ffmpeg", "apt")).toEqual(["setup", "ffmpeg", "--install", "apt", "--json"]);
    expect(buildUpdateCheckArgs()).toEqual(["update", "--check", "--json"]);
    expect(buildUpdateInstallArgs()).toEqual(["update", "--json", "-y"]);
  });
});

describe("parseScanReport", () => {
  const scan = {
    models: [{
      model: "cohere-transcribe-2.0", name: "Cohere Transcribe 2.0", quant: "Q8_0",
      bytes: 10, path: "/m/a.gguf", source: "app cache", official: true,
      verification: "verified", saved: true,
    }],
    others: [{ label: "Whisper", format: "bin", bytes: 5, complete: true, location: "home", path: "/w.bin" }],
    pointers: { "cohere-transcribe-2.0": "/m/a.gguf" },
  };

  it("parses the scan shape", () => {
    expect(parseScanReport(JSON.stringify(scan))?.models[0]?.saved).toBe(true);
    expect(parseScanReport(JSON.stringify(scan))?.pointers["cohere-transcribe-2.0"]).toBe("/m/a.gguf");
  });

  it("tolerates a missing pointers map and rejects junk", () => {
    expect(parseScanReport(JSON.stringify({ models: [], others: [] }))?.pointers).toEqual({});
    expect(parseScanReport("junk")).toBeNull();
    expect(parseScanReport(JSON.stringify({ models: [] }))).toBeNull();
  });
});

describe("parseModelAction / parseModelDownload / parseModelRemove", () => {
  it("accepts use, copy, and forget envelopes", () => {
    expect(parseModelAction('{"model":"a","path":"/p","quant":"Q8_0"}')?.path).toBe("/p");
    expect(parseModelAction('{"model":"a","copied":true,"movedPointer":"/old"}')?.movedPointer).toBe("/old");
    expect(parseModelAction('{"model":"a","forgotten":false}')?.forgotten).toBe(false);
    expect(parseModelAction('{"error":"x"}')).toBeNull();
  });

  it("parses model download and remove reports and download progress events", () => {
    expect(parseModelDownload('{"model":"cohere-transcribe-2.0","quant":"Q8_0","path":"/c/m.gguf","bytes":100,"source":"app cache","status":"downloaded"}')?.path)
      .toBe("/c/m.gguf");
    expect(parseModelDownload('{"error":"not_found"}')).toBeNull();

    expect(parseModelRemove('{"model":"cohere-transcribe-2.0","removed":["/c/m.gguf"],"bytesFreed":100,"pointerCleared":true}'))
      .toEqual({ model: "cohere-transcribe-2.0", removed: ["/c/m.gguf"], bytesFreed: 100, pointerCleared: true });
    expect(parseModelRemove('{"model":"cohere-transcribe-2.0"}')).toBeNull();

    expect(parseModelDownloadProgress('{"event":"model_progress","model":"cohere-transcribe-2.0","action":"download","bytes":50,"totalBytes":100}'))
      .toEqual({ event: "model_progress", model: "cohere-transcribe-2.0", action: "download", bytes: 50, totalBytes: 100 });
    expect(parseModelDownloadProgress('{"event":"step_start","file":"a.wav","step":"convert"}')).toBeNull();
  });
});

describe("parseSetupPlan", () => {
  const plan = {
    target: { kind: "backend", name: "whisper-cpp", displayName: "whisper.cpp", experimental: false },
    ffmpeg: { ready: true, missing: [], note: "bundled", info: ["ffmpeg 6.1"], options: [], manualCommands: [] },
    tool: {
      ready: false, error: "not found", installHint: "brew install whisper-cpp",
      note: "weights download automatically", info: ["needs xcode cli tools"],
      options: [], manualCommands: ["brew install whisper-cpp"],
    },
    ready: false,
  };

  it("parses the plan shape and preserves note and info on tool and ffmpeg", () => {
    const parsed = parseSetupPlan(JSON.stringify(plan));
    expect(parsed?.target.name).toBe("whisper-cpp");
    expect(parsed?.ffmpeg.note).toBe("bundled");
    expect(parsed?.ffmpeg.info).toEqual(["ffmpeg 6.1"]);
    expect(parsed?.tool.note).toContain("weights download");
    expect(parsed?.tool.info).toEqual(["needs xcode cli tools"]);
    expect(parsed?.ready).toBe(false);
  });

  it("keeps the models array when present", () => {
    const parsed = parseSetupPlan(JSON.stringify({ ...plan, models: [{ model: { id: "m" }, status: "download" }] }));
    expect(parsed?.models).toHaveLength(1);
  });

  it("rejects junk", () => {
    expect(parseSetupPlan("junk")).toBeNull();
    expect(parseSetupPlan(JSON.stringify({ target: null }))).toBeNull();
  });
});

describe("parseSetupInstallEvent", () => {
  it("parses start, output, and done events", () => {
    expect(parseSetupInstallEvent('{"event":"install_start","command":"uv tool install x"}'))
      .toEqual({ event: "install_start", command: "uv tool install x" });
    expect(parseSetupInstallEvent('{"event":"install_output","line":"resolved 3 packages"}'))
      .toEqual({ event: "install_output", line: "resolved 3 packages" });
    expect(parseSetupInstallEvent('{"event":"install_done","ok":true}'))
      .toEqual({ event: "install_done", ok: true });
    expect(parseSetupInstallEvent('{"event":"install_done","ok":false,"message":"Installer failed with exit code 3."}'))
      .toEqual({ event: "install_done", ok: false, message: "Installer failed with exit code 3." });
  });

  it("rejects foreign and malformed lines", () => {
    expect(parseSetupInstallEvent("installer noise")).toBeNull();
    expect(parseSetupInstallEvent('{"event":"install_start"}')).toBeNull();
    expect(parseSetupInstallEvent('{"event":"install_done","ok":"yes"}')).toBeNull();
  });
});

describe("parseUpdateReport", () => {
  it("parses the update envelope", () => {
    expect(parseUpdateReport('{"current":"1.7.0","latest":"1.7.0","status":"up-to-date","context":"git"}')?.status).toBe("up-to-date");
    expect(parseUpdateReport('{"current":"1.7.0","latest":"1.8.0","status":"available","context":"npm-global"}')?.latest).toBe("1.8.0");
    expect(parseUpdateReport("offline")).toBeNull();
  });
});
