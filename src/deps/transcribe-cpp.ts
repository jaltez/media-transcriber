import { execa } from "execa";
import type { DependencyStatus, DevicePolicy } from "../types/index.js";
import { checkCommand } from "./checker.js";
import { findPythonCommand } from "./whisper.js";
import { CUE_HELPERS_PY } from "./cues.js";

export type TranscribeCppSource = "python" | "uv";

export interface TranscribeCppCommandSpec {
  command: string;
  /**
   * Arguments up to and including the "-c" transcription script. The backend
   * appends its run arguments after it (sys.argv[1:] inside the script).
   */
  args: string[];
  display: string;
  /** Installed binding release */
  version: string;
  source: TranscribeCppSource;
}

export interface TranscribeCppStatus extends DependencyStatus {
  source?: TranscribeCppSource;
  commandSpec?: TranscribeCppCommandSpec;
}

/**
 * The Python binding and the native library it loads must come from the same
 * 0.x release, so every package below is pinned to this version.
 */
export const TRANSCRIBE_CPP_VERSION = "0.6.0";

export const TRANSCRIBE_CPP_INSTALL_HINT =
  "Run 'media-transcriber setup transcribe-cpp', or install uv " +
  "(the environment is built automatically on first use).";

const RELEASES = `https://github.com/handy-computer/transcribe.cpp/releases/download/v${TRANSCRIBE_CPP_VERSION}`;

/**
 * The native CUDA 12 library exceeds PyPI's size cap, so its wheels are
 * published as release assets instead. Platforms missing here fall back to
 * the default CPU/Vulkan provider.
 */
const CUDA_NATIVE_WHEELS: Record<string, string> = {
  "linux-x64": "transcribe_cpp_native_cu12-0.6.0-py3-none-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl",
  "win32-x64": "transcribe_cpp_native_cu12-0.6.0-py3-none-win_amd64.whl",
};

/** The packages the uv-managed environment needs for a run on `cuda` hardware or not. */
export function transcribeCppPackages(cuda: boolean): string[] {
  const packages = [`transcribe-cpp==${TRANSCRIBE_CPP_VERSION}`, "numpy"];
  const wheel = CUDA_NATIVE_WHEELS[`${process.platform}-${process.arch}`];
  if (cuda && wheel) packages.push(`transcribe-cpp-native-cu12 @ ${RELEASES}/${wheel}`);
  return packages;
}

let nvidiaGpuMemo: Promise<boolean> | null = null;

/** Whether an NVIDIA GPU and driver answer; the GPU choice cannot change mid-process. */
export function hasNvidiaGpu(): Promise<boolean> {
  nvidiaGpuMemo ??= execa("nvidia-smi", ["-L"], { timeout: 10_000, reject: false })
    .then((result) => typeof result.exitCode === "number" && result.exitCode === 0);
  return nvidiaGpuMemo;
}

/**
 * Transcription entry point. Receives its run arguments via sys.argv[1:]:
 *   --model <gguf file> --device auto|cuda|cpu --output <json path>
 *   --style default|verbatim|clean --language <code>|auto <input audio>
 * Decodes any ffmpeg-readable input to 16 kHz mono PCM, transcribes it in
 * pauses-aligned slices (so long files report progress and never exceed
 * memory), and writes a JSON payload to --output. Progress travels as
 * "MEDIA_TRANSCRIBER_PROGRESS <json>" lines on stdout; the runtime's own logs
 * go to stderr.
 */
