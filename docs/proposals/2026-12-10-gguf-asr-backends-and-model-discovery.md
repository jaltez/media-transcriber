# Proposal: Cohere Transcribe 2 + Parakeet Ultra on a GGUF runtime, with local model discovery

- **Status:** Implemented (2026-12-10) — see "Implementation notes" at the end for the
  decisions taken on the open questions, deviations from this draft, and measurements.
- **Date:** 2026-12-10

## 1. Summary

Add two new speech models — **Cohere Transcribe 2** (2B and Nano) and **Parakeet Ultra** — through
one shared runtime, and make the app **find and reuse model files that other applications already
downloaded** instead of downloading another copy.

Three findings drive the design:

1. **Both models already exist on this machine, as GGUF files** (SHA-256 verified against the
   official uploads), in two different application directories on the Windows side:
   - `C:\Users\jalte\AppData\Local\hex\models\cohere-transcribe-2.0-Q8_0.gguf` (2.19 GiB)
   - `C:\Users\jalte\.cache\huggingface\hub\models--handy-computer--parakeet-ultra-gguf\snapshots\39eeb551…\parakeet-ultra-Q8_0.gguf` (706 MiB)
2. Those GGUF files are the format read by **[transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)**
   (the engine behind the Handy dictation app). The "reference" runtimes for each model
   (Cohere's `transformers` implementation, Moondream's Photon) read different file formats and
   **cannot use them** — picking a reference runtime would force a second copy of each model.
3. Long inputs need two pipeline fixes regardless of runtime: backends that segment long audio
   themselves should not be split into 20-minute parts, and the SRT merge offsets parts by "end of
   the last cue" instead of the part's real start, which drifts on long files.

Recommended shape: one backend (`transcribe-cpp`, name open) hosting `cohere-transcribe-2.0`,
`cohere-transcribe-2.0-nano` and `parakeet-ultra`; a backend-declared duration limit so these run
as a single pass; exact part offsets in the merge; and a `models` command family
(`scan` / `list` / `use`) plus `--model-path`, with automatic reuse of verified local files.

## 2. Current state (codebase)

- Backend contract: `src/backends/types.ts` — `name`, `displayName`, `defaultModel`,
  `checkAvailability()`, `transcribe(options) → TranscriptSegment { txtFile, srtFile, partNumber }`,
  `supportedModels()`, `capabilities() { maxInputBytes? }`, `init(config)`.
- Every input is transcoded to MP3 (`src/pipeline/audio-converter.ts`), then split into
  equal-duration parts with `ffmpeg -c copy` when longer than `maxDurationSeconds`
  (default 1200 s, `src/config/schema.ts`), or larger than `capabilities().maxInputBytes`
  (`calculateSplitPartsForConstraints`, `src/pipeline/orchestrator.ts`). Size is already a
  backend-declared preprocessing constraint; duration is not.
- Each part is one `backend.transcribe()` call; every Python backend spawns a new process per
  call, so **the model is reloaded once per part**.
- `mergeTranscripts` (`src/pipeline/transcript-merger.ts`) offsets each part by the end time of
  the previous part's last cue (`cumulativeOffset = lastEndTime`), not by the part's real start.
- `src/backends/whisper-cpp.ts` + `src/deps/whisper-cpp.ts` are the template for a GGUF backend:
  weights cached under `cacheDirPath()`, `.part`-then-rename downloads, probe cache, GPU→CPU retry.
- Python discovery (`findPythonCommand`, `src/deps/whisper.ts`) probes `python3` only on POSIX;
  uv fallbacks (`src/deps/parakeet.ts`, `src/deps/speech-lm.ts`) do not pin a Python version.
- Surfaces that enumerate backends: `src/cli/commands/{transcribe,doctor,setup}.ts`,
  `BACKENDS` in `src/tui/app.ts:77`, README.
- No notion of a model file location exists: the only weight paths are media-transcriber's own
  downloads (whisper.cpp ggml); transformers/NeMo backends rely on the HF cache implicitly.

## 3. Evidence base

All facts below were checked on 2026-12-10 against the linked sources, the public HF/GitHub/PyPI
APIs, or this machine. Items I could not verify directly are marked **[inference]**.

### 3.1 The models

