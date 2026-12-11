import { describe, expect, it } from "vitest";
import {
  formatByteCount,
  formatHuman,
  formatModelProgress,
  formatStepProgress,
} from "./formatter.js";
import type { BatchResult } from "../types/index.js";

describe("formatHuman", () => {
  it("prints output directory when only SRT output exists", () => {
    const result: BatchResult = {
      files: [
        {
          input: "input/audio.wav",
          output: {
            txt: null,
            srt: "/work/out/audio.srt",
          },
          durationSeconds: 42,
          backend: "whisper-local",
          model: "large-v2",
          success: true,
        },
      ],
      summary: {
        totalFiles: 1,
        successful: 1,
        failed: 0,
        elapsed: 1200,
      },
    };

    const text = formatHuman(result);
    expect(text).toContain("Output:");
    expect(text).toContain("/work/out");
  });
});

describe("formatByteCount and formatModelProgress", () => {
  it("formats byte counts cleanly across units", () => {
    expect(formatByteCount(0)).toBe("0 B");
    expect(formatByteCount(512)).toBe("512 B");
    expect(formatByteCount(2048)).toBe("2.0 KB");
    expect(formatByteCount(15 * 1024 * 1024)).toBe("15.0 MB");
    expect(formatByteCount(412 * 1024 * 1024)).toBe("412 MB");
    expect(formatByteCount(2352361856)).toBe("2.2 GB");
  });

  it("renders model_progress with transferred bytes, total bytes, and percentage", () => {
    expect(
      formatModelProgress({
        event: "model_progress",
        model: "cohere-transcribe-2.0",
        action: "download",
        bytes: 412 * 1024 * 1024,
        totalBytes: 2352361856,
      }),
    ).toBe("Downloading cohere-transcribe-2.0 — 412 MB / 2.2 GB (18%)");

    expect(
      formatModelProgress({
        event: "model_progress",
        model: "parakeet-ultra",
        action: "copy",
        bytes: 50 * 1024 * 1024,
        totalBytes: 100 * 1024 * 1024,
      }),
    ).toBe("Copying parakeet-ultra — 50.0 MB / 100 MB (50%)");
  });
});

describe("formatStepProgress", () => {
  it("renders single-part progress percentage without redundant [1/1] or duplicate percentage", () => {
    expect(
      formatStepProgress(
        {
          event: "step_progress",
          file: "call.mp3",
          step: "transcribe",
          current: 1,
          total: 1,
          fraction: 0.42,
          message: "call.mp3 · 42%",
        },
        "Transcribing",
      ),
    ).toBe("Transcribing 42% - call.mp3");

    expect(
      formatStepProgress(
        {
          event: "step_progress",
          file: "call.mp3",
          step: "enhance",
          current: 1,
          total: 1,
          fraction: 0.5,
          message: "50%",
        },
        "Enhancing audio",
      ),
    ).toBe("Enhancing audio 50%");
  });

  it("renders multi-part step progress with part counter and overall percentage", () => {
    expect(
      formatStepProgress(
        {
          event: "step_progress",
          file: "call.mp3",
          step: "transcribe",
          current: 2,
          total: 4,
          fraction: 0.375,
          message: "call_part02.mp3 · 50%",
        },
        "Transcribing",
      ),
    ).toBe("Transcribing [2/4] 38% - call_part02.mp3 · 50%");
  });
});
