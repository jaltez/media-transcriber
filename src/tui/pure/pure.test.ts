import { describe, it, expect } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fuzzyFilter, fuzzyScore } from "./fuzzy.js";
import { expandHome, parsePastedPaths, splitPathTokens } from "./paste-paths.js";
import { DEFAULT_SETTINGS } from "../../config/settings.js";
import {
  buildDoctorArgs,
  buildEnhanceArgs,
  buildTranscribeArgs,
  enhanceFormFromSettings,
  enhancementReportPath,
  describeProgressEvent,
  formatElapsed,
  meter,
  parseProgressLine,
  parseRunOutcome,
  progressFraction,
  settingsFromForms,
  stepLine,
  transcribeFormFromSettings,
  truncateEnd,
  truncateStart,
  type TranscribeForm,
} from "./args.js";
import { parseDoctorReport } from "./reports.js";
import {
  compactPath,
  fitBorderTitle,
  formatBytes,
  listDirectory,
  MAX_STATED_ENTRIES,
  pendingTargets,
  resetForRerun,
  scanMediaFiles,
  stageInto,
  unstagePath,
} from "./queue.js";

describe("fuzzyScore", () => {
  it("matches subsequences case-insensitively and rejects non-subsequences", () => {
    expect(fuzzyScore("abc", "/home/a/Bc.wav")).not.toBeNull();
    expect(fuzzyScore("xyz", "/home/a/Bc.wav")).toBeNull();
  });

  it("scores empty queries as a neutral match", () => {
    expect(fuzzyScore("", "anything")).toBe(0);
  });

  it("prefers basename hits over directory hits", () => {
    const basenameHit = fuzzyScore("interv", "/a/b/c/interview.mp3")!;
    const dirHit = fuzzyScore("a/b", "/a/b/interview.mp3")!;
    expect(basenameHit).toBeGreaterThan(dirHit);
  });
});

describe("fuzzyFilter", () => {
  it("filters and ranks by score", () => {
    const items = ["/music/zeppelin.wav", "/talks/interview.mp3", "/noise/aiff.txt"];
    const result = fuzzyFilter("interv", items, (p) => p);
    expect(result.map((r) => r.item)).toEqual(["/talks/interview.mp3"]);
  });

  it("keeps all items for an empty query in input order", () => {
    const items = ["b.wav", "a.wav"];
    expect(fuzzyFilter("", items, (p) => p).map((r) => r.item)).toEqual(items);
  });
});

describe("splitPathTokens", () => {
  const probes = {
    exists: (p: string) => ["/a/interview.mp3", "/b/interview.mp3", "/data dir/clip.wav"].includes(p),
    isFile: () => true,
  };

  it("splits newline-separated paths and strips quotes", () => {
    const text = '/a/interview.mp3\n"/data dir/clip.wav"\n';
    expect(splitPathTokens(text, probes)).toEqual(["/a/interview.mp3", "/data dir/clip.wav"]);
  });

  it("splits space-separated tokens only when every part exists", () => {
    const both = "/a/interview.mp3 /b/interview.mp3";
    expect(splitPathTokens(both, probes)).toEqual(["/a/interview.mp3", "/b/interview.mp3"]);
    const spacedSingle = "/data dir/clip.wav";
    expect(splitPathTokens(spacedSingle, probes)).toEqual(["/data dir/clip.wav"]);
  });
});