export const TRANSCRIBE_CPP_TRANSCRIBE_SCRIPT = `
import json, os, subprocess, sys, tempfile

PROGRESS_PREFIX = "MEDIA_TRANSCRIBER_PROGRESS "
WINDOW_SECONDS = 300.0
FRAME_SECONDS = 0.02
# A pause is at least this long, and at least this much quieter than the loud
# part of the recording. Windows are cut in the middle of one.
MIN_PAUSE_SECONDS = 0.4
PAUSE_RELATIVE_LEVEL = 0.05
# Shortest stretch still retried after a decoder cap: continuous music or
# noise shorter than this is skipped instead of retried as halves.
MIN_WINDOW_SECONDS = 30.0
SKIPPED_RANGES = []

def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)

def warn(message):
    print("transcribe.cpp: " + message, file=sys.stderr)

def clock(seconds):
    total = int(round(seconds))
    return str(total // 60) + ":" + format(total % 60, "02d")

def parse_args(argv):
    flags = ("--model", "--device", "--output", "--style", "--language")
    values = {}
    positional = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in flags:
            if i + 1 >= len(argv):
                fail("Missing value for " + arg)
            values[arg] = argv[i + 1]
            i += 2
        else:
            positional.append(arg)
            i += 1
    if len(positional) != 1:
        fail("Expected exactly one input audio file, got " + str(len(positional)))
    if not values.get("--model"):
        fail("Missing --model")
    if not values.get("--output"):
        fail("Missing --output")
    return (values["--model"], values.get("--device", "auto"), values["--output"],
            values.get("--style", "default"), values.get("--language", "auto"), positional[0])

${CUE_HELPERS_PY}

def report(done_seconds, total_seconds):
    print(PROGRESS_PREFIX + json.dumps({"done": round(done_seconds, 3), "total": round(total_seconds, 3)}), flush=True)

def decode(audio_path, folder):
    # The runtime takes bare 16 kHz mono float32 samples, not containers.
    handle, target = tempfile.mkstemp(prefix="transcribe_cpp_pcm_", suffix=".f32", dir=folder)
    os.close(handle)
    subprocess.run(
        ["ffmpeg", "-nostdin", "-y", "-i", audio_path, "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", target],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    return target

def frame_levels(pcm_path):
    # Loudness of every 20 ms frame, streamed: file length does not bound memory.
    import numpy
    frame = int(16000 * FRAME_SECONDS)
    levels = []
    with open(pcm_path, "rb") as source:
        while True:
            block = numpy.frombuffer(source.read(frame * 4 * 4096), dtype="<f4")
            usable = block.size // frame * frame
            if usable == 0:
                break
            levels.append(numpy.sqrt(numpy.mean(block[:usable].reshape(-1, frame) ** 2, axis=1)))
    return numpy.concatenate(levels) if levels else numpy.array([], dtype="float32")

def windows(levels, n_samples):
    # Slices of about WINDOW_SECONDS, each cut in the middle of a pause. A
    # stretch without a pause stays whole rather than lose a word to a bad cut.
    import numpy
    starts = [0]
    if levels.size:
        frame = int(16000 * FRAME_SECONDS)
        speech = float(numpy.percentile(levels, 95))
        quiet = levels < max(1e-5, speech * PAUSE_RELATIVE_LEVEL)
        # Boundaries of the runs of quiet frames that are long enough to count as pauses.
        edges = numpy.flatnonzero(numpy.diff(numpy.concatenate(([0], quiet.astype(numpy.int8), [0]))))
        run_starts, run_ends = edges[0::2], edges[1::2]
        long_enough = run_ends - run_starts >= int(MIN_PAUSE_SECONDS / FRAME_SECONDS)
        run_ends, run_starts = run_ends[long_enough], run_starts[long_enough]
        mids = (run_starts + run_ends) // 2
        target_frame = WINDOW_SECONDS / FRAME_SECONDS
        after = 0
        while target_frame * frame < n_samples:
            low = int(numpy.searchsorted(run_ends, after, side="right"))
            high = int(numpy.searchsorted(mids, target_frame + WINDOW_SECONDS / FRAME_SECONDS / 2, side="right"))
            if low >= high:
                target_frame += WINDOW_SECONDS / FRAME_SECONDS
                continue
            choices = mids[low:high]
            chosen = low + int(numpy.argmin(numpy.abs(choices - target_frame)))
            starts.append(int(mids[chosen]) * frame)
            after = int(run_ends[chosen])
            target_frame = mids[chosen] + WINDOW_SECONDS / FRAME_SECONDS
    return list(zip(starts, starts[1:] + [n_samples]))

def join_text(parts):
    # Chinese and Japanese are written without spaces between words.
    def unspaced(char):
        code = ord(char)
        return 0x3000 <= code <= 0x30FF or 0x3400 <= code <= 0x9FFF
    text = ""
    for part in parts:
        if text and not (unspaced(text[-1]) or unspaced(part[0])):
            text += " "
        text += part
    return text

def run_slice(session, pcm, start, end, run_options):
    # One windows() slice. Word times are relative to the slice start.
    offset = start / 16000.0
    result = session.run(pcm[start:end], **run_options)
    words = [
        {"word": word.text, "start": word.t0_ms / 1000.0, "end": word.t1_ms / 1000.0}
        for word in result.words
    ]
    cues = []
    if words:
        cues.extend(
            {"start": offset + cue["start"], "end": offset + cue["end"], "text": cue["text"]}
            for cue in group_words(words)
        )
    else:
        # Word timing can fail on a stretch; its coarse pieces still place the text.
        cues.extend(
            {"start": offset + piece.t0_ms / 1000.0, "end": offset + piece.t1_ms / 1000.0, "text": piece.text.strip()}
            for piece in result.segments if piece.text.strip()
        )
    return ([result.text.strip()] if result.text.strip() else []), cues

def transcribe_slice(session, pcm, start, end, run_options):
    # A decoder cap truncation aborts the whole session.run call, so it is
    # chased down the audio: the slice is retried as halves, and a stretch is
    # skipped only once it is already short (continuous music or noise is the
    # usual cause; speech recovers well before that point).
    import transcribe_cpp
    offset = start / 16000.0
    end_seconds = end / 16000.0
    try:
        return run_slice(session, pcm, start, end, run_options)
    except transcribe_cpp.OutputTruncated:
        length = end_seconds - offset
        if length <= MIN_WINDOW_SECONDS:
            SKIPPED_RANGES.append((offset, end_seconds))
            warn("skipped " + clock(offset) + "-" + clock(end_seconds) + " (" + format(round(length), "d") + "s): the decoder hit its generation cap before end-of-text")
            return [], []
        warn("decoder cap hit on a " + format(round(length), "d") + "s stretch (" + clock(offset) + "-" + clock(end_seconds) + "); retrying it as halves")
        mid = (start + end) // 2
        left = transcribe_slice(session, pcm, start, mid, run_options)
        right = transcribe_slice(session, pcm, mid, end, run_options)
        return left[0] + right[0], left[1] + right[1]

def transcribe(transcribe_cpp, model_path, backend, pcm, bounds, style, language, total_seconds):
    model = transcribe_cpp.Model(model_path, backend=backend)
    run_options = {"timestamps": "word"}
    if language and language != "auto":
        run_options["language"] = language
    if style != "default" and model.supports("transcript_style"):
        run_options["transcript_style"] = style
    text_parts = []
    cues = []
    with model.session() as session:
        for start, end in bounds:
            part, part_cues = transcribe_slice(session, pcm, start, end, run_options)
            text_parts.extend(part)
            cues.extend(part_cues)
            report(end / 16000.0, total_seconds)
    return join_text(text_parts), cues, model.device.kind

def main():
    model_path, requested_device, output_path, style, language, audio_path = parse_args(sys.argv[1:])

    try:
        import numpy
        import transcribe_cpp
    except ModuleNotFoundError as error:
        fail("Missing Python dependency: " + str(error) + ". Run 'media-transcriber setup transcribe-cpp'.")

    pcm_path = decode(audio_path, os.path.dirname(output_path))
    try:
        n_samples = os.path.getsize(pcm_path) // 4
        if n_samples == 0:
            fail("No audio found in " + audio_path)
        bounds = windows(frame_levels(pcm_path), n_samples)
        pcm = numpy.memmap(pcm_path, dtype="<f4", mode="r", shape=(n_samples,))
        total_seconds = n_samples / 16000.0

        try:
            text, cues, device = transcribe(transcribe_cpp, model_path, requested_device, pcm, bounds, style, language, total_seconds)
        except (transcribe_cpp.BackendError, transcribe_cpp.OutOfMemory):
            # "auto" still honors a GPU that fails at run time (driver mismatch, out of memory).
            if requested_device != "auto":
                raise
            text, cues, device = transcribe(transcribe_cpp, model_path, "cpu", pcm, bounds, style, language, total_seconds)
    finally:
        if os.path.exists(pcm_path):
            os.remove(pcm_path)

    payload = {"text": text, "segments": cues, "device": device}
    if SKIPPED_RANGES:
        payload["warnings"] = [
            clock(start) + "-" + clock(end) + " (" + format(round(end - start), "d") + "s) skipped: the decoder hit its generation cap (often continuous music or noise)"
            for start, end in SKIPPED_RANGES
        ]
    with open(output_path, "w", encoding="utf-8") as target:
        json.dump(payload, target, ensure_ascii=False)

if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:
        # Known runtime errors get a one-line report; anything else keeps the traceback.
        try:
            import transcribe_cpp
            if isinstance(error, transcribe_cpp.TranscribeError):
                hint = ""
                if isinstance(error, transcribe_cpp.OutputTruncated):
                    hint = " (the decoder hit its generation cap on a stretch of this audio; continuous music or noise is the usual cause)"
                elif isinstance(error, transcribe_cpp.OutOfMemory):
                    hint = " (try --device cpu, or free up GPU memory)"
                fail(type(error).__name__ + ": " + str(error) + hint)
        except ImportError:
            pass
        import traceback
        traceback.print_exc()
        sys.exit(1)
`.trim() + "\n";

