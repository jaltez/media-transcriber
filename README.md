# media-transcriber

Transcribe audio and video files to text and subtitles using pluggable AI backends, including local Whisper (openai-whisper, Faster-Whisper, whisper.cpp), NVIDIA Parakeet TDT, IBM Granite Speech, Mistral Voxtral, Cohere Transcribe 2 and Parakeet Ultra (GGUF on transcribe.cpp), and the OpenAI API.

## Quick Start

```bash
# Run directly with npx (no install)
npx media-transcriber doctor

# Or install globally
npm install -g media-transcriber

# Update to the latest published version
media-transcriber update

# Check readiness for the default local backend
media-transcriber doctor

# If readiness fails, run guided setup
media-transcriber setup whisper-local

# Transcribe a single file
media-transcriber transcribe ./meeting.mp4

# Interactive mode (optional; needs Bun or Node >= 26.4)
media-transcriber tui
```

## Requirements

- Node.js >= 18
- FFmpeg and ffprobe in PATH
  - Windows: `winget install ffmpeg` or `scoop install ffmpeg`
  - macOS: `brew install ffmpeg`
  - Linux: `sudo apt install ffmpeg`

Backend requirements:
- `whisper-local`: A usable local Whisper installation. This can come from PATH, [uv](https://docs.astral.sh/uv/) tool installs, `pipx`, `pip`, or an active Python environment. Use `media-transcriber setup whisper-local` for guided setup. Default model: `turbo`.
- `faster-whisper`: Whisper weights through CTranslate2 (INT8 on CPU, FP16 on CUDA). Found in the active Python or a uv-managed environment (`uv run --with faster-whisper`, built automatically on first use). Use `media-transcriber setup faster-whisper`. Default model: `turbo`; turbo weights (~1.6 GB) download on first use.
- `whisper-cpp`: [whisper.cpp](https://github.com/ggml-org/whisper.cpp) CLI (`whisper-cli` on PATH, or `MEDIA_TRANSCRIBER_WHISPERCPP_COMMAND`), no Python. Quantized ggml weights download into the cache on first use (~574 MB for `turbo`); `large-v3` and `turbo` are pinned to q5_0 quantization. Use `media-transcriber setup whisper-cpp`.
- `parakeet`: NVIDIA NeMo with PyTorch. Found automatically when `nemo_toolkit` is installed in the active Python; otherwise a uv-managed environment is used (`uv run --with "nemo-toolkit[asr]"`, built automatically on first use). Use `media-transcriber setup parakeet` for guided setup. Model weights (~1.2 GB) download automatically on the first transcription. GPU (CUDA) recommended; falls back to CPU.
- `granite`: IBM Granite Speech 5.0 2B through transformers (active Python or uv-managed environment). Text-only output, so subtitles get one cue per ~2-minute chunk. Default model: `ibm-granite/granite-speech-5.0-2b` (~4 GB). Use `media-transcriber setup granite`.
- `voxtral`: Mistral Voxtral Mini 3B through transformers (active Python or uv-managed environment). Text-only output, one cue per ~2-minute chunk. Default model: `mistralai/Voxtral-Mini-3B-2507` (~7 GB). Use `media-transcriber setup voxtral`.
- `transcribe-cpp`: [Cohere Transcribe 2](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) (2B and Nano) and [Parakeet Ultra](https://huggingface.co/moondream/parakeet-ultra) as GGUF files on [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp), on CPU or an NVIDIA GPU. The runtime is its Python package (`transcribe-cpp`, `numpy`; found in the active Python or a uv-managed environment built automatically on first use). Word-level timestamps; 14 languages with Cohere, 25 with Parakeet Ultra. Long audio is segmented by the runtime itself, so files are never split. Default model: `cohere-transcribe-2.0`; also `cohere-transcribe-2.0-nano` and `parakeet-ultra`. Model files already on the machine are reused before anything is downloaded, see [Models on this machine](#models-on-this-machine). Use `media-transcriber setup transcribe-cpp`.
- `whisper-api`: OpenAI API key (`OPENAI_API_KEY` env var or `--api-key`). Default model: `gpt-transcribe`; `whisper-1` still works but is deprecated by OpenAI and shuts down on Feb 26, 2027.

`uv add openai-whisper` is only appropriate inside a Python project. For general CLI setup, prefer a tool-style install such as `uv tool install openai-whisper`, `pipx install openai-whisper`, or `python -m pip install -U openai-whisper`.

## Usage

### Transcribe

```bash
# Single file, output written next to the input file
media-transcriber transcribe ./recordings/interview.mp4

# Single file, explicit output folder
media-transcriber transcribe ./recordings/interview.mp4 ./transcripts

# Folder input
media-transcriber transcribe ./recordings ./transcripts

# Preset, model, and device
media-transcriber transcribe ./data/input ./data/output --preset accurate
media-transcriber transcribe ./data/input ./data/output -m medium -d cpu

# NVIDIA Parakeet TDT 0.6B v3 (local, GPU recommended)
media-transcriber transcribe ./data/input ./data/output -b parakeet
media-transcriber transcribe ./data/input ./data/output -b parakeet -d cuda

# Cohere Transcribe 2 and Parakeet Ultra on transcribe.cpp (reuses model files found on the machine)
media-transcriber transcribe ./data/input ./data/output -b transcribe-cpp
media-transcriber transcribe ./data/input ./data/output -b transcribe-cpp -m parakeet-ultra
media-transcriber transcribe ./data/input ./data/output -b transcribe-cpp --style verbatim --language en

# Custom local Whisper command
media-transcriber transcribe ./meeting.mp4 --whisper-command "whisper"

# OpenAI API backend
media-transcriber transcribe ./data/input ./data/output -b whisper-api --api-key <key>

# Split long files before transcription
media-transcriber transcribe ./data/input ./data/output --split-threshold 900

# Enhance degraded audio before transcription (opt-in)
media-transcriber transcribe ./data/input ./data/output --enhance

# Enhance only, without transcribing (audition the result first)
media-transcriber enhance ./recording.wav ./out --report

# Keep temporary files in ./data/output/temp
media-transcriber transcribe ./data/input ./data/output --keep-temp

# Output only subtitles
media-transcriber transcribe ./data/input ./data/output -f srt

# JSON output for agents
media-transcriber transcribe ./data/input ./data/output --json
```

### Doctor

Check readiness for the default or selected transcription path. Enhancer availability is always shown (remote enhancers are only probed when selected or with `--all`, so a plain `doctor` never makes network requests); a selected enhancer is fatal when missing:

```bash
media-transcriber doctor
media-transcriber doctor --backend whisper-api
media-transcriber doctor --backend whisper-api --api-key <key>
media-transcriber doctor --whisper-command "whisper"
media-transcriber doctor --enhancer deepfilternet
media-transcriber doctor --all
media-transcriber doctor --json
media-transcriber doctor --no-cache
```

**Probe cache.** Discovering local Whisper or DeepFilterNet spawns a Python process that imports PyTorch, which costs seconds. Dependency probe results (ffmpeg, Whisper, DeepFilterNet, NeMo, CUDA availability) are therefore cached on disk and reused across commands: positive results for 1 hour, "not found" results for 10 minutes. This makes repeated `doctor` and `transcribe` runs start in a fraction of a second instead of re-probing every time. The cache is skipped automatically when `MEDIA_TRANSCRIBER_WHISPER_COMMAND` / `MEDIA_TRANSCRIBER_DFN_COMMAND` overrides are set, invalidated after a `setup` install, and self-heals if a cached tool stops launching. Bypass it for a single run with `--no-cache` (doctor) or `MEDIA_TRANSCRIBER_NO_CACHE=1` (any command). The cache lives in the platform cache directory (`~/.cache/media-transcriber` on Linux, `~/Library/Caches/media-transcriber` on macOS, `%LOCALAPPDATA%\media-transcriber\cache` on Windows) and can be redirected with `MEDIA_TRANSCRIBER_CACHE_DIR`.

**Model search.** The `transcribe-cpp` backend looks for its model files at every run. Files an earlier search found are remembered for an hour and reused while their size and modification time are unchanged, so repeated runs skip the search; `models scan` and `doctor` always search anew.

### Setup

Run guided setup when readiness fails:

```bash
media-transcriber setup whisper-local
media-transcriber setup faster-whisper
media-transcriber setup whisper-cpp
media-transcriber setup parakeet
media-transcriber setup granite
media-transcriber setup voxtral
media-transcriber setup transcribe-cpp
media-transcriber setup whisper-api
```

Setup can offer to run package managers after confirmation, validates the result, and can run an optional smoke test. It does not write Media Transcriber config files or store API keys.

For `deepfilternet`, setup installs the `deepfilternet` Python tool (uv/pipx/pip) with `torchaudio` pinned below 2.9 — deepfilternet 0.5.6 is incompatible with newer torchaudio releases. The DeepFilterNet 3 model weights download automatically on first use.

For `parakeet`, setup verifies a usable NVIDIA NeMo runtime (active Python or a uv-managed environment) and offers install paths: a uv-managed environment (nothing installed globally; the environment with NeMo + PyTorch is built automatically on first use) or `pip install "nemo-toolkit[asr]"` into the active Python.

### Models on this machine

The `transcribe-cpp` backend reads GGUF model files that other applications use too (Handy, for one). Instead of downloading another copy, a run takes its model from the first place that has it:

1. `--model-path <file>` (or `MEDIA_TRANSCRIBER_MODEL_PATH`)
2. the path saved for that model with `models use`
3. a file found where applications keep models: this app's cache, Hugging Face caches (`HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, `HF_HOME/hub`, `~/.cache/huggingface/hub`, and every Windows profile's when running under WSL), Handy's models folder, and the `models` folder of each desktop app (`AppData\Local\<app>\models` on Windows, `~/.local/share/<app>/models`, `~/Library/Application Support/<app>/models`)
4. otherwise a download of the Q8_0 build into this app's cache, checked against the published SHA-256

```bash
# The model files media-transcriber can use, then the other speech models found on the machine
media-transcriber models scan

# Also hash each file and compare it with the official publish
media-transcriber models scan --verify

# Crawl further: the home folder and the Windows profiles visible from WSL, or only the folders you name
media-transcriber models scan --deep --path /mnt/s --path "D:\Models"

# Always take a model from a file that already exists
media-transcriber models use parakeet-ultra "/path/to/parakeet-ultra-Q8_0.gguf"

# Bring a model's file into this app's cache, so runs load it from this filesystem instead of a slow or remote one
media-transcriber models copy cohere-transcribe-2.0

# Point one run at a file, or skip the search and rely on the saved path, this app's cache, or a download
media-transcriber transcribe in.mp4 -b transcribe-cpp --model-path "/path/to/cohere-transcribe-2.0-Q8_0.gguf"
media-transcriber transcribe in.mp4 -b transcribe-cpp -m cohere-transcribe-2.0-nano --no-model-scan
```

Files are identified by their GGUF header rather than by name, so a renamed file or a hash-named cache blob still counts, while a GGUF the runtime cannot load is listed but never used. Interrupted downloads (`.part`, `.incomplete`) are ignored. Files are used where they lie, so nothing is duplicated; `models copy` brings one into this app's cache when it sits on another filesystem. `doctor` shows how each model resolves, and saved paths live in `models/pointers.json` inside the cache directory.

## Update

`media-transcriber update` compares the installed version against the npm registry and updates in place:

```bash
media-transcriber update            # Check and install the latest version (asks first)
media-transcriber update --check    # Only report whether a new version exists
media-transcriber update --yes      # Skip the confirmation prompt
```

Behavior depends on how media-transcriber is running: a global npm install is updated via `npm install -g media-transcriber@latest`; an npx run prints guidance (npx caches don't self-update — use `npx media-transcriber@latest`); a git checkout prints the `git pull` workflow.

## Execution Options

All parameters are passed at execution time (stateless CLI).

| Field | Type | Default | Description |
| ---- | ---- | ---- | ---- |
| `input` | string | required | Input file or folder |
| `output` | string | optional for files, required for folders | Output folder |
| `backend` | string | `whisper-local` | Transcription backend: `whisper-local`, `faster-whisper`, `whisper-cpp`, `parakeet`, `granite`, `voxtral`, `transcribe-cpp`, `whisper-api` |
| `whisperModel` | string | backend default | Model name (e.g. `turbo` for whisper-local, `parakeet-tdt-0.6b-v3` for parakeet, `cohere-transcribe-2.0` or `parakeet-ultra` for transcribe-cpp, `gpt-transcribe` for whisper-api) |
| `preset` | `fast`, `balanced`, or `accurate` | unset | Friendly quality preset (`whisper-local`, `faster-whisper`, and `whisper-cpp` map to `base`, `small`, `large-v3`) |
| `device` | `auto`, `cuda`, or `cpu` | `auto` | Processing device policy |
| `enhancer` | `none`, `basic`, `deepfilternet`, or `unise` | `none` | Audio enhancement engine |
| `enhanceProfile` | `asr` or `master` | `asr` | Enhancement post-processing profile |
| `enhanceOptions.declick` | boolean | `false` | Declicking in the enhancement chain |
| `enhanceOptions.humNotch` | boolean | `true` | Mains-hum analysis/notching |
| `enhanceOptions.howlNotch` | boolean | `false` | Feedback-howl notching |
| `enhanceOptions.dfnAttenLimDb` | number | unset | DeepFilterNet attenuation limit (0-40) |
| `enhanceOptions.loudnessTargetLufs` | number | `-16` | loudnorm target (master profile) |
| `allowUpload` | boolean | `false` | Consent for remote enhancers |
| `maxDurationSeconds` | number | `1200` (`86400` for `transcribe-cpp`) | Split files longer than this threshold; backends that segment long audio themselves declare a higher limit |
| `keepIntermediateFiles` | boolean | `false` | Keep temp files with `--keep-temp` |
| `tempFolder` | string | `<outputFolder>/temp` | Temp working folder |
| `outputFormats` | `txt`, `srt`, or both | `txt,srt` | Output transcript formats |
| `openaiApiKey` | string | env/flag | API key for OpenAI backend |
| `localWhisperCommand` | string | env/flag | Override command for local Whisper |
| `modelPath` | string | env/flag | Model file for backends that load one |
| `transcriptStyle` | `clean` or `verbatim` | `clean` | Cohere Transcribe output style |
| `language` | string | unset | Spoken language hint (ISO 639-1) |

## Commands

### `transcribe <input> [output]`

- Accepts either a single file or a directory.
- For a single input file, `[output]` is optional. If omitted, output files are written next to the source file.
- For a directory input, `[output]` is required.

Options:

- `-m, --model <name>`: Backend model name (depends on `--backend`; run `doctor` to list them)
- `--preset <name>`: Quality preset: `fast`, `balanced`, or `accurate`
- `-d, --device <type>`: Processing device: `auto`, `cuda`, or `cpu`
- `-b, --backend <name>`: Transcription backend: `whisper-local`, `faster-whisper`, `whisper-cpp`, `parakeet`, `granite`, `voxtral`, `transcribe-cpp`, or `whisper-api`
- `--enhance [engine]`: Enhance audio before transcription; engine: `basic` (default), `deepfilternet`, `unise`
- `--enhance-profile <profile>`: Enhancement post-processing: `asr` (default) or `master`
- `--declick`: Add declicking to the enhancement chain
- `--no-hum-notch`: Skip mains-hum analysis/notching during enhancement
- `--howl-notch`: Also notch sustained feedback howls
- `--dfn-atten <dB>`: DeepFilterNet attenuation limit (0-40)
- `--enhance-audio`: deprecated alias for `--enhance basic` (hidden from help)
- `--split-threshold <seconds>`: Split files longer than this duration before transcription (default: 1200 s; `transcribe-cpp`, which segments long audio itself, uses its own 24-hour limit)
- `--keep-temp`: Keep intermediate files in the temp folder
- `-f, --format <formats>`: Comma-separated output formats, such as `txt`, `srt`, or `txt,srt`
- `--json`: Emit machine-readable output to stdout and NDJSON progress events to stderr
- `--model-path <file>`: Model file for backends that load one (`transcribe-cpp`); replaces the search and the download (env: `MEDIA_TRANSCRIBER_MODEL_PATH`). Without `-m`, the model is read from the file
- `--no-model-scan`: Do not reuse model files other applications downloaded; take the saved path, this app's cache, or download
- `--style <style>`: Cohere Transcribe output: `clean` (default) drops fillers and repetitions, `verbatim` keeps them
- `--language <code>`: Spoken language for models that take a hint, as an ISO 639-1 code such as `en`; by default the model detects it

### `enhance <input> [output]`

Standalone enhancement: produce cleaned audio without transcribing, e.g. to audition the result before committing to an enhanced transcription run.

- Same input/output rules as `transcribe` (file or folder; folder requires `[output]`)
- Writes `<name>_enhanced.wav` per input file
- Engine is chosen with `--enhancer <name>` (default `basic`); tuning flags match `transcribe` (`--enhance-profile`, `--declick`, `--no-hum-notch`, `--howl-notch`, `--dfn-atten`, `--allow-upload`), defaulting to `--enhance-profile master`
- `--report`: also writes `<name>_enhancement.json` with the exact filter stages, detected notches, and measured loudness
- `--json`: machine-readable output to stdout, progress to stderr

### `tui`

Interactive terminal UI (OpenTUI). Runs everything the CLI runs by executing the real CLI as a child process and streaming its `--json` progress events.

- `s` opens the **staged-queue view**: every staged file across all folders with its status, `space` unstages, `a` clears the queue (running items are kept), `s`/`esc` returns to the browser — staged rows and search results keep their directory context in the name
- Lists move with `↑↓`/`j k` and jump with `PgUp`/`PgDn`/`Home`/`End`; the footer always shows the cursor position as `x/N` next to the staged count
- Main pane: Transcribe (backend, model, model file path, Cohere output style, preset, formats, output dir, device, enhancement engine + profile, split), Enhance (engine, profile, report), Doctor (live readiness panel, including where each model file comes from). Remote engines (`unise`) add an **Allow upload** consent toggle (`--allow-upload`); running `unise` without consent fails with the CLI's own message shown next to the run hint
- Enhancement tuning is reachable from both forms: **Declick**, **Hum notch**, **Howl notch** appear once an engine runs, and **DFN atten** only for `deepfilternet` (matching the CLI flags `--declick`, `--no-hum-notch`, `--howl-notch`, `--dfn-atten`)
- `r` runs pending and failed files only; `R` re-arms the whole queue first so finished files run again. The run hint counts `▶ done/total · elapsed` with the child's current step underneath, and ends with an `ok / failed / cancelled` summary toast
- `c` cancels an active run without leaving the TUI: the child is killed, the current row is marked `✗ cancelled`, and the rest of the queue stays pending. `ctrl+c` behaves like `q` (it asks before quitting mid-run)
- Rows keep their size when staged and show ✓/▶/✗ status; a failed row's error appears under the run hint when the cursor is on it
- Folders that disappear or cannot be read say so and fall back to the parent instead of pretending to be empty; folders above 500 entries skip the size column to stay instant
- `o` opens a finished output in your system app, `v` views an enhancement report, `?` shows all keys; quitting mid-run asks before killing the child process

```bash
media-transcriber tui
```

The TUI needs OpenTUI's native core: it re-execs under Bun >= 1.3.14 when available (or Node >= 26.4 with `--experimental-ffi`) and exits with a clear message otherwise. Every other subcommand works on any supported Node.

### `doctor`

- Checks `ffmpeg` and `ffprobe`
- Shows system information
- Checks readiness for the default backend, or a selected backend with `--backend <name>`
- Shows the enhancer inventory; `--enhancer <name>` checks one enhancer and makes it fatal if missing
- Accepts `--api-key` and `--whisper-command` so readiness can match a stateless transcribe invocation
- Use `--all` to show backend inventory without making optional missing backends fatal
- Use `--json` for machine-readable readiness output
- Exits with a non-zero code when the selected/default transcription path is not ready
- For backends that load model files, reports where each model resolves (found, downloads on first use, or why it cannot); `--model-path` is honored

### `setup [backend|enhancer]`

- Guides FFmpeg/ffprobe installation when missing
- Guides local Whisper setup through uv tool, pipx, pip, or existing installs
- `setup parakeet` verifies or installs the NVIDIA NeMo runtime (active Python or uv-managed environment)
- `setup faster-whisper`, `setup granite`, and `setup voxtral` verify or install their runtimes (active Python or uv-managed environment)
- `setup whisper-cpp` reports whether `whisper-cli` is reachable and prints install paths (Homebrew, conda-forge, build from source) plus the `MEDIA_TRANSCRIBER_WHISPERCPP_COMMAND` override
- `setup transcribe-cpp` verifies the transcribe.cpp runtime (active Python or uv-managed environment) and shows where each model file would come from
- `setup deepfilternet` guides the optional enhancer install (with the torchaudio<2.9 pin) and offers a smoke test
- Validates API credentials without storing secrets
- Offers an optional smoke test after readiness succeeds

### `models`

- `models scan`: lists the model files media-transcriber can use (quantization, size, location, path), then the other speech-model files found on the machine, interrupted downloads included, so duplicates are visible
- `--deep`: also crawl the home folder and the Windows profiles visible from WSL, or only the folders given with `--path <dir>` (repeatable); slower
- `--verify`: hash each candidate and compare it with the official file
- `--json`: machine-readable output
- `models use <model> <file>`: always take that model from the given GGUF file; models are `cohere-transcribe-2.0`, `cohere-transcribe-2.0-nano`, and `parakeet-ultra`
- `models copy <model> [file]`: copy the file a run would use, or the given file, into this app's cache on this filesystem; the copy is checked against the original, a path saved with `models use` moves onto it, and runs load it from there

### `update`

- Compares the installed version with the npm registry and updates in place
- Global npm installs: runs `npm install -g media-transcriber@latest` after confirmation (`--yes` to skip)
- npx runs: prints guidance (use `npx media-transcriber@latest`); git checkouts: prints the `git pull` workflow
- `--check`: only report whether a new version is available

## Audio Enhancement

Opt-in preprocessing for degraded sources (cassettes, field recordings, noisy rooms). Off by default: modern Whisper is noise-robust, and aggressive denoising can occasionally hurt accuracy on already-usable audio — for best results, A/B a sample with and without `--enhance`.

Engines (`--enhance <engine>`):

| Engine | Extras needed | What it does |
| ------ | ------------- | ------------ |
| `basic` | none | ffmpeg spectral denoise (`afftdn`) plus analysis-driven mains-hum notch filters |
| `deepfilternet` | optional install (`setup deepfilternet`) | DeepFilterNet 3 neural speech enhancement (MIT); CPU real-time capable, GPU optional |
| `unise` | none (remote) | UniSE restoration via a public Hugging Face Space. **Experimental**: uploads your audio (`--allow-upload` required), may sleep or rate-limit |

Every engine shares the same chain: optional `adeclick` → `highpass` 70 Hz → hum notches (auto-detected, e.g. 48.4 Hz on tape with speed flutter) → engine denoise → optional howl notches (`--howl-notch`). The `asr` profile stops there; `master` (default for the `enhance` command) adds compression, limiting, and two-pass loudness normalization to −16 LUFS for listening or archival.

Transparency: the exact ffmpeg filter stages and engine command used per file are recorded in a per-file enhancement report, included in `--json` results under `enhancement` and written to `<name>_enhancement.json` via `enhance --report`, so any enhancement step can be reproduced manually.

## AI Agent Integration

### Structured JSON

```bash
media-transcriber transcribe ./data/input ./data/output --json 2>/dev/null
```

### Progress Events (stderr)

In `--json` mode, NDJSON progress events are emitted to stderr.

Example:

```bash
media-transcriber transcribe ./data/input ./data/output --json 1>result.json
```

### Exit Codes

| Code | Meaning |
| ---- | ------- |
| `0` | Success (all files transcribed) |
| `1` | General error |
| `2` | Missing dependency |
| `3` | Configuration/argument error |
| `4` | No input files found |
| `10` | Partial success |

## Supported Formats

Input: `.m4a`, `.mp3`, `.mp4`, `.mkv`, `.wav`, `.flac`, `.ogg`, `.webm`

Output: `.txt`, `.srt`

## Development

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run build
```

Development workflow:

```bash
# Terminal 1: rebuild dist/ on changes
npm run dev

# Terminal 2: run the built CLI
node dist/index.js --help
node dist/index.js doctor
node dist/index.js transcribe ./test/input ./test/output
```

Available scripts:

```bash
npm run dev        # tsup --watch
npm run typecheck
npm test
npm run test:tui   # OpenTUI browser smoke (needs Bun for the test renderer)
npm run build
```

## License

MIT