describe("parsePastedPaths", () => {
  it("classifies supported files, directories, and rejects the rest", () => {
    const parsed = parsePastedPaths("/a/x.mp3\n/tmp\n/b/notes.txt\n/missing.mp3", {
      exists: (p) => p !== "/missing.mp3",
      isFile: (p) => !p.startsWith("/tmp"),
    });
    expect(parsed.files).toEqual(["/a/x.mp3"]);
    expect(parsed.dirs).toEqual(["/tmp"]);
    expect(parsed.rejected).toEqual(["/b/notes.txt", "/missing.mp3"]);
  });

  it("expands ~ in pasted paths to the user home directory", () => {
    const home = homedir();
    const file = `${home}/clips/talk.mp3`;
    const folder = `${home}/recordings`;
    const parsed = parsePastedPaths("~/clips/talk.mp3\n~/recordings", {
      exists: (p) => p === file || p === folder,
      isFile: (p) => p === file,
    });
    expect(parsed.files).toEqual([file]);
    expect(parsed.dirs).toEqual([folder]);
    expect(expandHome("~/a.wav", "/Users/dev")).toBe("/Users/dev/a.wav");
    expect(expandHome("~", "/Users/dev")).toBe("/Users/dev");
    expect(expandHome("/abs/a.wav", "/Users/dev")).toBe("/abs/a.wav");
  });
});
describe("buildTranscribeArgs", () => {
  it("maps every form field to the corresponding CLI flag", () => {
    const args = buildTranscribeArgs(
      {
        ...transcribeFormFromSettings(DEFAULT_SETTINGS),
        backend: "whisper-api",
        model: "whisper-1",
        style: "verbatim",
        preset: "fast",
        formats: "srt",
        outputDir: "/out",
        allowUpload: true,
        enhancer: "deepfilternet",
        enhanceProfile: "master",
        language: "es",
      },
      "/in/a.wav",
    );
    expect(args).toEqual([
      "transcribe", "/in/a.wav", "--json",
      "-b", "whisper-api",
      "-m", "whisper-1",
      "--style", "verbatim",
      "--preset", "fast",
      "-f", "srt",
      "/out",
      "--enhance", "deepfilternet",
      "--enhance-profile", "master",
      "--language", "es",
      "--allow-upload",
    ]);
  });

  it("omits empty fields entirely", () => {
    const args = buildTranscribeArgs(transcribeFormFromSettings(DEFAULT_SETTINGS), "/in/a.wav");
    expect(args).toEqual(["transcribe", "/in/a.wav", "--json", "-b", "whisper-local", "-f", "txt,srt"]);
  });
});

describe("buildEnhanceArgs / buildDoctorArgs", () => {
  it("builds enhance args with engine, profile, report, and output", () => {
    expect(buildEnhanceArgs(
      { ...enhanceFormFromSettings(DEFAULT_SETTINGS), enhancer: "deepfilternet", profile: "asr", report: true, outputDir: "/o" },
      "/in/a.wav",
    )).toEqual(["enhance", "/in/a.wav", "--json", "--enhancer", "deepfilternet", "--enhance-profile", "asr", "--report", "/o"]);
  });

  it("doctor runs all backends in json mode and skips remote checks by default", () => {
    expect(buildDoctorArgs()).toEqual(["doctor", "--all", "--json", "--no-remote"]);
    expect(buildDoctorArgs({ noRemote: false })).toEqual(["doctor", "--all", "--json"]);
    expect(buildDoctorArgs({ noCache: true })).toEqual(["doctor", "--all", "--json", "--no-remote", "--no-cache"]);
  });
});

