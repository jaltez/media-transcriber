# media-transcriber

Transcribe audio and video files to text and subtitles using pluggable AI backends, including local Whisper (openai-whisper, Faster-Whisper, whisper.cpp), NVIDIA Parakeet TDT, IBM Granite Speech, Mistral Voxtral, Cohere Transcribe 2 and Parakeet Ultra (GGUF on transcribe.cpp), and the OpenAI API.

## Quick Start

```bash
# Run directly with npx (no install)
npx media-transcriber doctor

# Or install globally
npm install -g media-transcriber

# Open the interactive terminal UI (requires Bun >= 1.3.14 or Node >= 26.4)
media-transcriber

# Check readiness for your default backend
media-transcriber doctor

# Run guided setup (recommends a backend for your machine)
media-transcriber setup

# Transcribe a single file or a folder
media-transcriber transcribe ./meeting.mp4
media-transcriber transcribe ./recordings

# Save defaults shared by the CLI and TUI
media-transcriber config set transcribe.backend transcribe-cpp

# Update to the latest published version
media-transcriber update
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

# Folder input (defaults to ./recordings/transcripts when output is omitted)
media-transcriber transcribe ./recordings
media-transcriber transcribe ./recordings ./transcripts

# Preview resolved backend, model file, and output paths without running
media-transcriber transcribe ./recordings --dry-run

# Preset, model, and device
media-transcriber transcribe ./data/input ./data/output --preset accurate
media-transcriber transcribe ./data/input ./data/output -m medium -d cpu

# NVIDIA Parakeet TDT 0.6B v3 (local, GPU recommended)
media-transcriber transcribe ./data/input ./data/output -b parakeet -d cuda

# Cohere Transcribe 2 and Parakeet Ultra on transcribe.cpp (reuses model files found on the machine)
media-transcriber transcribe ./data/input ./data/output -b transcribe-cpp
media-transcriber transcribe ./data/input ./data/output -b transcribe-cpp -m parakeet-ultra --style verbatim --language en

# Custom local Whisper command or OpenAI API backend
media-transcriber transcribe ./meeting.mp4 --whisper-command "whisper"
media-transcriber transcribe ./data/input ./data/output -b whisper-api --api-key <key>

# Split long files before transcription
media-transcriber transcribe ./data/input ./data/output --split-threshold 900

# Enhance degraded audio before transcription, or disable a saved enhancer for one run
media-transcriber transcribe ./data/input ./data/output --enhance
media-transcriber transcribe ./data/input ./data/output --no-enhance

# Enhance only, without transcribing (audition the result first)
media-transcriber enhance ./recording.wav ./out --report

# Keep temporary files, choose output format, or emit JSON
media-transcriber transcribe ./data/input ./data/output --keep-temp
media-transcriber transcribe ./data/input ./data/output -f srt
media-transcriber transcribe ./data/input ./data/output --json
```

**Skipped stretches and run log.** The `transcribe-cpp` runtime segments audio itself; a stretch its decoder cannot finish (its generation cap, typically continuous music or noise) is retried in smaller pieces and, if it still fails, skipped — the rest of the file still transcribes, and the skip is reported as a `▲` warning in the TUI log (and `warnings` per file in `--json`). Every workbench run also writes `logs/last-run.log` under the platform cache directory (`~/.cache/media-transcriber` on Linux) with the full log plus each failure's child stderr.

### Doctor

Check readiness for your saved or selected transcription path. `doctor` loads your saved `transcribe.backend` and `transcribe.enhancer` defaults unless overridden with flags. Local enhancer availability is always shown (remote enhancers are only probed with `--enhancer <name>` or `--all`, and skipped under `--all --no-remote`, so a plain `doctor` makes no network requests); a selected enhancer or a broken model path fails readiness.

```bash
media-transcriber doctor
media-transcriber doctor --backend whisper-api
media-transcriber doctor --backend whisper-api --api-key <key>
media-transcriber doctor --whisper-command "whisper"
media-transcriber doctor --enhancer deepfilternet
media-transcriber doctor --all
media-transcriber doctor --all --no-remote
media-transcriber doctor --json
media-transcriber doctor --no-cache
```