| | Cohere Transcribe 2 | Parakeet Ultra |
| --- | --- | --- |
| Weights | `CohereLabs/cohere-transcribe-2.0` (2B, `model.safetensors` 4,294,823,566 B), `…-2.0-nano` (450M, 912,147,414 B) | `moondream/parakeet-ultra` (`model.safetensors` 1,255,353,386 B, F16) |
| Released / license | 2026-12-07, Apache-2.0 | 2026-09-22, CC-BY-4.0 |
| Languages | 14, plus auto-detect (the detected language is not reported) | 25 European, auto |
| Timestamps | Word-level, 10 ms, from the same encoder pass (two alignment heads) | Word/token-level from TDT durations |
| Extras | `verbatim` (default) or `clean` transcript; forced aligner; no text on silence (HushBench 0.00 %) | Built-in VAD head segments long audio at pauses |
| English WER, Open ASR 7 sets | 4.39 % (2B), 5.22 % (Nano) — lowest open-weight at release | 5.80 % (v3: 6.26 %); FLEURS-25 9.55 % (v3 11.62 %); TED-LIUM long-form 1.94 % (v3 2.71 %) |
| Long-form mechanism | Audio cut into ≤35 s pieces at the lowest-energy point; **single-pass is not viable**: 15–31 % WER at 64–75 s, 56–103 % on 2–8 min | Cut at pauses into ≤30 s segments by the VAD head |
| Repo layout | HF transformers snapshot (`config.json` `model_type: cohere_asr_v2`, tokenizer, processor, `alignment_tokenizer/`) | `config.json` + `model.safetensors` + `tokenizer.json` only — **no `.nemo` file**; `config.json` is identical to `nvidia/parakeet-tdt-0.6b-v3`'s |