describe("settings ↔ forms", () => {
  it("copies saved settings into both run forms", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.transcribe.backend = "transcribe-cpp";
    settings.transcribe.model = "cohere-transcribe-2.0";
    settings.transcribe.language = "PT-br";
    settings.transcribe.outputDir = "/out";
    settings.transcribe.device = "cuda";
    settings.transcribe.enhancer = "deepfilternet";
    settings.enhance.engine = "basic";
    settings.enhance.report = true;
    settings.enhanceOptions.declick = true;
    settings.enhanceOptions.dfnAtten = 12;

    const transcribe = transcribeFormFromSettings(settings);
    expect(transcribe.backend).toBe("transcribe-cpp");
    expect(transcribe.model).toBe("cohere-transcribe-2.0");
    expect(transcribe.language).toBe("PT-br");
    expect(transcribe.device).toBe("cuda");
    expect(transcribe.enhancer).toBe("deepfilternet");
    expect(transcribe.declick).toBe(true);
    expect(transcribe.dfnAtten).toBe("12");
    expect(transcribe.allowUpload).toBe(false);

    const enhance = enhanceFormFromSettings(settings);
    expect(enhance.enhancer).toBe("basic");
    expect(enhance.report).toBe(true);
    expect(enhance.dfnAtten).toBe("12");
  });

  it("writes the forms back into settings", () => {
    const transcribe = transcribeFormFromSettings(DEFAULT_SETTINGS);
    transcribe.backend = "parakeet";
    transcribe.formats = "srt";
    transcribe.enhancer = "unise";
    transcribe.declick = true;
    transcribe.humNotch = false;
    const enhance = enhanceFormFromSettings(DEFAULT_SETTINGS);
    enhance.dfnAtten = "20";
    enhance.profile = "asr";

    const next = settingsFromForms(DEFAULT_SETTINGS, transcribe, enhance);
    expect(next.transcribe.backend).toBe("parakeet");
    expect(next.transcribe.formats).toEqual(["srt"]);
    expect(next.transcribe.enhancer).toBe("unise");
    expect(next.enhanceOptions.declick).toBe(true);
    expect(next.enhanceOptions.humNotch).toBe(false);
    expect(next.enhanceOptions.dfnAtten).toBe(20);
    expect(next.enhance.profile).toBe("asr");
    expect(next.tui.theme).toBe(DEFAULT_SETTINGS.tui.theme);
    expect(next.transcribe.splitThreshold).toBeUndefined();
  });

  it("round-trips through settingsFromForms without loss", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.transcribe.splitThreshold = 900;
    settings.tui.lastFolder = "/somewhere";
    const next = settingsFromForms(
      settings,
      transcribeFormFromSettings(settings),
      enhanceFormFromSettings(settings),
    );
    expect(next).toEqual(settings);
  });

  it("persists transcribe dfnAtten and enhance declick/humNotch/howlNotch without reverting", () => {
    const base = structuredClone(DEFAULT_SETTINGS);
    const t1 = transcribeFormFromSettings(base);
    const e1 = enhanceFormFromSettings(base);
    t1.dfnAtten = "12";
    // Implicit source detection preserves Transcribe's dfnAtten change
    const afterTranscribe = settingsFromForms(base, t1, e1);
    expect(afterTranscribe.enhanceOptions.dfnAtten).toBe(12);

    const t2 = transcribeFormFromSettings(afterTranscribe);
    const e2 = enhanceFormFromSettings(afterTranscribe);
    e2.declick = true;
    e2.humNotch = false;
    e2.howlNotch = true;
    // Implicit source detection preserves Enhance's tuning changes without reverting dfnAtten
    const afterEnhance = settingsFromForms(afterTranscribe, t2, e2);
    expect(afterEnhance.enhanceOptions.declick).toBe(true);
    expect(afterEnhance.enhanceOptions.humNotch).toBe(false);
    expect(afterEnhance.enhanceOptions.howlNotch).toBe(true);
    expect(afterEnhance.enhanceOptions.dfnAtten).toBe(12);

    // Explicit source selects all four tuning fields from that screen
    const t3 = transcribeFormFromSettings(afterEnhance);
    const e3 = enhanceFormFromSettings(afterEnhance);
    e3.declick = false;
    e3.dfnAtten = "20";
    const explicitEnhance = settingsFromForms(afterEnhance, t3, e3, "enhance");
    expect(explicitEnhance.enhanceOptions.declick).toBe(false);
    expect(explicitEnhance.enhanceOptions.dfnAtten).toBe(20);

    t3.howlNotch = false;
    t3.dfnAtten = "6";
    const explicitTranscribe = settingsFromForms(explicitEnhance, t3, e3, "transcribe");
    expect(explicitTranscribe.enhanceOptions.howlNotch).toBe(false);
    expect(explicitTranscribe.enhanceOptions.dfnAtten).toBe(6);

    // Defensively normalizes legacy "off" enhancer to "none"
    const legacyEnhancer = "off" as unknown as TranscribeForm["enhancer"];
    const legacy: TranscribeForm = { ...transcribeFormFromSettings(base), enhancer: legacyEnhancer };
    expect(settingsFromForms(base, legacy, e1, "transcribe").transcribe.enhancer).toBe("none");
  });
});
describe("enhancement tuning flags", () => {
  it("emits none of the tuning flags at their CLI defaults", () => {
    const transcribe = buildTranscribeArgs(
      { ...transcribeFormFromSettings(DEFAULT_SETTINGS), enhancer: "deepfilternet" },
      "/in/a.wav",
    );
    const enhance = buildEnhanceArgs({ ...enhanceFormFromSettings(DEFAULT_SETTINGS), enhancer: "deepfilternet" }, "/in/a.wav");
    for (const args of [transcribe, enhance]) {
      expect(args).not.toContain("--declick");
      expect(args).not.toContain("--no-hum-notch");
      expect(args).not.toContain("--howl-notch");
      expect(args).not.toContain("--dfn-atten");
    }
    expect(transcribe).not.toContain("-d");
  });

  it("passes device and every tuning flag through to the child", () => {
    const tuning = { declick: true, humNotch: false, howlNotch: true, dfnAtten: "12" as const };
    const transcribe = buildTranscribeArgs(
      { ...transcribeFormFromSettings(DEFAULT_SETTINGS), ...tuning, device: "cuda", enhancer: "deepfilternet" },
      "/in/a.wav",
    );
    expect(transcribe.join(" ")).toContain(
      "-d cuda --enhance deepfilternet --declick --no-hum-notch --howl-notch --dfn-atten 12",
    );
    const enhance = buildEnhanceArgs({ ...enhanceFormFromSettings(DEFAULT_SETTINGS), ...tuning, enhancer: "deepfilternet" }, "/in/a.wav");
    expect(enhance.join(" ")).toContain("--declick --no-hum-notch --howl-notch --dfn-atten 12");
  });

  it("keeps --dfn-atten off engines that have no attenuation limit", () => {
    const form = { ...enhanceFormFromSettings(DEFAULT_SETTINGS), ...{ declick: true, humNotch: false, howlNotch: true, dfnAtten: "12" as const } };
    const basic = buildEnhanceArgs({ ...form, enhancer: "basic" }, "/in/a.wav");
    expect(basic).toContain("--declick");
    expect(basic).not.toContain("--dfn-atten");
    const transcribe = buildTranscribeArgs(
      { ...transcribeFormFromSettings(DEFAULT_SETTINGS), ...form, enhancer: "basic" },
      "/in/a.wav",
    );
    expect(transcribe).toContain("--declick");
    expect(transcribe).not.toContain("--dfn-atten");
  });
});