**Probe cache.** Discovering local Whisper or DeepFilterNet spawns a Python process that imports PyTorch, which costs seconds. Dependency probe results (ffmpeg, Whisper, DeepFilterNet, NeMo, CUDA availability) are cached on disk and reused across commands: positive results for 1 hour, "not found" results for 10 minutes. The cache is skipped automatically when `MEDIA_TRANSCRIBER_WHISPER_COMMAND` or `MEDIA_TRANSCRIBER_DFN_COMMAND` overrides are set, invalidated after a `setup` install, and self-heals if a cached tool stops launching. Bypass it for a single run with `--no-cache` (doctor) or `MEDIA_TRANSCRIBER_NO_CACHE=1` (any command). The cache lives in the platform cache directory (`~/.cache/media-transcriber` on Linux, `~/Library/Caches/media-transcriber` on macOS, `%LOCALAPPDATA%\media-transcriber\cache` on Windows) and can be redirected with `MEDIA_TRANSCRIBER_CACHE_DIR`.

**Model search.** The `transcribe-cpp` backend looks for its model files at every run. Files an earlier search found are remembered for an hour and reused while their size and modification time are unchanged, so repeated runs skip the search; `models scan` and `doctor` always search anew.

### Setup

Run guided setup to check dependencies and install missing engines or FFmpeg. With no target, `setup` recommends an engine for your machine and lets you choose interactively:

```bash
media-transcriber setup
media-transcriber setup ffmpeg
media-transcriber setup transcribe-cpp --set-default
media-transcriber setup whisper-local
media-transcriber setup faster-whisper
media-transcriber setup whisper-cpp
media-transcriber setup parakeet
media-transcriber setup granite
media-transcriber setup voxtral
media-transcriber setup whisper-api
media-transcriber setup deepfilternet
```

Setup offers package-manager installs after confirmation, validates the result, can run a smoke test, and can save a newly configured backend as your default (`--set-default`). It never stores API keys.

For `deepfilternet`, setup installs the `deepfilternet` Python tool (uv/pipx/pip) with `torchaudio` pinned below 2.9, because deepfilternet 0.5.6 is incompatible with newer torchaudio releases. The DeepFilterNet 3 model weights download automatically on first use.

For `parakeet`, setup verifies a usable NVIDIA NeMo runtime (active Python or a uv-managed environment) and offers install paths: a uv-managed environment or `pip install "nemo-toolkit[asr]"` into the active Python.
### Models on this machine

The `transcribe-cpp` backend reads GGUF model files that other applications use too (Handy, for one). Instead of downloading another copy, a run takes its model from the first place that has it:

1. `--model-path <file>` (or `MEDIA_TRANSCRIBER_MODEL_PATH`)
2. the path saved for that model with `models use`
3. a file found where applications keep models: this app's cache, Hugging Face caches (`HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, `HF_HOME/hub`, `~/.cache/huggingface/hub`, and every Windows profile's when running under WSL), Handy's models folder, and the `models` folder of each desktop app (`AppData\Local\<app>\models` on Windows, `~/.local/share/<app>/models`, `~/Library/Application Support/<app>/models`)
4. otherwise a download of the Q8_0 build into this app's cache, checked against the published SHA-256