/** Imports the binding and prints its version; exits 2 when the CUDA backend a run wants is missing. */
function pythonProbe(cuda: boolean): string {
  const lines = [
    "import sys",
    "try:",
    "    import transcribe_cpp",
    "except Exception:",
    "    sys.exit(1)",
    "print(transcribe_cpp.__version__)",
  ];
  if (cuda) lines.push('sys.exit(0 if transcribe_cpp.backend_available("cuda") else 2)');
  return lines.join("\n");
}

async function findPythonTranscribeCpp(cuda: boolean): Promise<TranscribeCppCommandSpec | null> {
  const python = await findPythonCommand();
  if (!python) return null;

  try {
    const result = await execa(python.command, [...python.args, "-c", pythonProbe(cuda)], {
      timeout: 20_000,
      reject: false,
    });
    // Exit 2: importable, but without the CUDA backend the run asks for.
    if (result.exitCode !== 0) return null;
    return {
      command: python.command,
      args: [...python.args, "-c", TRANSCRIBE_CPP_TRANSCRIBE_SCRIPT],
      display: `${python.display} (transcribe-cpp in active Python)`,
      version: result.stdout.trim(),
      source: "python",
    };
  } catch {
    return null;
  }
}

async function findUvTranscribeCpp(cuda: boolean): Promise<TranscribeCppCommandSpec | null> {
  const uv = await checkCommand("uv");
  if (!uv.available) return null;

  const packages = transcribeCppPackages(cuda);
  return {
    command: "uv",
    args: [
      "run", "--no-project",
      ...packages.flatMap((pkg) => ["--with", pkg]),
      "python", "-c", TRANSCRIBE_CPP_TRANSCRIBE_SCRIPT,
    ],
    display: `uv run --no-project ${packages.map((pkg) => `--with "${pkg}"`).join(" ")} python`,
    version: TRANSCRIBE_CPP_VERSION,
    source: "uv",
  };
}

/**
 * Discover a usable transcribe.cpp runtime. Order: active Python
 * (transcribe_cpp importable, with a CUDA backend when the run wants one) ->
 * uv (ephemeral managed environment, cached after the first build).
 */
export async function discoverTranscribeCpp(device: DevicePolicy): Promise<TranscribeCppStatus> {
  const cuda = device === "cuda" || (device === "auto" && (await hasNvidiaGpu()));
  const commandSpec =
    (await findPythonTranscribeCpp(cuda)) ?? (await findUvTranscribeCpp(cuda));

  if (commandSpec) {
    return {
      available: true,
      name: "transcribe-cpp",
      version: `transcribe-cpp v${commandSpec.version}${commandSpec.source === "uv" ? " (built on first use)" : ""}`,
      source: commandSpec.source,
      command: commandSpec.display,
      commandSpec,
    };
  }

  return {
    available: false,
    name: "transcribe-cpp",
    error: "No usable transcribe.cpp runtime found",
    installHint: TRANSCRIBE_CPP_INSTALL_HINT,
  };
}