Sources: [Cohere model card](https://huggingface.co/CohereLabs/cohere-transcribe-2.0),
[Cohere docs](https://docs.cohere.com/v2/docs/transcribe),
[Parakeet Ultra card](https://huggingface.co/moondream/parakeet-ultra),
[Moondream release post](https://moondream.ai/blog/introducing-parakeet-redux-and-ultra).

Consequences:

- The existing `parakeet` backend (NeMo, `ASRModel.from_pretrained(model_name)`) cannot run
  Parakeet Ultra: the repo has no `.nemo` checkpoint and the transcribe.cpp docs state that
  "Moondream ships HF safetensors only" and a converter is needed to reach the NeMo layout.
  NeMo has no documented loader for this repo **[inference]**; a third-party `.nemo` conversion
  exists (`ncannings/parakeet-ultra-nemo`), which is consistent with that.
- Because `config.json` is shared with v3, **the config alone cannot tell Ultra from v3**;
  identification must use the weights (size/dtype) or GGUF metadata.

### 3.2 Runtimes

| | transcribe.cpp (GGUF) | `transformers` ≥ 5.27.0 | Photon (`moondream` / kestrel) | Cohere API |
| --- | --- | --- | --- | --- |
| Runs | **both** models | Cohere Transcribe 2 | Parakeet Ultra | Cohere Transcribe 2 |
| File format it reads | GGUF (Q4_K_M…F16/BF16) | HF safetensors snapshot | HF safetensors via HF cache | upload |
| Python | ≥ 3.9, no torch | ≥ 3.11, torch + torchaudio | 3.10–3.14, torch ≥ 2.8 + kestrel wheels | — |
| Hardware | CPU (tinyBLAS), Vulkan, CUDA, Metal, HIP | CPU / CUDA | NVIDIA GPU for speech (CPU for Ultra unverified) | — |
| Long input | Unbounded for both; segmentation inside | Every chunk becomes a batch row → caller must window **[inference]** | Files up to 24 h; `stream=True` snapshots | 25 MB per request |
| Word timestamps | Yes (Cohere 10 ms; Parakeet tokens) | Yes (10 ms) | Yes | Yes |
| Install | PyPI wheels: `transcribe-cpp==0.6.0` + `transcribe-cpp-native` (23 MB Linux / 18 MB Windows) or `transcribe-cpp-native-cu12` (258 MB) | multi-GB env **[estimate]** | multi-GB env **[estimate]** | API key |
| Maturity | v0.6.0 (2026-12-07), MIT; bindings README says "in development" | reference | reference | hosted |

- `transformers` v5.27.0 (PyPI, 2026-12-07, `requires_python >=3.11.0`) is the first tag containing
  `models/cohere_asr_v2` (present at `v5.27.0`, absent at `v5.26.0`). The ASR pipeline is not
  supported; `processor.apply_transcription_request()` + `generate()` must be used.
- transcribe.cpp publishes **no standalone CLI binary**: the native release tarballs contain
  `libtranscribe.so` + ggml libraries only (checked `transcribe-native-0.6.0-linux-x86_64-cpu-vulkan.tar.gz`).
  `transcribe-cli` requires a source build. The PyPI route is wheels only: `transcribe-cpp`
  (53 KB) plus a native package; `session.run(pcm)` takes 16 kHz mono float32 PCM and does not
  decode containers.
- transcribe.cpp validates both ports against their references: Cohere v2 against transformers
  tensor-by-tensor (69 cases), Parakeet Ultra against kestrel 0.9.1 "sample for sample",
  including the VAD cut points.
- Quantization guidance from transcribe.cpp: text WER within 0.03 pp of BF16 for every preset;
  "use Q8_0 or better when word timing matters"; on CPU the 2B BF16/F16 file is promoted to F32
  (~13 GB peak RSS), so CPU users should use Q8_0 (2.35–2.65 GB).
- Published CPU speed (AMD Ryzen 7 PRO 4750U, Q8_0): Cohere 2B 4.6–5.6× real time, Parakeet
  Ultra 11.6–15×. No GPU figures are published for transcribe.cpp itself.

### 3.3 What is already on this machine

WSL2, RTX 5080 (16 GB), 8 cores, 31 GB RAM; `/` 92 % full (82 GB free); `uv` 0.9.3; system
`python3` is 3.10.12.

ASR model files found (Windows drives scanned from WSL; see §3.5):

| Model | Format / quant | Size | Location | State |
| --- | --- | --- | --- | --- |
| **Cohere Transcribe 2.0** | GGUF Q8_0 | 2,352,361,856 B | `C:\Users\jalte\AppData\Local\hex\models\` | complete, **SHA-256 = official** |
| **Parakeet Ultra** | GGUF Q8_0 | 740,363,168 B | `C:\Users\jalte\.cache\huggingface\hub\models--handy-computer--parakeet-ultra-gguf\snapshots\39eeb551…\` | complete, **SHA-256 = official** |
| Parakeet TDT 0.6B v3 | GGUF Q8_0 | 739,508,576 B | `…\AppData\Local\hex\models\` | complete |
| Nemotron-3.5 ASR streaming 0.6B | GGUF Q8_0 | 751,094,240 B | Windows HF cache | complete |
| Cohere Transcribe 03-2026, Parakeet unified-en | GGUF | 1.65 GiB, 698 MiB | Windows HF cache `blobs\*.sync.part` | **interrupted downloads** |
| Whisper large-v3-turbo | `.pt` and ggml q5_0 | 1.54 GiB + 547 MiB | `~/.cache/whisper`, `~/.cache/media-transcriber/whisper.cpp` | **two full copies of one model** |
| Whisper large-v2 / large-v3 | `.pt` / ggml q5_0 | 2.94 GiB / 1.03 GiB | same dirs | complete |
| Granite Speech 5.0 2B, faster-whisper-small | HF snapshots | 4.4 GiB, 464 MiB | `/mnt/s/huggingface/hub` | complete (Voxtral and faster-whisper-turbo are partial) |
| Parakeet TDT v3 int8 (sherpa-onnx) | ONNX | 622 MiB | `~/.omp/agent/cache/tiny-models/…` | hash-free dir name, generic file names |

Not present anywhere: Cohere Transcribe 2 Nano, any safetensors copy of either new model,
Parakeet Redux.

Cache-layout facts that a scanner must cope with, all observed here:

- `HF_HUB_CACHE=/mnt/s/huggingface/hub` **and** `~/.cache/huggingface/hub` is a symlink to the
  same directory → the same files are reachable through two paths.
- A **second, independent HF cache** lives in the Windows profile
  (`C:\Users\jalte\.cache\huggingface\hub`, 3.8 GiB). A WSL run that only looks at `~` misses it.
- HF blobs and snapshot revisions are hash-named; only the parent directory
  (`models--handy-computer--parakeet-ultra-gguf`) carries the model name. The sherpa-onnx copy has
  a generic file name (`encoder.int8.onnx`) and is identifiable only by a parent directory.
- Interrupted downloads look like models: `blobs/<sha>.sync.part` with a `.lock` sibling.
- Another app already records "found elsewhere + receipt" for a model it does not own
  (`hex\models\found\parakeet_ultra.json`: path, bytes, sha256, mtime).

### 3.4 GGUF is not one format

GGUF headers of files named after the same model, from different publishers:

| File | `general.architecture` | KV count | Tensors | Identifying keys |
| --- | --- | --- | --- | --- |
| `handy-computer/cohere-transcribe-2.0-gguf` (Q8_0) | `cohere_v2` | 130 | 1779 | `general.name = "Cohere Transcribe 2.0"`, `general.version = 2.0`, `general.size_label = 2.1B` |
| `handy-computer/…-nano-gguf` | `cohere_v2` | 130 | 915 | `… = "Cohere Transcribe 2.0 nano"`, `size_label = 456M` |
| `cstr/cohere-transcribe-2.0-GGUF` (CrispASR) | `cohere-transcribe-v2` | 63 | 1779 | different dialect |
| `handy-computer/parakeet-ultra-gguf` | `parakeet` | 73 | 703 | `stt.parakeet.vad.*`, `stt.parakeet.segmenter.*`, `general.repo_url = …/moondream/parakeet-ultra` |
| `handy-computer/parakeet-tdt-0.6b-v3-gguf` | `parakeet` | 58 | 697 | `general.repo_url = …/nvidia/parakeet-tdt-0.6b-v3`, no VAD keys |
| `cstr/parakeet-ultra-GGUF` | `parakeet` | 27 | 725 | different dialect |

So a file name or an `architecture` string is not enough: identification needs the header's
name/version/size keys **and** a runtime-compatibility check (dialect = architecture + KV/tensor
signature), or a byte-for-byte match against a known artifact.

Official artifacts (handy-computer repos; size + SHA-256 from the HF API):

| Model | Q4_K_M | Q5_K_M | Q6_K | Q8_0 | F16 / BF16 |
| --- | --- | --- | --- | --- | --- |
| cohere-transcribe-2.0 | 1,404,711,296 | 1,660,023,168 | 1,838,045,568 | 2,352,361,856 | 4,343,263,616 |
| cohere-transcribe-2.0-nano | 334,728,224 | 385,788,960 | 420,820,000 | 527,797,280 | 941,902,880 |
| parakeet-ultra | 486,280,096 | 549,800,864 | 611,196,832 | 740,363,168 | 1,256,724,448 |

Q8_0 hashes: `5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca` (Cohere 2.0),
`007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59` (Parakeet Ultra) — the two
local files hash to exactly these.

### 3.5 Scan cost

A name-based crawl of `/mnt/c/Users/<user>`, `/mnt/s`, `/mnt/w` and `/mnt/c` (depth 7) from WSL
took **683 s** (three parallel `find`s over 9p). A scan limited to known cache roots is a handful
of `stat`s. Two lessons for the implementation: deep scanning must be opt-in, cancellable and
cached; and names with spaces ("System Volume Information") broke a naive shell prototype, so
candidate paths must be handled as data, never interpolated into a shell command.

## 4. Design — runtime and backend

**One backend for one runtime**, mirroring `whisper-cpp`:

- `src/deps/transcribe-cpp.ts`: discovery (active Python with `transcribe_cpp` importable → uv
  environment with `transcribe-cpp==0.6.*` and the `cu12` native package when CUDA is requested or
  detected, else the CPU/Vulkan native package), probe-cache key, install hint.
- `src/backends/transcribe-cpp.ts`: `defaultModel = "cohere-transcribe-2.0"`, models
  `cohere-transcribe-2.0`, `cohere-transcribe-2.0-nano`, `parakeet-ultra`; resolves the model file
  (§6), decodes the input to 16 kHz mono with ffmpeg, runs an embedded Python script through the
  discovered interpreter, writes `txt` + `srt` from word/token timestamps.
- Cue building reuses the existing grouping rule (≤7 s per cue, break on ≥0.7 s gaps,
  `group_words` in `src/deps/parakeet.ts`), lifted to a shared helper.
- Model options: `--style verbatim|clean` (Cohere only), `--language <iso-639-1>` (Cohere only,
  default auto). Parakeet Ultra accepts neither.
- `setup`, `doctor` (including `--all`/`--json`), transcribe help text, README and the TUI
  `BACKENDS` list are updated in the same change.

A spike on this machine settles the open runtime facts before the backend is written:

1. Does the `cu12` native wheel run on the RTX 5080? The build uses CUDA 12.9 and ggml's default
   architecture list includes `120a-real` **[inference from build files; not run]**; CPU is the
   fallback.
2. What is the GPU and CPU real-time factor for both models here?
3. Read throughput when the model sits on `/mnt/c` (9p) versus the WSL filesystem.
4. The 0.6.0 binding surface: device selection, `result.words` / token fields, progress, cancel.

Reference runtimes (`transformers`, Photon) and the Cohere cloud API are deliberately not in the
first slice: they read formats that are not on this disk, need multi-GB Python environments, and
Photon would still not give a CPU path for Ultra.

## 5. Design — long inputs

1. **Backend-declared duration limit.** Add `maxDurationSeconds?: number` to
   `BackendCapabilities`. The effective split threshold becomes
   `min(--split-threshold if given, backend limit)`, and when the flag is omitted the backend
   limit is the default. Existing backends declare nothing and keep 1200 s; the GGUF backend
   declares 4 h (RAM bound: 16 kHz float32 PCM is ~230 MB per hour). Result: a 2-hour video is one
   process, one model load, native segmentation — instead of six processes and five cut points.
2. **Exact part offsets.** The orchestrator already knows each part's real start
   (`partIndex × duration / parts`); pass it to the merger and drop the `lastEndTime` chaining.
   Today a part that ends in silence, music or no speech shifts every later cue earlier by that
   gap, and the error compounds per part. This changes SRT timing of existing backends on
   multi-part files — a bug fix, but a visible one.
3. **Silence-aligned split points** (optional, for backends that still split): snap each cut to
   the quietest moment within a few seconds of the target, instead of cutting mid-word.
4. **Progress.** The embedded script reports position (chunks done / total) so multi-hour files
   show movement in the CLI and the TUI instead of a silent `transcribe` step.

Not changed: the MP3 intermediate, enhancement chain, output formats.

## 6. Design — model catalogue, scan, path resolution

**Catalogue** (`src/models/catalog.ts`, single source of truth): per model id — runtime family,
identification keys, official artifacts (file name, bytes, SHA-256), source repo.

**Resolver**, in order: `--model-path` / `MEDIA_TRANSCRIBER_MODEL_PATH` → saved pointer →
media-transcriber's own cache → fast scan → download (Q8_0 by default). The chosen path and its
origin are printed in the configuration block and included in `--json` output.

**Scan tiers**

- Fast (default, runs before any download unless disabled): known roots — `HF_HOME`,
  `HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, the app's own cache dir, `~/.cache/huggingface/hub`,
  Windows-profile HF caches when running under WSL (`/mnt/c/Users/*/.cache/huggingface/hub`),
  Handy's models dir, and `AppData/*/Local/*/models`. Roots are resolved through symlinks and
  de-duplicated by real path.
- Deep (`--deep`, opt-in): crawl the given paths or drives for candidates
  (`*.gguf`, `*.safetensors`, `*.nemo`, `ggml-*.bin` above a size floor, or a model name anywhere
  in the path), skipping system and package-manager directories; cancellable; results cached.

**Verification of a candidate**

1. GGUF header → `general.architecture`, `general.name`, `general.version`, `general.size_label`,
   `general.file_type` (quant) and dialect signature → model id + quant, and whether the runtime
   can load it. A CrispASR-dialect file is reported as "found, not usable by this runtime".
2. Size equals an official artifact → `verified-by-size`; partial files (`.part`, `.incomplete`,
   `.sync.part`) are ignored.
3. `--verify` (or first use, cached by path + size + mtime) → SHA-256 equals the catalogue hash →
   `verified`. Unknown hash with a valid header is reported as `unverified` and still usable.
4. Files are used **in place**. `models copy <model>` is the one exception: it copies the file into
   this app's cache (SHA-256 checked against the original, a saved path moved onto the copy) when the
   file lies on a slow or remote filesystem. If the owning app replaces or deletes a file that is
   used in place, the fingerprint mismatch triggers re-resolution and a clear error.

**Command surface**

```
media-transcriber models scan [--deep] [--verify] [--path <dir>]... [--json]
media-transcriber models list                                  # catalogue + how each model resolves here
media-transcriber models use <model> <path>                   # save a pointer (see Q5)
media-transcriber models copy <model> [path]                 # copy the file into this app's cache
media-transcriber transcribe in.mp4 -b transcribe-cpp -m parakeet-ultra --model-path "<file>"
```

`doctor` gains a per-model "resolved: path (origin, status)" line; the TUI Doctor pane shows the
same list.

## 7. Risks

- **transcribe.cpp is 0.x** and its bindings are flagged "in development" (migration guides exist
  for 0.2 and 0.4). Mitigation: pin the exact version in the isolated environment.
- **Cross-OS file access.** The found files live on NTFS; a WSL run reads them over 9p. If the
  spike shows mmap through 9p is slow, the fallback is an explicit copy into the app cache.
- **Dialect drift.** A catalogue keyed on header keys plus SHA-256 keeps working when upstream
  adds quants, but a new GGUF dialect from the same publisher would need a catalogue entry.
- **Other apps' files change.** In-place use depends on the owner; the fingerprint check turns a
  silent corruption into a reported error.
- **Windows ↔ WSL paths differ.** Pointers are only valid on the OS that produced them. From WSL,
  Windows caches are scanned automatically; the reverse (Windows scanning WSL) is out of scope.

## 8. Verification plan

- Unit tests: catalogue matching (header keys, sizes, dialect rejection), resolver order, offset
  arithmetic in the merger, effective-threshold rule.
- Integration on this machine: both found files, SHA-verified, run from the CLI on GPU and CPU.
- Long input: a ≥ 2 h real file with silence gaps — check SRT drift against known cue times,
  single-process run, progress events, and a 20-minute whisper-local file before/after the offset
  fix.
- `models scan` fast tier under 1 s; deep tier cancellable and cached.
- `typecheck`, `vitest`, TUI smoke (`npm run test:tui`) after the last edit.

## 9. Open questions

| # | Question | My default |
| --- | --- | --- |
| Q1 | GGUF via transcribe.cpp as the only runtime for both models — agree? Reference runtimes (`transformers`, Photon) and the Cohere cloud API stay out unless you want them. | GGUF only, for now |
| Q2 | One backend `transcribe-cpp` holding all three models, or user-facing backends `cohere` and `parakeet-ultra` over the same runtime? | One backend |
| Q3 | Cohere transcript style by default: `verbatim` (as spoken, fillers kept) or `clean` (fillers and repetitions removed)? Existing Whisper backends output clean text. | `clean` |
| Q4 | For long inputs: stop splitting for the new backend, fix part offsets for **all** backends, and add silence-aligned cuts for backends that still split — all three in scope? | First two yes; silence-aligned cuts optional |
| Q5 | Model discovery: may `models use` persist pointers in the app cache dir, or flags/env only (the CLI is otherwise stateless)? Is automatic reuse of scanned files on first run wanted, or only on request? | Persist in cache dir; automatic reuse |
| Q6 | May I run the runtime spike here? It downloads the wheels (~300 MB) and executes both found models on the GPU. Which long audio/video file should I use for the long-input tests (`test/input` is empty)? | Spike + a ≥ 2 h file you name |
| Q7 | Should the scan report also list ASR models media-transcriber cannot use (other formats, interrupted downloads), to make duplicates visible? | Yes, in a separate section |

## 10. Phases

1. Spike (Q6): runtime facts, speed, 9p throughput, binding surface.
2. Long-input pipeline fixes (§5.1–5.2) — independent of the new backend.
3. Catalogue + resolver + scan + `models` commands; `doctor` integration.
4. `transcribe-cpp` backend, `setup`, help, README, TUI.
5. Verification pass (§8), release notes.

## Implementation notes (2026-12-10)

### Decisions on the open questions

| # | Decision |
| --- | --- |
| Q1 | GGUF on transcribe.cpp is the only runtime. `transformers`, Photon and the Cohere API are not implemented. |
| Q2 | One backend, `transcribe-cpp`, with models `cohere-transcribe-2.0` (default), `cohere-transcribe-2.0-nano`, `parakeet-ultra`. |
| Q3 | `clean` is the default transcript style (`--style verbatim` keeps fillers); `--language <code>` is optional, default is detection. |
| Q4 | No splitting for the new backend and exact part offsets for every backend shipped. Silence-aligned cuts for the other backends were not built. |
| Q5 | `models use <model> <file>` saves pointers in `<cache>/models/pointers.json`; found files are reused automatically. |
| Q6 | No test media was available, so the runtime was exercised on this machine with a public 11 s speech clip and synthetic long inputs built from it (23 minutes, 2 hours). |
| Q7 | `models scan` lists other speech-model files, interrupted downloads included, in a second section. |

### Deviations from the draft

- **No `models list` command.** `models scan` already lists every catalogue model, found or not.
- **Progress comes from pause-aligned windows.** The binding has no progress callback, so the transcription script cuts the audio at pauses near five-minute marks and reports after each window. Cuts are only placed in the middle of a pause at least 0.4 s long and 26 dB below the loud part of the recording; a stretch without such a pause stays whole. On the synthetic 23-minute file, sampled word timestamps stayed within 0.2 s of their true time; the two-hour file came out complete (576 of 576 sentences).
- **A one-day cap per call.** `transcribe-cpp` declares `maxDurationSeconds = 86400`, so the default split threshold for it is one day.
- **Search cache instead of a deep-scan cache.** Catalogue models found by a search are remembered for an hour and reused while the file's size and modification time are unchanged (`models-found-v1.json` in the cache directory, through the existing probe cache). `models scan` and `doctor` always search anew. Deep scan results are not cached.
- **Hashing is opt-in.** Runs identify a file by header and exact official size; `models scan --verify` adds the SHA-256 comparison, and a mismatching file is never picked. Downloads are always verified against the published SHA-256.
- **Known locations are searched in parallel.** The first sequential scan took 3.8 s on this machine, mostly latency on the Windows mounts; the parallel scan takes about 1 s.
- **Shared code.** Cue grouping (NeMo and transcribe.cpp) and transcript file writing (Parakeet, Granite, Voxtral, transcribe.cpp) each live in one module now.

### Measurements on this machine (RTX 5080, 16 GB)

| Run | Wall time |
| --- | --- |
| Parakeet Ultra, 2-hour file, one pass, 24 progress reports | 68 s |
| Cohere Transcribe 2.0, 23-minute file, one pass | 26 s |
| 11 s clip, Parakeet Ultra, whole command (model found through the cache, model loaded from the Windows drive) | 4–10 s |
| 11 s clip, CPU (`-d cpu`): Parakeet Ultra / Cohere 2.0 / Cohere 2.0 Nano | 4.2 s / 9.0 s / 1.7 s |
| Nano Q8_0 download (528 MB) with SHA-256 check, then first transcription | 8.4 s |
| 11 s clip, Cohere 2.0, whole command: model read from the Windows drive / from a copy in this app's cache | 12.4 s / 3.0 s (15.6 s / 5.3 s with a cold page cache) |
| `models copy cohere-transcribe-2.0` (2.35 GB, Windows drive to the Linux filesystem) | 38–42 s |

Loading Cohere Transcribe 2.0 (2.2 GB) from the Windows drive takes about 11 s per process; from the own cache on the Linux filesystem about 1.5 s.

The offset fix, measured with `whisper-local` on a 23-minute file split into five parts: the last cue moved from 1393.9 s (31 s late) to 1369.8–1372.6 s, where the speech is.

### Known limits

- A file is used where it lies. On WSL a model on a Windows drive is read over the 9p mount on every run, until `models copy` brings it into this app's cache.
- The runtime is pinned to transcribe.cpp 0.6.0, whose Python bindings are marked "in development".
- With `--device auto`, a GPU backend or out-of-memory error during a run makes the script start over on the CPU. This was exercised against a stand-in runtime only; a real GPU failure was not provoked.
- The Windows-native and macOS search locations follow each OS's documented paths. They were not run on those systems, and the unit tests inject locations instead of deriving them.