```bash
# List usable model files and other speech models found on the machine
media-transcriber models scan

# Hash each candidate and compare it with the official publish
media-transcriber models scan --verify

# Scan specific folders directly, or crawl home and Windows profiles with --deep
media-transcriber models scan --path /mnt/s --path "D:\Models"
media-transcriber models scan --deep

# Pre-download a catalogue model with progress and resume support
media-transcriber models download cohere-transcribe-2.0

# Pin a model to an existing GGUF file, copy it into the app cache, forget the pin, or remove cached files
media-transcriber models use parakeet-ultra "/path/to/parakeet-ultra-Q8_0.gguf"
media-transcriber models copy cohere-transcribe-2.0
media-transcriber models forget parakeet-ultra
media-transcriber models remove cohere-transcribe-2.0

# Point one run at a file, or skip machine scanning and use saved path, cache, or download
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

## Shared Settings and Precedence

The CLI and TUI share one JSON settings file (`media-transcriber config path`; override its location with `MEDIA_TRANSCRIBER_CONFIG`). Only values that differ from built-in defaults are written to disk. For every run option, precedence is:

1. Explicit CLI flag
2. Saved value in `config.json`
3. Built-in default

| Config key | Default | Description |
| ---------- | ------- | ----------- |
| `transcribe.backend` | `whisper-local` | Transcription backend: `whisper-local`, `faster-whisper`, `whisper-cpp`, `parakeet`, `granite`, `voxtral`, `transcribe-cpp`, `whisper-api` |
| `transcribe.model` | `(engine default)` | Model name (e.g. `turbo`, `parakeet-tdt-0.6b-v3`, `cohere-transcribe-2.0`, `parakeet-ultra`, `gpt-transcribe`) |
| `transcribe.language` | `(auto)` | Spoken language hint (ISO 639-1, e.g. `en`, `pt-br`) |
| `transcribe.style` | `clean` | Cohere Transcribe output style: `clean` or `verbatim` |
| `transcribe.formats` | `txt, srt` | Output formats: `txt`, `srt`, or both |
| `transcribe.outputDir` | `(next to file)` | Default output folder for transcription |
| `transcribe.device` | `auto` | Processing device policy: `auto`, `cuda`, or `cpu` |
| `transcribe.splitThreshold` | `(engine limit)` | Split files longer than this duration in seconds (`1200` default; `86400` for `transcribe-cpp`) |
| `transcribe.enhancer` | `none` | Pre-transcription audio enhancer: `none`, `basic`, `deepfilternet`, `unise` |
| `transcribe.enhanceProfile` | `asr` | Enhancement profile during transcription: `asr` or `master` |
| `enhance.engine` | `basic` | Default engine for `media-transcriber enhance` |
| `enhance.profile` | `master` | Default profile for `media-transcriber enhance` |
| `enhance.outputDir` | `(next to file)` | Default output folder for `media-transcriber enhance` |
| `enhance.report` | `false` | Write `<name>_enhancement.json` next to each enhanced file |
| `enhanceOptions.declick` | `false` | Declicking in the enhancement chain |
| `enhanceOptions.humNotch` | `true` | Mains-hum analysis and notching |
| `enhanceOptions.howlNotch` | `false` | Feedback-howl notching |
| `enhanceOptions.dfnAtten` | `(engine default)` | DeepFilterNet attenuation limit in dB (`0` to `40`) |
| `tui.theme` | `auto` | TUI theme: `auto`, `dark`, or `light` |
| `tui.lastFolder` | `(unset)` | Last browsed folder in the TUI |
## Commands

### `transcribe <input> [output]`

- Accepts a single file or a directory. Also registered as the default command (`media-transcriber file.mp4`).
- For a single input file, `[output]` is optional; when omitted, outputs are written next to the source file.
- For a directory input, omitting `[output]` (when no `transcribe.outputDir` is saved) writes to `<input>/transcripts`. Nested subfolders are mirrored under the output directory so same-basename files never overwrite each other.

Options:

- `-m, --model <name>`: Backend model name (run `doctor` to list supported models per backend)
- `--preset <name>`: Quality preset (`fast`, `balanced`, or `accurate` for Whisper backends; overrides a saved model)
- `-d, --device <type>`: Processing device: `auto`, `cuda`, or `cpu`
- `-b, --backend <name>`: Transcription backend: `whisper-local`, `faster-whisper`, `whisper-cpp`, `parakeet`, `granite`, `voxtral`, `transcribe-cpp`, or `whisper-api`
- `--enhance [engine]`: Enhance audio before transcription (`basic` when bare, or `deepfilternet`, `unise`, `none`)
- `--no-enhance`: Disable audio enhancement for this run (overrides a saved `transcribe.enhancer`)
- `--enhance-profile <profile>`: Enhancement post-processing: `asr` (default) or `master`
- `--declick`: Add declicking to the enhancement chain
- `--no-hum-notch`: Skip mains-hum analysis and notching during enhancement
- `--howl-notch`: Also notch sustained feedback howls
- `--dfn-atten <dB>`: DeepFilterNet attenuation limit (0 to 40, DeepFilterNet only)
- `--allow-upload`: Consent to uploading audio when using a remote enhancer (`unise`)
- `--split-threshold <seconds>`: Split files longer than this duration before transcription
- `--keep-temp`: Keep intermediate files in the temp folder
- `-f, --format <formats>`: Comma-separated output formats (`txt`, `srt`, or `txt,srt`)
- `--api-key <key>`: OpenAI API key for `whisper-api` (env: `OPENAI_API_KEY`)
- `--whisper-command <cmd>`: Override command for local Whisper (env: `MEDIA_TRANSCRIBER_WHISPER_COMMAND`)
- `--model-path <file>`: Model file for backends that load one (`transcribe-cpp`; env: `MEDIA_TRANSCRIBER_MODEL_PATH`)
- `--no-model-scan`: Skip scanning other apps' model folders; use saved path, app cache, or download
- `--style <style>`: Cohere Transcribe output style: `clean` or `verbatim`
- `--language <code>`: Spoken language hint (ISO 639-1, e.g. `en`)
- `--dry-run`: Print resolved settings, model resolution, and planned output paths without running
- `--json`: Emit machine-readable JSON to stdout and NDJSON progress events to stderr

### `enhance <input> [output]`

Standalone enhancement to produce cleaned audio (`<name>_enhanced.wav`) without transcribing.

- Accepts a single file or a directory. For a single file, omitting `[output]` writes next to the source file; for a directory, omitting `[output]` (when no `enhance.outputDir` is saved) defaults to `<input>/enhanced`. Nested subfolders are mirrored under the output directory.
- Engine is chosen with `--enhancer <name>` (default `basic`), with `--enhance-profile` (default `master`), `--declick`, `--no-hum-notch`, `--howl-notch`, `--dfn-atten`, and `--allow-upload`.
- `--report`: also writes `<name>_enhancement.json` with filter stages, detected notches, and measured loudness.
- `--json`: machine-readable JSON to stdout and NDJSON progress to stderr.

### `config`

Show or update saved settings shared by the CLI and TUI:

```bash
media-transcriber config                                       # List all keys with (custom) / (default) provenance
media-transcriber config path                                  # Print config.json path
media-transcriber config get transcribe.backend                # Read one key
media-transcriber config set transcribe.backend transcribe-cpp # Save one default (also repairs a bad key)
media-transcriber config reset transcribe.device               # Reset one key to its default
media-transcriber config reset                                 # Remove config.json
```

Every `config` subcommand supports `--json`.

### `tui [folder]`

Interactive sidebar terminal UI (OpenTUI), also launched by bare `media-transcriber` on an interactive terminal. Runs every job through the real CLI in `--json` mode.

- **Five screens (`1` to `5`, or click the sidebar):** `Transcribe`, `Enhance`, `Models`, `Setup`, and `Settings`, with live badges across all screens and keyboard navigation on the rail.
- **Workbench (`Transcribe` / `Enhance`):** Browse folders and files (`↑↓`/`jk`, `Enter`/`→` open or stage, `←`/`h` parent, `space` toggle file or stage folder recursively, `a` add/clear all visible media, `t` toggle non-media files, `/` live recursive fuzzy search, `d` jump to path with `~` expansion, `p` or terminal paste to stage paths), plus a resizable options sidebar and a foldable full-width run log.
- **Queue and inspection:** Switch panes with `Tab`/`Shift+Tab` or clicks. In the queue, `space`/`x` removes an item, `a` clears finished rows, `X` clears all non-running rows, `y` copies the output path, `o` opens the output in your system app, and `v` opens a word-wrapped viewer with tabs for `.txt`, `.srt`, `.wav`, and `_enhancement.json` reports.
- **Run log:** a full-width strip under the panes keeps paths intact. `L` (or clicking `─ Log ─`) folds it into a one-line report of the latest entry; `↑↓`/`PageUp`/`PageDown` scroll it while it is focused, and the mouse wheel scrolls it anywhere. Short terminals start folded, tall ones expand it.
- **Running and progress:** `r` runs pending and failed files, `R` reruns everything, `c` stops any active job from any screen, and `F` (or clicking the readiness line) jumps straight to Setup for an unavailable engine. Progress bars reflect real part/byte fractions and elapsed/ETA time, including live model downloads.
- **Pane sizing:** `[` and `]` shrink or widen the focused pane — the options width on the right, the Files/Queue split on the left. Both persist to settings (`tui.optionsWidth`, `tui.filesShare`) and are also settable via `media-transcriber config set`.
- **Models, Setup, and Settings:** Scan, verify, download (`d`), copy to cache (`C`), pin (`u`), set as default run model (`s`), or delete cached models (`X`); inspect dependencies and run installers in place (`i`/`Enter`, `r` fresh re-check, `d` make default, `y` copy command); edit all defaults with live `(custom)` markers and in-place update checks.
- **Discoverability:** `Ctrl+K` opens the command palette and `F1`/`?` opens key help. Quitting (`q`/`Ctrl+C`) asks for confirmation when a job is active.

```bash
media-transcriber
media-transcriber tui ./recordings
```

The TUI requires OpenTUI's native core: it re-execs automatically under Bun >= 1.3.14 when on PATH, or under Node >= 26.4 (automatically enabling `--experimental-ffi`), and prints a clear message otherwise. Every other subcommand works on any supported Node.

### `doctor`

- Checks `ffmpeg`, `ffprobe`, your saved (or `-b`) backend, and enhancers.
- Prints supported models per backend and resolves local model files; model errors mark readiness false and include recovery steps.
- `--all` inspects every backend; `--no-remote` skips remote enhancer network probes; `--no-cache` bypasses the probe cache; `--json` outputs machine-readable JSON.

### `setup [target]`

- With no argument, recommends a backend for this machine and lets you pick interactively.
- Supports `ffmpeg`, any backend (`transcribe-cpp`, `whisper-local`, `faster-whisper`, `whisper-cpp`, `parakeet`, `granite`, `voxtral`, `whisper-api`), and enhancers (`deepfilternet`, `unise`).
- `--set-default` saves the configured backend to `config.json` when ready.
- `--json` outputs the install plan; `--install <choice>` runs a non-interactive install option and streams NDJSON progress with `--json`.

### `models`

- `models scan [--deep] [--path <dir>] [--verify] [--json]`: lists usable GGUF models and other speech models on the machine; `--path` scans the specified folders directly without requiring `--deep`.
- `models download <model> [--quant <quant>] [--json]`: downloads an official model artifact into the app cache with free-space check, HTTP Range resume, SHA-256 verification, and live progress.
- `models use <model> <file> [--json]`: pins a model to an existing GGUF file.
- `models copy <model> [file] [--json]`: copies a model into the app cache with progress and verification.
- `models forget <model> [--json]`: removes the saved path pin for a model.
- `models remove <model> [--json]`: deletes cached `.gguf` / `.part` files for a model from the app cache.

### `update`

- Compares the installed version with the npm registry and updates global npm installs in place (`--check`, `--yes`, `--json`).
- Prints actionable instructions for `npx` runs and `git` checkouts.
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

In `--json` mode, CLI argument and option errors also emit `{ "error": "config_error", "message": "..." }` to stdout and exit with code `3`.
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
| `1` | General error (or CLI argument parse error in human mode) |
| `2` | Missing dependency |
| `3` | Configuration, validation, or (`--json`) CLI argument error |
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