describe("allow-upload consent", () => {
  it("is omitted unless explicitly consented", () => {
    expect(buildEnhanceArgs(
      { ...enhanceFormFromSettings(DEFAULT_SETTINGS), enhancer: "unise", profile: "master", report: false },
      "/in/a.wav",
    )).not.toContain("--allow-upload");
    expect(buildEnhanceArgs(
      { ...enhanceFormFromSettings(DEFAULT_SETTINGS), enhancer: "unise", profile: "master", report: false, allowUpload: true },
      "/in/a.wav",
    )).toContain("--allow-upload");
    expect(buildTranscribeArgs({ ...transcribeFormFromSettings(DEFAULT_SETTINGS), enhancer: "unise", allowUpload: true }, "/in/a.wav")).toContain("--allow-upload");
    expect(buildTranscribeArgs({ ...transcribeFormFromSettings(DEFAULT_SETTINGS), enhancer: "unise" }, "/in/a.wav")).not.toContain("--allow-upload");
  });
});

describe("parseRunOutcome", () => {
  it("reads the config-error envelope the CLI prints instead of files[]", () => {
    const outcome = parseRunOutcome(
      JSON.stringify({ error: "config_error", message: "Enhancer 'UniSE' uploads audio to a remote service. Pass --allow-upload to consent." }),
    );
    expect(outcome).toEqual({
      success: false,
      outputs: [],
      error: "Enhancer 'UniSE' uploads audio to a remote service. Pass --allow-upload to consent.",
    });
  });

  it("falls back to the error code when no message is present", () => {
    expect(parseRunOutcome('{"error":"missing_dependency"}')).toEqual({ success: false, outputs: [], error: "missing_dependency" });
  });

  it("surfaces per-file failures and enhancement report paths", () => {
    expect(parseRunOutcome('{"files":[{"success":false,"error":"whisper failed"}]}')).toEqual({
      success: false,
      outputs: [],
      error: "whisper failed",
    });
    const ok = parseRunOutcome(
      '{"files":[{"success":true,"enhancement":{"outputFile":"/o/clip_enhanced.wav"}}]}',
    );
    expect(ok).toEqual({
      success: true,
      output: "/o/clip_enhanced.wav",
      outputs: ["/o/clip_enhanced.wav"],
      reportPath: "/o/clip_enhancement.json",
    });
  });

  it("collects every output file, txt before srt", () => {
    const outcome = parseRunOutcome(
      '{"files":[{"success":true,"output":{"txt":"/o/clip.txt","srt":"/o/clip.srt"}}]}',
    );
    expect(outcome.outputs).toEqual(["/o/clip.txt", "/o/clip.srt"]);
    expect(outcome.output).toBe("/o/clip.txt");
    expect(outcome.reportPath).toBeUndefined();
  });

  it("carries backend warnings through a successful run", () => {
    const outcome = parseRunOutcome(
      '{"files":[{"success":true,"output":{"txt":"/o/clip.txt"},"warnings":["2:04-2:06 (2s) skipped: the decoder hit its generation cap"]}]}',
    );
    expect(outcome.warnings).toEqual(["2:04-2:06 (2s) skipped: the decoder hit its generation cap"]);
    expect(parseRunOutcome('{"files":[{"success":true}]}').warnings).toBeUndefined();
  });

  it("rejects non-JSON child output", () => {
    expect(parseRunOutcome("ffmpeg died")).toEqual({ success: false, outputs: [], error: "unreadable child output" });
  });

  it("derives report paths for any extension, or none", () => {
    expect(enhancementReportPath("/o/a_enhanced.flac")).toBe("/o/a_enhancement.json");
    expect(enhancementReportPath("/o/b_enhanced")).toBe("/o/b_enhancement.json");
  });
});

