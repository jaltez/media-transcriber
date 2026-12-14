/**
 * Headless integration test for the new sidebar TUI. Runs under Bun only
 * (OpenTUI's native core requires it on this repo's toolchain):
 *
 *   bun src/tui/browser.smoke.ts
 *
 * Drives the real app through OpenTUI's createTestRenderer with
 * mockInput/mockMouse, a fake CLI starter (no child processes), and asserts
 * on captured frames and spans: skeleton, keyboard + mouse parity, staging,
 * search, settings persistence, the run loop against the fake CLI, viewer
 * and help overlays, and quit confirmation.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestRenderer, KeyCodes } from "@opentui/core/testing";
import { loadSettings } from "../config/settings.js";
import { packageVersion } from "../version.js";
import { createTuiApp, type TuiDeps } from "./app.js";
import type { CliProcess, CliResult } from "./child.js";
let failures = 0;
function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
    console.log("--- frame ---");
    console.log(lastFrame);
    console.log("--- end frame ---");
  }
}

let lastFrame = "";

// --- Fixture ---------------------------------------------------------------
const dir = await mkdtemp(join(tmpdir(), "mt-browser-smoke-"));
const sub = join(dir, "sub");
const deep = join(sub, "deep");
await mkdir(sub);
await mkdir(deep);
await writeFile(join(dir, "clip.wav"), "x");
await writeFile(join(dir, "notes.txt"), "not media");
await writeFile(join(deep, "nested.mp3"), "x");
const settingsFile = join(tmpdir(), `mt-smoke-settings-${process.pid}.json`);
const transcriptFile = join(dir, "clip.txt");
const subtitleFile = join(dir, "clip.srt");
await writeFile(transcriptFile, "hello transcript with a very long paragraph that wraps cleanly inside the viewer overlay without clipping the final marker END_WRAP_OK");
await writeFile(subtitleFile, "1\n00:00:00,000 --> 00:00:02,000\nhello subtitle\n");
process.env["MEDIA_TRANSCRIBER_CONFIG"] = settingsFile;
// --- Fake CLI ----------------------------------------------------------------
const DOCTOR_REPORT = {
  system: { node: "24.0.0", platform: "linux", arch: "x64" },
  selectedBackend: "transcribe-cpp",
  dependencies: {
    ffmpeg: { available: true, name: "ffmpeg", version: "6.1.1" },
    ffprobe: { available: true, name: "ffprobe", version: "6.1.1" },
  },
  backends: [
    {
      name: "whisper-local", displayName: "Local Whisper", selected: false, available: false,
      error: "No usable local Whisper installation was found", defaultModel: "turbo", supportedModels: [],
    },
    {
      name: "transcribe-cpp", displayName: "transcribe.cpp", selected: true, available: true,
      version: "1.2.3", source: "app cache", defaultModel: "cohere-transcribe-2.0",
      supportedModels: ["cohere-transcribe-2.0"],
      models: [{ model: { id: "cohere-transcribe-2.0", displayName: "Cohere Transcribe 2.0" }, status: "size-match", quant: "Q8_0", path: "/models/cohere.gguf", source: "app cache", bytes: 100 }],
    },
  ],
  enhancers: [
    { name: "basic", displayName: "Basic (ffmpeg filters)", selected: true, available: true, requiresUpload: false, experimental: false },
  ],
  ready: true,
  errors: [],
  nextSteps: [],
};

const MODEL_SCAN_REPORT = {
  models: [
    {
      model: "cohere-transcribe-2.0", name: "Cohere Transcribe 2.0 (2B)", quant: "Q8_0",
      bytes: 2352361856, path: "/models/cohere-Q8_0.gguf", source: "app cache",
      official: true, verification: "verified", saved: false,
    },
    {
      model: "parakeet-ultra", name: "Parakeet Ultra (0.6B)", quant: "F16",
      bytes: 1256724448, path: "/models/parakeet-F16.gguf", source: "Hugging Face cache",
      official: true, verification: "not-checked", saved: false,
    },
  ],
  others: [
    { label: "Whisper large-v3", format: "mlmodelc", bytes: 3200000000, complete: true, location: "home", path: "/home/me/whisper-large-v3.mlmodelc" },
  ],
  pointers: {},
};

const SETUP_PLAN = {
  target: { kind: "backend", name: "whisper-local", displayName: "Local Whisper", experimental: false },
  ffmpeg: { ready: true, missing: [], options: [], manualCommands: [] },
  tool: {
    ready: false,
    error: "No usable local Whisper installation was found",
    installHint: "uv tool install openai-whisper",
    options: [
      { id: "uv-tool", group: "tool", label: "Install openai-whisper with uv tool", display: "uv tool install openai-whisper", needsTerminal: false },
      { id: "pipx", group: "tool", label: "Install openai-whisper with pipx", display: "pipx install openai-whisper", needsTerminal: false },
    ],
    manualCommands: ["uv tool install openai-whisper", "pipx install openai-whisper"],
  },
  ready: false,
};

interface FakeCall {
  args: string[];
  onStderrLine?: (line: string) => void;
  result: Promise<CliResult>;
  resolve(result: CliResult): void;
  cancel(): void;
}

const callsMade: FakeCall[] = [];

function fakeCli(args: string[], onStderrLine?: (line: string) => void): CliProcess {
  const { promise, resolve } = Promise.withResolvers<CliResult>();
  let cancelled = false;
  const call: FakeCall = {
    args,
    onStderrLine,
    result: promise,
    resolve,
    cancel() {
      cancelled = true;
      resolve({ code: null, stdout: "" });
    },
  };
  void promise.then(() => {
    void cancelled;
  });
  callsMade.push(call);
  if (args[0] === "doctor") {
    // The background readiness check answers immediately.
    queueMicrotask(() => resolve({ code: 0, stdout: JSON.stringify(DOCTOR_REPORT) }));
  }
  if (args[0] === "models" && args[1] === "scan") {
    queueMicrotask(() => resolve({ code: 0, stdout: JSON.stringify(MODEL_SCAN_REPORT) }));
  }
  if (args[0] === "models" && args[1] === "copy") {
    queueMicrotask(() => resolve({
      code: 0,
      stdout: JSON.stringify({ model: args[2], path: "/cache/copied.gguf", quant: "Q8_0", copied: true }),
    }));
  }
  if (args[0] === "models" && args[1] === "use") {
    queueMicrotask(() => resolve({
      code: 0,
      stdout: JSON.stringify({ model: args[2], path: args[3], quant: "Q8_0" }),
    }));
  }
  if (args[0] === "models" && args[1] === "forget") {
    queueMicrotask(() => resolve({ code: 0, stdout: JSON.stringify({ model: args[2], forgotten: true }) }));
  }
  if (args[0] === "models" && args[1] === "download") {
    queueMicrotask(() => {
      onStderrLine?.(JSON.stringify({ event: "model_progress", model: args[2], action: "download", bytes: 512 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024 }));
      resolve({ code: 0, stdout: JSON.stringify({ model: args[2], path: "/cache/downloaded.gguf", quant: "Q8_0", bytes: 1024 * 1024 * 1024 }) });
    });
  }
  if (args[0] === "models" && args[1] === "remove") {
    queueMicrotask(() => resolve({ code: 0, stdout: JSON.stringify({ model: args[2], removed: ["/cache/cohere.gguf"], bytesFreed: 2352361856, pointerCleared: false }) }));
  }
  if (args[0] === "setup" && args.includes("--json") && !args.includes("--install")) {
    // Real CLI exits MISSING_DEPENDENCY (2) when plan.ready is false.
    queueMicrotask(() => resolve({ code: SETUP_PLAN.ready ? 0 : 2, stdout: JSON.stringify(SETUP_PLAN) }));
  }
  if (args[0] === "update") {
    queueMicrotask(() => resolve({
      code: 0,
      stdout: JSON.stringify({ current: packageVersion, latest: "1.9.0", status: "available", context: "npm-global" }),
    }));
  }
  if (args[0] === "setup" && args.includes("--install")) {
    queueMicrotask(() => {
      onStderrLine?.(JSON.stringify({ event: "install_output", line: "pretend installer: resolved 5 packages" }));
      onStderrLine?.(JSON.stringify({ event: "install_done", ok: true }));
      // keep the install in flight briefly so the smoke sees the streamed log
      setTimeout(() => resolve({ code: 0, stdout: JSON.stringify({ install: { ok: true }, plan: SETUP_PLAN }) }), 250);
    });
  }
  return call;
}

function callIndex(argsPrefix: string[]): number {
  return callsMade.findIndex(call => call.args.slice(0, argsPrefix.length).join(" ") === argsPrefix.join(" "));
}

function lastCallIndex(argsPrefix: string[]): number {
  let found = -1;
  callsMade.forEach((call, index) => {
    if (call.args.slice(0, argsPrefix.length).join(" ") === argsPrefix.join(" ")) found = index;
  });
  return found;
}

const transcribeSuccess = (): string =>
  JSON.stringify({
    backend: "transcribe-cpp",
    files: [{ success: true, output: { txt: transcriptFile, srt: subtitleFile } }],
    summary: { totalFiles: 1, successful: 1, failed: 0, elapsed: 5 },
  });
const deps: TuiDeps = { cli: fakeCli, settingsFile };

const setup = await createTestRenderer({ width: 100, height: 30, enableMouseMovement: true, exitOnCtrlC: false });
const app = createTuiApp(setup.renderer, dir, deps);
let exitedEarly = false;
void app.exited.then(() => {
  exitedEarly = true;
});
const frame = () => setup.captureCharFrame();
const settle = async () => {
  await new Promise(resolve => setTimeout(resolve, 80));
  await setup.renderOnce();
};
const settleLong = async () => {
  await new Promise(resolve => setTimeout(resolve, 450));
  await setup.renderOnce();
};

try {
  await settle();
  lastFrame = frame();

  // --- Skeleton ---------------------------------------------------------------
  check("title bar shows the brand", lastFrame.includes("media-transcriber"));
  for (const label of ["Transcribe", "Enhance", "Models", "Setup", "Settings"]) {
    check(`rail shows ${label}`, lastFrame.includes(label));
  }
  check("title bar shows the version", lastFrame.includes(packageVersion));
  check("doctor ran in the background", callsMade.some(call => call.args[0] === "doctor"));
  check("startup doctor skips remote probes", callsMade.some(call => call.args[0] === "doctor" && call.args.includes("--no-remote")));
  check("readiness line reports the canned doctor report", lastFrame.includes("No usable local Whisper"));
  // --- Browser: folders before files, media only -------------------------------
  check("lists folders before files", lastFrame.indexOf("sub/") !== -1 && lastFrame.indexOf("clip.wav") !== -1 && lastFrame.indexOf("sub/") < lastFrame.indexOf("clip.wav"));
  check("hides non-media files by default", !lastFrame.includes("notes.txt"));

  // --- Hover paints the row ----------------------------------------------------------
  // Runs before any click: the test renderer's over-event tracking stops
  // re-firing once a renderable with a mouse handler was clicked.
  const hoverRect = app.test.rectOf("files:1");
  if (hoverRect) {
    await setup.mockMouse.moveTo(hoverRect.x + 1, hoverRect.y);
    await settle();
    // hoverBg #23272e arrives as an RGBA buffer in the captured spans
    const spans = JSON.stringify(setup.captureSpans());
    check("hover paints the row under the pointer", spans.includes('"0":35,"1":39,"2":46'));
    await setup.mockMouse.moveTo(1, 1);
    await settle();
  }

  // --- 'r' on an empty queue ----------------------------------------------------
  await setup.mockInput.pressKey("r");
  await settle();
  lastFrame = frame();
  check("'r' on an empty queue asks for files", lastFrame.includes("No files selected"));

  // --- 't' reveals all files ----------------------------------------------------
  await setup.mockInput.pressKey("t");
  await settle();
  lastFrame = frame();
  check("'t' shows non-media files", lastFrame.includes("notes.txt"));
  await setup.mockInput.pressKey("t");
  await settle();

  // --- Enter opens a folder, h goes back -----------------------------------------
  await setup.mockInput.pressKey(KeyCodes.RETURN); // sub/
  await settle();
  lastFrame = frame();
  check("enter opens folder", lastFrame.includes("deep/"));
  await setup.mockInput.pressKey("h");
  await settle();
  lastFrame = frame();
  check("'h' returns to parent", lastFrame.includes("clip.wav") && !lastFrame.includes("nested.mp3"));

  // --- Mouse: click stages a file, right-click unstages ----------------------------
  let rect = app.test.rectOf("files:1");
  check("file rows expose hit rects", rect !== undefined);
  if (rect) {
    await setup.mockMouse.click(rect.x + 1, rect.y);
    await settle();
    lastFrame = frame();
    check("click on a file row stages it", lastFrame.includes("1 added") && app.test.state().items.length === 1);
    check("queue pane lists the staged file", lastFrame.includes("clip.wav"));

    await setup.mockMouse.click(rect.x + 1, rect.y, 2);
    await settle();
    lastFrame = frame();
    check("right-click unstages", app.test.state().items.length === 0);
  }

  // --- Click on the Queue pane empty state does nothing ----------------------------
  const queueRect = app.test.rectOf("queue");
  if (queueRect) {
    await setup.mockMouse.click(queueRect.x + 2, queueRect.y + 1);
    await settle();
    check("click on the queue empty state stages nothing", app.test.state().items.length === 0);
    check("clicking the queue pane focuses it", app.test.state().focus === "queue");
    // the click focused the queue pane; hand focus back for the next phase
    await setup.mockInput.pressKey("\u001b[Z");
    await settle();
    check("shift+tab hands focus back to files", app.test.state().focus === "files");
  }

  // --- Wheel moves the file cursor --------------------------------------------------
  rect = app.test.rectOf("files:0");
  if (rect) {
    await setup.mockMouse.scroll(rect.x + 1, rect.y, "down");
    await settle();
    check("wheel moves the file cursor", app.test.state().filesCursor === 1);
  }

  // --- Tab cycles pane focus -----------------------------------------------------------
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await settle();
  check("tab moves focus to the queue", app.test.state().focus === "queue", `focus=${app.test.state().focus}`);
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await settle();
  check("tab moves focus to the options", app.test.state().focus === "options");
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await settle();
  check("tab reaches the log strip after options", app.test.state().focus === "log");
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await settle();
  check("tab wraps back through the rail", app.test.state().focus === "rail");
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await settle();
  check("tab returns to files", app.test.state().focus === "files");

  // --- Screens switch with 1 / 2 ----------------------------------------------------------
  await setup.mockInput.pressKey("2");
  await settle();
  check("'2' switches to Enhance", app.test.state().screen === "enhance" && frame().includes("Start enhancement"), `screen=${app.test.state().screen} focus=${app.test.state().focus}`);
  await setup.mockInput.pressKey("1");
  await settle();
  check("'1' switches back to Transcribe", app.test.state().screen === "transcribe");

  // --- Option cycling persists to the settings file -----------------------------------------
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await setup.mockInput.pressKey(KeyCodes.TAB); // files -> queue -> options
  await settle();
  check("focus reached the options pane", app.test.state().focus === "options", `focus=${app.test.state().focus}`);
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // Engine: whisper-local -> faster-whisper
  await settleLong(); // 300 ms save debounce
  const savedRaw = await readFile(settingsFile, "utf-8");
  check("settings file contains the changed engine", savedRaw.includes("faster-whisper"));
  await setup.mockInput.pressKey(KeyCodes.ARROW_LEFT); // back to whisper-local
  await settleLong();

  // Cycling Enhance must store "none"/"basic" (never invalid "off") and keep settings valid
  for (let i = 0; i < 5; i += 1) await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN); // Engine -> Enhance
  await settle();
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // none -> basic
  await settleLong();
  const enhancedSettings = await loadSettings(settingsFile);
  check("cycling Enhance stores valid 'basic' in settings", enhancedSettings.transcribe.enhancer === "basic");
  await setup.mockInput.pressKey(KeyCodes.ARROW_LEFT); // basic -> none
  await settleLong();
  const restoredSettings = await loadSettings(settingsFile);
  check("cycling Enhance back stores valid 'none' (displayed 'off')", restoredSettings.transcribe.enhancer === "none");
  await setup.mockInput.pressKey(KeyCodes.HOME); // back to Engine
  await settle();
  await setup.mockInput.pressKey("p"); // options pane: not a pane key; ensures focus does not leak
  await setup.mockInput.pressKey("\u001b[Z");
  await setup.mockInput.pressKey("\u001b[Z"); // options -> queue -> files
  await settle();
  await setup.mockInput.pressKey("/");
  await settle();
  check("pressing '/' enters search without injecting a literal slash", app.test.state().filter === "");
  await setup.mockInput.typeText("nested");
  await settle();
  lastFrame = frame();
  check("recursive search finds nested media", lastFrame.includes("nested.mp3"));
  await setup.mockInput.typeText("qqq");
  await settle();
  lastFrame = frame();
  check("'q' types into search without quitting", !exitedEarly && lastFrame.includes("nested"));
  await setup.mockInput.pressKey(KeyCodes.ESCAPE);
  await settle();
  lastFrame = frame();
  check("escape returns to folder listing", lastFrame.includes("sub/"));
  // --- 'd' overlay typing does not fire hotkeys; relative paths resolve --------------------------
  await setup.mockInput.pressKey("d");
  await settle();
  await setup.mockInput.typeText("quiet recordings");
  await settle();
  lastFrame = frame();
  check("'d' overlay typing does not quit or run", !exitedEarly && lastFrame.includes("quiet recordings"));
  await setup.mockInput.pressKey(KeyCodes.ESCAPE);
  await settle();
  lastFrame = frame();
  check("escape closes the 'd' overlay without submitting", !lastFrame.includes("quiet recordings"));
  await setup.mockInput.pressKey(KeyCodes.RETURN); // cursor on sub/
  await settle();
  await setup.mockInput.pressKey("d");
  await settle();
  await setup.mockInput.typeText("deep");
  await setup.mockInput.pressKey(KeyCodes.RETURN);
  await settle();
  lastFrame = frame();
  check("'d' jumps relative to the browsed folder", lastFrame.includes("nested.mp3"));
  await setup.mockInput.pressKey("h");
  await settle();

  // --- unise consent row and warning on the Enhance screen --------------------------------------
  await setup.mockInput.pressKey("2");
  await settle();
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await setup.mockInput.pressKey(KeyCodes.TAB); // files -> queue -> options
  await settle();
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // basic -> deepfilternet
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // deepfilternet -> unise
  await settle();
  lastFrame = frame();
  check("unise engine shows the Allow upload toggle", lastFrame.includes("unise") && lastFrame.includes("Allow upload"));
  check("unise without consent warns about upload", lastFrame.includes("remote service"));
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // unise -> basic (cycle wraps)
  await settleLong();
  // Toggle Declick on Enhance and confirm it sticks (does not revert!)
  await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN); // Engine -> Declick (Allow upload hidden for basic)
  await setup.mockInput.pressKey(KeyCodes.RETURN); // Declick: off -> on
  await settleLong();
  const afterDeclick = await loadSettings(settingsFile);
  check("toggling Declick on Enhance persists without reverting", afterDeclick.enhanceOptions.declick === true);
  await setup.mockInput.pressKey(KeyCodes.RETURN); // restore Declick -> off
  await settleLong();
  await setup.mockInput.pressKey("1");
  await settle();
  // --- Stage one file, run it through the fake CLI -----------------------------------------------
  await setup.mockInput.pressKey("h"); // the search phase left us in sub/
  await settle();
  await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN); // clip.wav
  await setup.mockInput.pressKey(" ");
  await settle();
  lastFrame = frame();
  check("space stages the cursor file", lastFrame.includes("1 added"));

  await setup.mockInput.pressKey("r");
  await settle();
  lastFrame = frame();
  const runCallIdx = callIndex(["transcribe"]);
  check("'r' spawns the CLI with --json", runCallIdx >= 0 && callsMade[runCallIdx]?.args.includes("--json"));
  check("the Start button turns into Stop", lastFrame.includes("Stop"));
  if (runCallIdx >= 0) {
    callsMade[runCallIdx]!.onStderrLine?.(JSON.stringify({ event: "step_start", file: join(dir, "clip.wav"), step: "transcribe" }));
    callsMade[runCallIdx]!.onStderrLine?.(JSON.stringify({ event: "step_progress", file: join(dir, "clip.wav"), step: "transcribe", current: 1, total: 1 }));
    await settle();
    lastFrame = frame();
    check("1-part transcribe start does not falsely show 100%", !lastFrame.includes("100%"));
    callsMade[runCallIdx]!.onStderrLine?.(JSON.stringify({ event: "step_progress", file: join(dir, "clip.wav"), step: "transcribe", current: 1, total: 1, fraction: 0.4, message: "clip.wav · 40%" }));
    await settle();
    lastFrame = frame();
    check("the step line names the file and shows real fraction", lastFrame.includes("Transcribing") && lastFrame.includes("40%"));
    callsMade[runCallIdx]!.resolve({ code: 0, stdout: transcribeSuccess() });
    await settle();
    await settle();
    lastFrame = frame();
    check("a finished run marks the row done", lastFrame.includes("Run done: 1 ok"));
  }

  // --- Stage a folder recursively, then page -------------------------------------------------------
  await setup.mockInput.pressKey(KeyCodes.ARROW_UP); // sub/
  await setup.mockInput.pressKey(" ");
  await settle();
  lastFrame = frame();
  check("space on a folder stages it recursively", lastFrame.includes("· 2 added"));

  await setup.mockInput.pressKey(KeyCodes.HOME);
  await settle();
  lastFrame = frame();
  check("Home jumps to the first row", lastFrame.includes("1/2 · 2 added"));
  await setup.mockInput.pressKey(KeyCodes.END);
  await settle();
  lastFrame = frame();
  check("End jumps to the last row", lastFrame.includes("2/2 · 2 added"));
  await setup.mockInput.pressKey("\u001b[5~"); // PgUp
  await settle();
  lastFrame = frame();
  check("PgUp moves up a page", lastFrame.includes("1/2 · 2 added"));

  // --- A failed run shows its error in the queue bottom title ---------------------------------------
  // Only sub/deep/nested.mp3 is still pending; the run is one file long.
  await setup.mockInput.pressKey("r");
  await settle();
  const failIdx = lastCallIndex(["transcribe"]);
  check("the rerun targets the pending file", failIdx > runCallIdx);
  if (failIdx >= 0) {
    callsMade[failIdx]!.resolve({
      code: 1,
      stdout: JSON.stringify({ error: "config_error", message: "engine exploded" }),
    });
    await settle();
    await settle();
    lastFrame = frame();
    check("a failed run marks the row failed", lastFrame.includes("Run done: 0 ok · 1 failed"));
    // select the failed row in the queue so its error shows in the bottom title
    await setup.mockInput.pressKey(KeyCodes.TAB); // focus queue
    await settle();
    await setup.mockInput.pressKey(KeyCodes.END);
    await settle();
    lastFrame = frame();
    check("the queue bottom title explains the failure", lastFrame.includes("engine exploded"));
  }

  // --- 'v' opens the viewer with the transcript ------------------------------------------------------
  await setup.mockInput.pressKey(KeyCodes.HOME); // back to the done transcript
  await settle();
  await setup.mockInput.pressKey("v");
  await settle();
  lastFrame = frame();
  check("'v' opens the viewer with wrapped transcript", lastFrame.includes("hello transcript") && lastFrame.includes("END_WRAP_OK"));
  await setup.mockInput.pressKey(KeyCodes.TAB);
  await settle();
  lastFrame = frame();
  check("Tab in viewer switches to the srt output tab", lastFrame.includes("hello subtitle"));
  await setup.mockInput.pressKey(KeyCodes.ESCAPE);
  await settle();
  lastFrame = frame();
  check("escape closes the viewer", !lastFrame.includes("hello transcript"));
  // --- F1 opens help ----------------------------------------------------------------------------------
  await setup.mockInput.pressKey(KeyCodes.F1);
  await settle();
  lastFrame = frame();
  check("F1 opens the help overlay", lastFrame.includes("Command palette") && lastFrame.includes("Help"));
  await setup.mockInput.pressKey(KeyCodes.ESCAPE);
  await settle();
  lastFrame = frame();
  check("escape closes help", !lastFrame.includes("esc closes"));

  // --- Command palette ----------------------------------------------------------------------------------
  await setup.mockInput.pressKey("\x0b"); // ctrl+k
  await settle();
  lastFrame = frame();
  check("ctrl+k opens the command palette", lastFrame.includes("Type a command") && lastFrame.includes("Command palette"));
  await setup.mockInput.typeText("help");
  await settle();
  lastFrame = frame();
  check("the palette narrows by query", lastFrame.includes("Help") && !lastFrame.includes("Reset all settings"));
  await setup.mockInput.pressKey(KeyCodes.RETURN);
  await settle();
  lastFrame = frame();
  check("running a palette command opens its target", lastFrame.includes("esc closes") || lastFrame.includes("Anywhere"));
  await setup.mockInput.pressKey(KeyCodes.ESCAPE);
  await settle();

  // --- ctrl+c during a run asks before quitting ---------------------------------------------------------
  await setup.mockInput.pressKey("R"); // rerun everything; both files spawn calls
  await settle();
  await setup.mockInput.pressKey("\u0003"); // ctrl+c
  await settle();
  await settle();
  lastFrame = frame();
  check("ctrl+c during a run asks before quitting", lastFrame.includes("Stop and quit"));
  await setup.mockInput.pressKey("n");
  await settleLong();
  // let the rerun finish so the app idles again
  for (let sweep = 0; sweep < 3; sweep += 1) {
    for (const call of callsMade) {
      if (call.args[0] === "transcribe") call.resolve({ code: 0, stdout: transcribeSuccess() });
    }
    await settleLong();
  }
  check("'n' keeps the app running", !exitedEarly);

  // --- Models screen -------------------------------------------------------------------------------------
  await setup.mockInput.pressKey("3");
  await settle();
  await settle();
  lastFrame = frame();
  const scanIdx = callIndex(["models", "scan"]);
  check("entering Models starts a scan", scanIdx >= 0);
  check("the scan lists the found model files", lastFrame.includes("cohere-transcribe-2.0") && lastFrame.includes("parakeet-ultra"));
  check("the models badge shows the file count", lastFrame.includes("✓2"));
  const modelRow = app.test.rectOf("models:2");
  if (modelRow) {
    await setup.mockMouse.click(modelRow.x + 1, modelRow.y);
    await settle();
    lastFrame = frame();
    check("clicking a model row shows its path in Details", lastFrame.includes("/models/parakeet-F16.gguf"));
  }
  await setup.mockInput.pressKey("C");
  await settle();
  const copyIdx = callIndex(["models", "copy"]);
  check("'C' copies into the app cache", copyIdx >= 0 && (callsMade[copyIdx]?.args.join(" ").startsWith("models copy parakeet-ultra /models/parakeet-F16.gguf") ?? false));
  await setup.mockInput.pressKey("x");
  await settle();
  lastFrame = frame();
  check("'x' switches to the other-models list with actions", lastFrame.includes("Other speech models") && lastFrame.includes("Whisper large-v3") && lastFrame.includes("Copy path"));
  await setup.mockInput.pressKey("x");
  await setup.mockInput.pressKey("1");
  await settle();

  // --- 'F' jumps from Transcribe directly to Setup for the unavailable engine ---
  const doctorCallsBefore = callsMade.filter(call => call.args[0] === "doctor").length;
  await setup.mockInput.pressKey("F");
  await settle();
  await settle();
  lastFrame = frame();
  check("'F' jumps to Setup with whisper-local pre-selected", app.test.screen() === "setup" && lastFrame.includes("✓ ffmpeg") && lastFrame.includes("Local Whisper"));
  await setup.mockInput.pressKey("i");
  await settle();
  const planIdx = callIndex(["setup", "whisper-local", "--json"]);
  check("'i' reads the install options even when CLI exits 2", planIdx >= 0);
  await settle();
  lastFrame = frame();
  check("the plan shows its install options", lastFrame.includes("Install openai-whisper with uv tool"));
  // 'i' now focuses actions directly (or Tab switches panes)
  if (app.test.state().focus !== "actions") {
    await setup.mockInput.pressKey(KeyCodes.TAB);
    await settle();
  }
  await setup.mockInput.pressKey(KeyCodes.RETURN);
  await settle();
  lastFrame = frame();
  check("return asks before running an installer", lastFrame.includes("Run this installer?"));
  await setup.mockInput.pressKey("y");
  await settle();
  await settle();
  const installIdx = callIndex(["setup", "whisper-local", "--install"]);
  check("'y' runs the chosen installer", installIdx >= 0 && callsMade[installIdx]?.args.join(" ").startsWith("setup whisper-local --install uv-tool --json"));
  lastFrame = frame();
  check("the installer output lands in the log", lastFrame.includes("pretend installer: resolved 5 packages"));
  await settleLong();
  lastFrame = frame();
  const doctorCallsAfter = callsMade.filter(call => call.args[0] === "doctor").length;
  check("a finished install re-checks the machine with --no-cache", doctorCallsAfter > doctorCallsBefore && callsMade.some(call => call.args[0] === "doctor" && call.args.includes("--no-cache")));
  // 'S' on Transcribe switches directly to the ready engine (transcribe-cpp)
  await setup.mockInput.pressKey("1");
  await settle();
  await setup.mockInput.pressKey("S");
  await settleLong();
  lastFrame = frame();
  check("'S' switches directly to ready engine transcribe-cpp", app.test.state().transcribe.backend === "transcribe-cpp" && lastFrame.includes("transcribe.cpp"));
  // Restore whisper-local for Settings assertions below
  await setup.mockInput.pressKey("5");
  await settle();
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // transcribe-cpp -> whisper-api
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT); // whisper-api -> whisper-local
  await settleLong();
  await setup.mockInput.pressKey("1");
  await settle();
  await setup.mockInput.pressKey("5");
  await settle();
  lastFrame = frame();
  check("Settings lists the section headers", lastFrame.includes("Transcription") && lastFrame.includes("Enhancement tuning") && lastFrame.includes("Interface") && lastFrame.includes("About"));

  // Settings now opens on first selectable row (Engine), not on the Transcription header
  check("Settings opens with Engine selected and help visible", lastFrame.includes("Speech-to-text engine"));
  // Language is 2 rows below Engine (Engine -> Model -> Language)
  await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN);
  await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN);
  await settle();
  await setup.mockInput.pressKey(KeyCodes.RETURN); // open the input overlay
  await settle();
  await setup.mockInput.typeText("english");
  await setup.mockInput.pressKey(KeyCodes.RETURN);
  await settle();
  lastFrame = frame();
  check("an invalid language warns by name", lastFrame.includes("Not a valid value for Language"));

  // Theme cycles to light and persists (16 selectable rows below Language)
  for (let i = 0; i < 16; i += 1) await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN); // to Theme
  await settle();
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT);
  await setup.mockInput.pressKey(KeyCodes.ARROW_RIGHT);
  await settleLong();
  const themedRaw = await readFile(settingsFile, "utf-8").catch(error => `READ FAILED: ${String(error)}`);
  check("the theme persists to the settings file", themedRaw.includes('"theme": "light"'), themedRaw.slice(0, 200));
  await setup.mockInput.pressKey(KeyCodes.ARROW_LEFT); // light -> dark -> auto (leave theme alone)
  await setup.mockInput.pressKey(KeyCodes.ARROW_LEFT);
  await settleLong();
  // Check for updates records the call and reveals the install action
  await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN);
  await setup.mockInput.pressKey(KeyCodes.ARROW_DOWN); // Version -> Check for updates
  await settle();
  await setup.mockInput.pressKey(KeyCodes.RETURN);
  await settleLong();
  const updateIdx = callIndex(["update", "--check"]);
  check("'Check for updates' queries npm", updateIdx >= 0 && callsMade[updateIdx]?.args.join(" ").startsWith("update --check --json"));
  await setup.mockInput.pressKey(KeyCodes.END); // scroll to the bottom rows
  await settle();
  lastFrame = frame();
  check("an available update adds the Install update row", lastFrame.includes("Install update") && lastFrame.includes("Update available"));
  await setup.mockInput.pressKey("1");
  await settle();

  // --- Deleted folder climbs to the parent ----------------------------------------------------------------
  const gone = join(dir, "gone");
  await mkdir(gone);
  await writeFile(join(gone, "inside.wav"), "x");
  await settle(); // focus is on the files pane after the screen switch
  await setup.mockInput.pressKey("g"); // reload so gone/ appears
  await settle();
  await settle();
  lastFrame = frame();
  check("reload lists the new folder", lastFrame.includes("gone/"));
  await setup.mockInput.pressKey(KeyCodes.RETURN); // folders sort first: gone/
  await settle();
  lastFrame = frame();
  check("entering the temporary folder lists its file", lastFrame.includes("inside.wav"));
  await rm(gone, { recursive: true, force: true });
  await setup.mockInput.pressKey("g");
  await settle();
  await settle();
  lastFrame = frame();
  check("deleted folder explains and climbs to the parent", !exitedEarly && lastFrame.includes("Can't read"));
  check("parent listing is restored", lastFrame.includes("clip.wav"));

  // let any rerun still in flight finish so teardown is quiet: the run loop
  // spawns the next file only after the previous call resolves, so sweep twice
  for (let sweep = 0; sweep < 3; sweep += 1) {
    for (const call of callsMade) {
      if (call.args[0] === "transcribe") call.resolve({ code: 0, stdout: transcribeSuccess() });
    }
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  await setup.renderOnce();

  const waitMs = (ms: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  };

  // --- Narrow (84x24) and too-small (60x18) startup checks ---------------------
  const narrow = await createTestRenderer({ width: 84, height: 24, enableMouseMovement: true, exitOnCtrlC: false });
  const narrowApp = createTuiApp(narrow.renderer, dir, deps);
  await waitMs(60);
  await narrow.renderOnce();
  const narrowFrame = narrow.captureCharFrame();
  check("narrow 84x24 renders workbench cleanly", narrowFrame.includes("media-transcriber") && narrowFrame.includes("Engine"));
  check("the log strip starts folded on a short terminal", narrowFrame.includes("─ Log ─ Ready."));
  narrowApp.destroy();

  // --- Wide layout: staged files sit beside the options pane, never under it ------
  // Regression: flex sized the panes from row text content, collapsing the queue
  // pane onto the options pane once files were staged (overlap at >= 150 cols).
  const wide = await createTestRenderer({ width: 160, height: 40, enableMouseMovement: true, exitOnCtrlC: false });
  const wideApp = createTuiApp(wide.renderer, dir, deps);
  await waitMs(60);
  await wide.mockInput.pressKey(KeyCodes.ARROW_DOWN); // clip.wav
  await wide.mockInput.pressKey(" ");
  await waitMs(80);
  await wide.renderOnce();
  const wideFrame = wide.captureCharFrame();
  const wideQueue = wideApp.test.rectOf("queue");
  const wideOptions = wideApp.test.rectOf("options");
  check(
    "wide layout keeps the queue pane beside the options pane",
    wideQueue !== undefined && wideOptions !== undefined
      && wideQueue.x + wideQueue.width <= wideOptions.x
      && wideQueue.width >= 24,
    `queue=${JSON.stringify(wideQueue)} options=${JSON.stringify(wideOptions)}`,
  );
  check("wide layout renders the queue pane title", wideFrame.includes("┌─Queue"));
  const bleedLines = wideFrame.split("\n").map(line => line.slice(wideOptions?.x ?? 0)).filter(line => line.includes("clip.wav"));
  check("staged files never bleed into the options pane", bleedLines.length === 0, bleedLines.join(" | "));
  check("wide layout renders the expanded log strip", wideFrame.includes("─ Log ─────"));

  // --- L folds the log strip to its one-line report ------------------------------
  await wide.mockInput.pressKey("L");
  await wide.renderOnce();
  const foldedFrame = wide.captureCharFrame();
  check("L folds the log into the header line", foldedFrame.includes("─ Log ─ Ready.") && !foldedFrame.includes("─ Log ─────"));
  await wide.mockInput.pressKey("L");
  await wide.renderOnce();
  check("L expands the log strip again", wide.captureCharFrame().includes("─ Log ─────"));

  // --- ] widens the focused Files pane and saves the split ------------------------
  const filesBefore = wideApp.test.rectOf("files");
  if (filesBefore) {
    await wide.mockInput.pressKey("]");
    await wide.renderOnce();
    const filesAfter = wideApp.test.rectOf("files");
    check("] widens the focused Files pane", (filesAfter?.width ?? 0) > (filesBefore?.width ?? 0), `before=${filesBefore?.width} after=${filesAfter?.width}`);
    check("the files share persists to settings", wideApp.test.state().settings.tui.filesShare === 0.7);
    const wideQueueAfter = wideApp.test.rectOf("queue");
    const wideOptionsAfter = wideApp.test.rectOf("options");
    check(
      "widening Files keeps the queue clear of the options pane",
      wideQueueAfter !== undefined && wideOptionsAfter !== undefined && wideQueueAfter.x + wideQueueAfter.width <= wideOptionsAfter.x,
      `queue=${JSON.stringify(wideQueueAfter)} options=${JSON.stringify(wideOptionsAfter)}`,
    );
    await wide.mockInput.pressKey("[");
    await wide.renderOnce();
    check("[ narrows the focused pane back", wideApp.test.rectOf("files")?.width === filesBefore?.width);
  }

  // --- ] widens the focused options pane and saves the width ----------------------
  await wide.mockInput.pressKey(KeyCodes.TAB); // files -> queue
  await wide.mockInput.pressKey(KeyCodes.TAB); // queue -> options
  await wide.renderOnce();
  const optionsBefore = wideApp.test.rectOf("options");
  await wide.mockInput.pressKey("]");
  await wide.renderOnce();
  check("] widens the focused options pane", (wideApp.test.rectOf("options")?.width ?? 0) > (optionsBefore?.width ?? 0), `before=${optionsBefore?.width} after=${wideApp.test.rectOf("options")?.width}`);
  check("the options width persists to settings", wideApp.test.state().settings.tui.optionsWidth === 56);

  // --- Log pane: focus it and scroll without crashing ------------------------------
  await wide.mockInput.pressKey(KeyCodes.TAB); // options -> log
  await wide.renderOnce();
  await wide.mockInput.pressKey(KeyCodes.ARROW_UP);
  await wide.mockInput.pressKey(KeyCodes.HOME);
  await wide.renderOnce();
  check("the log pane scrolls without crashing", !exitedEarly);
  wideApp.destroy();

  const tiny = await createTestRenderer({ width: 60, height: 18, enableMouseMovement: false, exitOnCtrlC: false });
  const tinyApp = createTuiApp(tiny.renderer, dir, deps);
  let tinyExited = false;
  void tinyApp.exited.then(() => { tinyExited = true; });
  await waitMs(60);
  await tiny.renderOnce();
  check("too-small terminal shows notice at startup", tiny.captureCharFrame().includes("Terminal too small") || tiny.captureCharFrame().includes("60"));
  await tiny.mockInput.pressKey("q");
  await waitMs(80);
  check("pressing 'q' exits the too-small overlay", tinyExited);
  tinyApp.destroy();
} finally {
  app.destroy();
  delete process.env["MEDIA_TRANSCRIBER_CONFIG"];
  await rm(dir, { recursive: true, force: true });
  await rm(settingsFile, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nbrowser smoke: all checks passed" : `\nbrowser smoke: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