describe("stepLine / meter / formatElapsed / truncation", () => {
  it("labels step events, naming the file only while transcribing", () => {
    expect(stepLine({ event: "step_start", file: "/a/clip.wav", step: "transcribe" })).toBe("Transcribing clip.wav");
    expect(stepLine({ event: "step_progress", file: "/a/clip.wav", step: "transcribe", message: "42%" }))
      .toBe("Transcribing clip.wav · 42%");
    expect(stepLine({ event: "step_progress", file: "/a/clip.wav", step: "enhance", message: "denoise" }))
      .toBe("Enhancing · denoise");
    expect(stepLine({ event: "file_complete", file: "/a/clip.wav", success: true })).toBeNull();
  });

  it("draws meters clamped to the width", () => {
    expect(meter(0, 4)).toBe("░░░░");
    expect(meter(0.5, 4)).toBe("██░░");
    expect(meter(1, 4)).toBe("████");
    expect(meter(2, 4)).toBe("████");
    expect(meter(-1, 4)).toBe("░░░░");
    expect(meter(0.5, 0)).toBe("");
  });

  it("formats elapsed time as mm:ss or h:mm:ss", () => {
    expect(formatElapsed(0)).toBe("00:00");
    expect(formatElapsed(65)).toBe("01:05");
    expect(formatElapsed(3600)).toBe("1:00:00");
    expect(formatElapsed(7385)).toBe("2:03:05");
  });

  it("truncates keeping the head or the tail", () => {
    expect(truncateEnd("abcdef", 6)).toBe("abcdef");
    expect(truncateEnd("abcdef", 4)).toBe("abc…");
    expect(truncateStart("abcdef", 4)).toBe("…def");
    expect(truncateEnd("abcdef", 0)).toBe("");
    expect(truncateStart("abcdef", 1)).toBe("f");
    expect(truncateEnd("abcdef", 1)).toBe("a");
  });
});

describe("parseProgressLine / progressFraction / describeProgressEvent", () => {
  it("parses NDJSON events including model_progress and ignores foreign lines", () => {
    const event = parseProgressLine('{"event":"file_complete","file":"/a.wav","success":true}');
    expect(event).toMatchObject({ event: "file_complete", success: true });
    const step = parseProgressLine('{"event":"step_progress","file":"/a.wav","step":"transcribe","current":1,"total":2,"fraction":0.35}');
    expect(step).toMatchObject({ event: "step_progress", fraction: 0.35 });
    const model = parseProgressLine('{"event":"model_progress","model":"cohere-transcribe-2.0","action":"download","bytes":52428800,"totalBytes":104857600}');
    expect(model).toMatchObject({ event: "model_progress", model: "cohere-transcribe-2.0", bytes: 52428800 });
    expect(parseProgressLine('{"event":"install_start","command":"uv"}')).toBeNull();
    expect(parseProgressLine("ffmpeg noise")).toBeNull();
    expect(parseProgressLine("{broken")).toBeNull();
  });

  it("computes true progressFraction and never reports 1.0 on part 1/1 start", () => {
    expect(progressFraction({ event: "step_progress", file: "/a.wav", step: "transcribe", current: 1, total: 1 })).toBeNull();
    expect(progressFraction({ event: "step_progress", file: "/a.wav", step: "transcribe", current: 1, total: 1, fraction: 0.42 })).toBe(0.42);
    expect(progressFraction({ event: "model_progress", model: "cohere-transcribe-2.0", action: "download", bytes: 500, totalBytes: 1000 })).toBe(0.5);
    expect(progressFraction({ event: "model_progress", model: "cohere-transcribe-2.0", action: "copy", bytes: 500 })).toBeNull();
    expect(progressFraction({ event: "step_start", file: "/a.wav", step: "transcribe" })).toBeNull();
  });

  it("formats model_progress in stepLine and describeProgressEvent", () => {
    const evt = {
      event: "model_progress" as const,
      model: "cohere-transcribe-2.0",
      action: "download" as const,
      bytes: 512 * 1024 * 1024,
      totalBytes: 1024 * 1024 * 1024,
    };
    expect(stepLine(evt)).toBe("Downloading cohere-transcribe-2.0 · 512.0 MB / 1.0 GB (50%)");
    expect(describeProgressEvent(evt)).toContain("Downloading cohere-transcribe-2.0");
  });

  it("describes file events and skips step_complete noise", () => {
    expect(describeProgressEvent({ event: "file_complete", file: "/a/b.wav", success: true })).toBe("✓ b.wav");
    expect(describeProgressEvent({ event: "file_complete", file: "/a/b.wav", success: false, error: "boom" })).toContain("boom");
    expect(describeProgressEvent({ event: "step_complete", file: "/a.wav", step: "convert", message: "" })).toBeNull();
  });
});
describe("queue helpers", () => {
  it("stages paths deduped and unstages by path", () => {
    const paths = (queue: { path: string }[]) => queue.map((item) => item.path);
    const first = stageInto([], ["/a.wav", "/b.wav"]);
    expect(paths(first.items)).toEqual(["/a.wav", "/b.wav"]);
    const again = stageInto(first.items, ["/a.wav", "/c.wav"]);
    expect(again.added).toEqual(["/c.wav"]);
    expect(paths(again.items)).toEqual(["/a.wav", "/b.wav", "/c.wav"]);
    const items = unstagePath(again.items, "/b.wav");
    expect(paths(items)).toEqual(["/a.wav", "/c.wav"]);
    // Running items cannot be unstaged
    const running = again.items.map((item) =>
      item.path === "/a.wav" ? { ...item, status: "running" as const } : item,
    );
    expect(unstagePath(running, "/a.wav").some((item) => item.path === "/a.wav")).toBe(true);
  });

  it("carries sizes through the sizeOf resolver", () => {
    const sizes = new Map([["/a.wav", 10], ["/b.wav", 2048]]);
    const { items } = stageInto([], ["/a.wav", "/b.wav", "/gone.wav"], (path) => sizes.get(path) ?? 0);
    expect(items.map((item) => item.sizeBytes)).toEqual([10, 2048, 0]);
  });

  it("formats byte sizes for display", () => {
    expect(formatBytes(0)).toBe("");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("fits paths compactly without trailing padding while keeping the tail", () => {
    expect(compactPath("/a/b/c.wav", 20)).toBe("/a/b/c.wav");
    expect(compactPath("/a/b/c.wav", 10)).toBe("/a/b/c.wav");
    expect(compactPath("/home/user/audio/clip.wav", 12)).toBe("…io/clip.wav");
    expect(compactPath("/a/b/c.wav", 1)).toBe("v");
    expect(compactPath("/a/b/c.wav", 0)).toBe("");
  });

  it("truncates border titles to paneWidth - 4 (min 4) so OpenTUI never drops them", () => {
    expect(fitBorderTitle("Files", 20)).toBe("Files");
    expect(fitBorderTitle("0123456789abcdef", 20)).toBe("0123456789abcdef");
    expect(fitBorderTitle("0123456789abcdefg", 20)).toBe("0123456789abcde…");
    expect(fitBorderTitle("Long title", 6)).toBe("Lon…");
    expect(fitBorderTitle("Long title", 0)).toBe("Lon…");
    expect(fitBorderTitle("Long title", Number.NaN)).toBe("Lon…");
  });

  const mixed = [
    { path: "/a.wav", sizeBytes: 0, status: "pending" as const },
    { path: "/b.wav", sizeBytes: 0, status: "done" as const },
    { path: "/c.wav", sizeBytes: 0, status: "failed" as const, error: "boom" },
    { path: "/d.wav", sizeBytes: 0, status: "running" as const },
  ];

  it("targets only pending and failed items on a plain run", () => {
    expect(pendingTargets(mixed).map((item) => item.path)).toEqual(["/a.wav", "/c.wav"]);
  });

  it("re-arms finished and failed items for a rerun-all, keeping running ones", () => {
    const reset = resetForRerun(mixed);
    expect(reset.map((item) => [item.path, item.status])).toEqual([
      ["/a.wav", "pending"],
      ["/b.wav", "pending"],
      ["/c.wav", "pending"],
      ["/d.wav", "running"],
    ]);
    expect(reset[2]!.error).toBeUndefined();
  });
});

describe("listDirectory", () => {
  it("lists folders first, media by default, all files on request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt-listdir-"));
    try {
      await writeFile(join(dir, "b.mp3"), "x");
      await writeFile(join(dir, "a.txt"), "x");
      await mkdir(join(dir, "sub"));

      const media = (await listDirectory(dir, false))!;
      expect(media.map((e) => e.name)).toEqual(["sub", "b.mp3"]);
      expect(media[0]!.isDir).toBe(true);
      expect(media[1]!.supported).toBe(true);

      const all = (await listDirectory(dir, true))!;
      expect(all.map((e) => e.name)).toEqual(["sub", "a.txt", "b.mp3"]);
      expect(all.find((e) => e.name === "a.txt")!.supported).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("treats a symlinked directory as a folder and skips broken links", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt-listdir-link-"));
    try {
      await mkdir(join(dir, "real"));
      await symlink(join(dir, "real"), join(dir, "shortcut"));
      await symlink(join(dir, "nowhere"), join(dir, "broken"));

      const entries = (await listDirectory(dir, false))!;
      expect(entries.map((e) => e.name)).toEqual(["real", "shortcut"]);
      expect(entries.every((e) => e.isDir)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns null for missing directories but [] for empty ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt-listdir-empty-"));
    try {
      expect(await listDirectory(dir, false)).toEqual([]);
      expect(await listDirectory(join(dir, "gone"), false)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips per-file stats above the size cap so huge folders stay instant", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt-listdir-cap-"));
    try {
      const count = MAX_STATED_ENTRIES + 1;
      await Promise.all(
        Array.from({ length: count }, (_, i) => writeFile(join(dir, `f${String(i).padStart(3, "0")}.wav`), "x")),
      );
      const entries = (await listDirectory(dir, false))!;
      expect(entries).toHaveLength(count);
      expect(entries.every((entry) => entry.sizeBytes === 0)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("scanMediaFiles", () => {
  it("reaches media behind symlinked directories and files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt-scan-"));
    try {
      await mkdir(join(dir, "linked", "inner"), { recursive: true });
      await writeFile(join(dir, "linked", "inner", "a.wav"), "x");
      await writeFile(join(dir, "linked", "b.mp3"), "x");
      await symlink(join(dir, "linked"), join(dir, "library"));
      await symlink(join(dir, "linked", "b.mp3"), join(dir, "alias.mp3"));

      const found = await scanMediaFiles(dir);
      expect(found).toContain(join(dir, "library", "inner", "a.wav"));
      expect(found).toContain(join(dir, "library", "b.mp3"));
      expect(found).toContain(join(dir, "alias.mp3"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops at the depth bound and ignores broken symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mt-scan-depth-"));
    try {
      let deep = dir;
      for (let i = 0; i < 8; i += 1) deep = join(deep, `d${i}`);
      await mkdir(deep, { recursive: true });
      await writeFile(join(deep, "too-deep.mp3"), "x");
      await symlink(join(dir, "missing"), join(dir, "broken"));

      expect(await scanMediaFiles(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseDoctorReport", () => {
  it("parses a doctor report with backends", () => {
    const report = parseDoctorReport(JSON.stringify({
      system: { node: "24", platform: "linux", arch: "x64" },
      selectedBackend: "transcribe-cpp",
      dependencies: { ffmpeg: { available: true, name: "ffmpeg" }, ffprobe: { available: true, name: "ffprobe" } },
      backends: [{ name: "transcribe-cpp", displayName: "transcribe.cpp", selected: true, available: true, defaultModel: "cohere-transcribe-2.0", supportedModels: [] }],
      enhancers: [],
      ready: true,
      errors: [],
      nextSteps: [],
    }));
    expect(report?.ready).toBe(true);
    expect(report?.backends[0]?.displayName).toBe("transcribe.cpp");
  });

  it("rejects anything without a backends array", () => {
    expect(parseDoctorReport("not json")).toBeNull();
    expect(parseDoctorReport(JSON.stringify({ ready: true }))).toBeNull();
    expect(parseDoctorReport(JSON.stringify([1, 2]))).toBeNull();
  });
});
