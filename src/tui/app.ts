import {
  BoxRenderable,
  StyledText,
  TextRenderable,
  createClipboard,
  createHostClipboard,
  createRendererClipboardAdapter,
  createCliRenderer,
  CliRenderEvents,
  type CliRenderer,
  type KeyEvent,
  type PasteEvent,
  type Renderable,
  type TextChunk,
} from "@opentui/core";
import pc from "picocolors";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { ExitCode } from "../types/index.js";
import {
  DEFAULT_SETTINGS,
  explainSettingsError,
  loadSettings,
  saveSettings,
  SettingsError,
  type Settings,
} from "../config/settings.js";
import { packageVersion } from "../version.js";
import {
  buildDoctorArgs,
  enhanceFormFromSettings,
  transcribeFormFromSettings,
  type EnhanceForm,
  type TranscribeForm,
} from "./pure/args.js";
import { parseDoctorReport, type DoctorReport, type ScanReport, type SetupPlanJson, type UpdateReport } from "./pure/reports.js";
import { parsePastedPaths } from "./pure/paste-paths.js";
import {
  listDirectory,
  MAX_STATED_ENTRIES,
  scanMediaFiles,
  stageInto,
  type DirEntry,
  type QueueItem,
} from "./pure/queue.js";
import { startCli, openInSystemApp, type CliProcess, type CliStarter } from "./child.js";
import { BINDINGS, COMMANDS, hintsFor, lookup, normalizeKey, type Context } from "./commands.js";
import { OverlayHost, type OverlayState } from "./overlays.js";
import { NAV, PALETTES, resolveTheme, SPINNER_FRAMES, SYM, toneColor, type ScreenId, type Tone } from "./theme.js";
import { ListView, setPaneFocus, type Rect, type UiCtx } from "./widgets.js";
import { createWorkbench } from "./screens/workbench.js";
import { createModelsScreen } from "./screens/models.js";
import { createSetupScreen } from "./screens/setup.js";
import { createSettingsScreen } from "./screens/settings.js";

export interface ScanState {
  status: "idle" | "running" | "done" | "error";
  report: ScanReport | null;
  error?: string;
  deep: boolean;
  verified: boolean;
  others: boolean;
}

export interface TuiDeps {
  cli?: CliStarter;
  settingsFile?: string;
  settings?: Settings;
}

export interface AppState {
  screen: ScreenId;
  focus: string;
  themeName: "dark" | "light";
  settings: Settings;
  cwd: string;
  dirEntries: DirEntry[];
  dirError: boolean;
  showAllFiles: boolean;
  filterMode: boolean;
  filter: string;
  filterScan: string[] | null;
  items: QueueItem[];
  filesCursor: number;
  queueCursor: number;
  optionsCursor: number;
  logOffset: number;
  transcribe: TranscribeForm;
  enhance: EnhanceForm;
  job: { kind: "run" | "scan" | "models" | "install" | "update"; label: string; cancel(): void } | null;
  doctor: { status: "idle" | "running" | "done" | "error"; report: DoctorReport | null; checkedAt: number; error?: string };
  scan: ScanState;
  install: { target: string; plan: SetupPlanJson | null; status: "idle" | "loading" | "ready" | "error"; log: string[] };
  update: { status: "idle" | "checking" | "error" | "available" | "installed"; report: UpdateReport | null };
  installLog: string[];
  logs: string[];
  lastRunSummary: string;
  lastRunTone: Tone;
  run: { active: boolean; mode: "transcribe" | "enhance"; total: number; done: number; startedAt: number; fileFraction: number; lastStep: string };
  toast: { text: string; tone: Tone } | null;
}

export interface ScreenHost {
  state: AppState;
  ctx: UiCtx;
  setScreen(id: ScreenId): void;
  focus(pane: string): void;
  toast(text: string, tone?: Tone): void;
  startJob(
    kind: "run" | "scan" | "models" | "install" | "update",
    label: string,
    args: string[],
    onStderrLine?: (line: string) => void,
  ): CliProcess | null;
  cancelJob(): void;
  refreshDoctor(): void;
  updateSettings(mutate: (draft: Settings) => void): void;
  syncForms(): void;
  openOverlay(o: OverlayState): void;
  closeOverlay(): void;
  copyText(text: string, what: string): void;
  openPath(path: string): void;
  stagePaths(paths: string[]): number;
  stageFromClipboard(): Promise<void>;
  loadDir(dir: string): Promise<void>;
  refreshFilterScan(): Promise<void>;
  pushLog(line: string): void;
  /** Repaint the rail and status bar (badges change without a screen switch). */
  refreshChrome(): void;
}

export interface Screen {
  id: ScreenId;
  panes: string[];
  mount(host: BoxRenderable): void;
  destroy(): void;
  render(): void;
  onEnter(): void;
  commands(): Record<string, () => void>;
  /** True while the browser search input owns typing (workbench filter). */
  rawKeysActive?(): boolean;
  badge(): { text: string; tone: Tone } | null;
}

export interface TuiApp {
  /** Resolves when the UI is destroyed; value is the process exit code. */
  exited: Promise<number>;
  /** Resolves after the first paint pass. */
  ready: Promise<void>;
  destroy(): void;
  test: {
    rectOf(id: string): Rect | undefined;
    screen(): ScreenId;
    calls(): string[][];
    state(): Readonly<AppState>;
  };
}

function contextOf(screen: ScreenId): Context {
  return screen === "transcribe" || screen === "enhance" ? "workbench" : screen;
}

/**
 * Build the TUI on an existing renderer (createCliRenderer in production,
 * createTestRenderer in tests).
 */
export function createTuiApp(renderer: CliRenderer, startDir: string, deps: TuiDeps = {}): TuiApp {
  let loadCounter = 0;
  let destroyed = false;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let spinnerFrame = 0;
  let currentScreen: Screen | null = null;
  let currentRoot: BoxRenderable | null = null;
  let jobProcess: CliProcess | null = null;
  let doctorProcess: CliProcess | null = null;
  const calls: string[][] = [];
  const registrations = new Map<string, Renderable>();
  const initialSettings = deps.settings ?? DEFAULT_SETTINGS;

  const state: AppState = {
    screen: "transcribe",
    focus: "rail",
    themeName: resolveTheme(initialSettings.tui.theme, renderer.themeMode),
    settings: initialSettings,
    cwd: startDir,
    dirEntries: [],
    dirError: false,
    showAllFiles: false,
    filterMode: false,
    filter: "",
    filterScan: null,
    items: [],
    filesCursor: 0,
    queueCursor: 0,
    optionsCursor: 0,
    logOffset: 0,
    transcribe: transcribeFormFromSettings(initialSettings),
    enhance: enhanceFormFromSettings(initialSettings),
    job: null,
    doctor: { status: "idle", report: null, checkedAt: 0 },
    scan: { status: "idle", report: null, deep: false, verified: false, others: false },
    install: { target: "", plan: null, status: "idle", log: [] },
    update: { status: "idle", report: null },
    installLog: [],
    logs: ["Ready."],
    lastRunSummary: "",
    lastRunTone: "dim",
    run: { active: false, mode: "transcribe", total: 0, done: 0, startedAt: 0, fileFraction: 0, lastStep: "" },
    toast: null,
  };

  const ctx: UiCtx = {
    renderer,
    palette: () => PALETTES[state.themeName],
    register: (id, r) => registrations.set(id, r),
    unregister: (id) => registrations.delete(id),
  };

  const cli: CliStarter = deps.cli ?? ((args, onStderrLine) => startCli(args, onStderrLine));

  // --- Static skeleton -------------------------------------------------------
  renderer.root.flexDirection = "column";

  const titleBar = new BoxRenderable(renderer, { height: 1, flexDirection: "row" });
  const titleText = new TextRenderable(renderer, {
    content: " media-transcriber ",
    fg: toneColor(ctx.palette(), "accent"),
    attributes: 1,
  });
  const versionText = new TextRenderable(renderer, {
    content: ` ${packageVersion} `,
    fg: toneColor(ctx.palette(), "dim"),
  });
  const titleFiller = new TextRenderable(renderer, { content: "", flexGrow: 1 });
  const jobText = new TextRenderable(renderer, { content: "", fg: toneColor(ctx.palette(), "warn") });
  titleBar.add(titleText);
  titleBar.add(versionText);
  titleBar.add(titleFiller);
  titleBar.add(jobText);

  const contentRow = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const railColumn = new BoxRenderable(renderer, { flexDirection: "column", width: 16, height: 5 });
  const screenHostBox = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  contentRow.add(railColumn);
  contentRow.add(screenHostBox);

  const statusBar = new TextRenderable(renderer, { content: "", height: 1, overflow: "hidden" });

  renderer.root.add(titleBar);
  renderer.root.add(contentRow);
  renderer.root.add(statusBar);

  const overlayHost = new OverlayHost(renderer, () => PALETTES[state.themeName], ctx);
  overlayHost.wireActions(copyText, openPath);

  // --- Rail ------------------------------------------------------------------
  const railView = new ListView(ctx, {
    id: "nav",
    box: railColumn,
    visible: () => 5,
    onActivate: (index) => {
      const entry = NAV[index];
      if (entry) setScreen(entry.id);
    },
  });

  function railRows() {
    return NAV.map((entry) => {
      const active = state.screen === entry.id;
      const badge = active ? currentScreen?.badge() ?? null : null;
      return {
        marker: active ? SYM.navActive : undefined,
        cells: [
          { text: entry.icon, tone: (active ? "accent" : "dim") as Tone },
          { text: entry.label, tone: (active ? "fg" : "dim") as Tone, bold: active },
        ],
        right: badge ? { text: badge.text, tone: badge.tone } : undefined,
      };
    });
  }

  function renderRail(): void {
    railView.setRows(railRows());
    const activeIndex = NAV.findIndex(entry => entry.id === state.screen);
    if (activeIndex >= 0 && railView.cursor !== activeIndex) railView.setCursor(activeIndex);
  }

  // --- Toast, log, small helpers ----------------------------------------------
  function toast(text: string, tone: Tone = "fg"): void {
    state.toast = { text, tone };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      renderToast();
    }, 3500);
    renderToast();
  }

  function pushLog(line: string): void {
    state.logs.push(line.slice(0, 200));
    if (state.logs.length > 400) state.logs.splice(0, state.logs.length - 400);
    currentScreen?.render();
  }

  const sizeCache = new Map<string, number>();
  function fileSizeOf(path: string): number {
    let size = sizeCache.get(path);
    if (size === undefined) {
      try {
        size = statSync(path).size;
      } catch {
        size = 0;
      }
      if (sizeCache.size > 4000) sizeCache.clear();
      sizeCache.set(path, size);
    }
    return size;
  }

  function copyText(text: string, what: string): void {
    const copied = renderer.copyToClipboardOSC52(text);
    if (copied) {
      toast(`Copied ${what}`, "ok");
    } else {
      pushLog(text);
      toast(`Clipboard unavailable here; the ${what} is in the log`, "warn");
    }
  }

  function openPath(path: string): void {
    if (openInSystemApp(path)) {
      toast(`Opening ${basename(path)}`);
    } else {
      toast(`Not found: ${basename(path)}`, "err");
    }
  }

  function stagePaths(paths: string[]): number {
    const result = stageInto(state.items, paths, fileSizeOf);
    state.items = result.items;
    currentScreen?.render();
    return result.added.length;
  }

  async function stageFromClipboard(): Promise<void> {
    try {
      const clipboard = createClipboard({
        host: createHostClipboard(),
        terminal: createRendererClipboardAdapter(renderer),
      });
      const result = await clipboard.read({ preferredTypes: ["text/plain"] });
      await clipboard.dispose();
      if (result.status !== "read") {
        toast("Clipboard unavailable", "warn");
        return;
      }
      handlePastedText(new TextDecoder().decode(result.representation.bytes));
    } catch {
      toast("Clipboard unavailable on this system", "warn");
    }
  }

  function handlePastedText(text: string): void {
    const parsed = parsePastedPaths(text, {
      exists: (path) => existsSync(path),
      isFile: (path) => {
        try {
          return statSync(path).isFile();
        } catch {
          return false;
        }
      },
    });
    const staged = stagePaths(parsed.files);
    if (parsed.dirs.length > 0 && existsSync(parsed.dirs[0]!)) {
      void loadDir(parsed.dirs[0]!);
      toast(`Browsing ${parsed.dirs[0]!}${staged ? ` (+${staged} staged)` : ""}`);
      return;
    }
    const parts: string[] = [];
    if (staged > 0) parts.push(`+${staged} file${staged === 1 ? "" : "s"} staged`);
    if (parsed.rejected.length > 0) parts.push(`${parsed.rejected.length} rejected`);
    if (parts.length === 0) parts.push("no paths found in paste");
    toast(parts.join(" · "));
  }

  renderer.keyInput.on("paste", (event: PasteEvent) => {
    handlePastedText(new TextDecoder().decode(event.bytes));
  });

  async function loadDir(dir: string): Promise<void> {
    const seq = ++loadCounter;
    state.cwd = resolve(dir);
    const entries = await listDirectory(state.cwd, state.showAllFiles);
    if (destroyed) return;
    if (seq !== loadCounter) return; // superseded by newer navigation
    if (entries === null) {
      state.dirError = true;
      state.dirEntries = [];
      toast(`Can't read ${state.cwd} — going to parent`, "warn");
      const parent = dirname(state.cwd);
      if (parent !== state.cwd) void loadDir(parent);
      else currentScreen?.render();
      return;
    }
    state.dirError = false;
    state.dirEntries = entries;
    state.filterScan = null;
    state.filter = "";
    state.filterMode = false;
    state.filesCursor = 0;
    if (entries.length > MAX_STATED_ENTRIES) {
      toast(`large folder (${entries.length}) — sizes hidden`, "warn");
    }
    currentScreen?.render();
  }

  // One in-flight scan per directory: rapid keystrokes reuse it.
  let filterScanInFlight: { cwd: string; promise: Promise<string[]> } | null = null;
  async function refreshFilterScan(): Promise<void> {
    if (state.filterScan === null) {
      if (filterScanInFlight?.cwd !== state.cwd) {
        filterScanInFlight = { cwd: state.cwd, promise: scanMediaFiles(state.cwd) };
      }
      const { cwd, promise } = filterScanInFlight;
      try {
        const files = await promise;
        if (state.cwd === cwd && state.filterScan === null) state.filterScan = files;
      } finally {
        if (filterScanInFlight?.promise === promise) filterScanInFlight = null;
      }
    }
    currentScreen?.render();
  }

  // --- Screen host (screens are created against it) -----------------------------
  const host: ScreenHost = {
    state,
    ctx,
    setScreen,
    focus,
    toast,
    startJob,
    cancelJob,
    refreshDoctor,
    updateSettings,
    syncForms,
    openOverlay: (o) => overlayHost.open(o),
    closeOverlay: () => overlayHost.close(),
    copyText,
    openPath,
    stagePaths,
    stageFromClipboard,
    loadDir,
    refreshFilterScan,
    pushLog,
    refreshChrome: () => {
      renderRail();
      renderStatusBar();
    },
  };

  const screens = new Map<ScreenId, Screen>();
  for (const screen of createWorkbench(host)) screens.set(screen.id, screen);
  screens.set("models", createModelsScreen(host));
  screens.set("setup", createSetupScreen(host));
  screens.set("settings", createSettingsScreen(host));

  // --- Screen management ---------------------------------------------------------
  function setScreen(id: ScreenId): void {
    if (currentScreen?.id === id) return;
    const next = screens.get(id);
    if (!next) return;
    if (currentRoot && currentScreen) {
      screenHostBox.remove(currentRoot);
      currentScreen.destroy();
    }
    currentScreen = next;
    currentRoot = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
    screenHostBox.add(currentRoot);
    next.mount(currentRoot);
    state.screen = id;
    state.focus = next.panes[0] ?? "rail";
    applyFocus();
    next.onEnter();
    next.render();
    renderRail();
    renderer.requestRender();
  }

  function applyFocus(): void {
    for (const pane of currentScreen?.panes ?? []) {
      const box = registrations.get(pane);
      if (box instanceof BoxRenderable) setPaneFocus(box, pane === state.focus, ctx.palette());
    }
    renderStatusBar();
  }

  function focus(pane: string): void {
    if (state.focus === pane) return;
    state.focus = pane;
    applyFocus();
    renderer.requestRender();
  }

  // --- Status bar / title bar ------------------------------------------------------
  function renderStatusBar(): void {
    const p = ctx.palette();
    const context = contextOf(state.screen);
    const pane = state.focus === "rail" ? undefined : state.focus;
    const hints = hintsFor(context, pane);
    const right = ` ${NAV.find(entry => entry.id === state.screen)?.label ?? ""}`;
    const width = Math.max(20, renderer.width - right.length - 1);
    const chunks: TextChunk[] = [];
    let used = 0;
    for (const hint of hints) {
      const piece = `${hint.key} ${hint.title}${SYM.separator}`;
      if (used + piece.length > width) break;
      chunks.push({ __isChunk: true, text: hint.key, fg: toneColor(p, "accent"), attributes: 1 });
      chunks.push({ __isChunk: true, text: ` ${hint.title}${SYM.separator}`, fg: toneColor(p, "dim") });
      used += piece.length;
    }
    chunks.push({ __isChunk: true, text: right.padStart(Math.max(1, renderer.width - used)), fg: toneColor(p, "dim") });
    statusBar.content = new StyledText(chunks);
  }

  function renderToast(): void {
    titleFiller.content = state.toast ? ` ${state.toast.text}` : "";
    titleFiller.fg = toneColor(ctx.palette(), state.toast?.tone ?? "fg");
    renderer.requestRender();
  }

  function renderJob(): void {
    jobText.content = state.job ? `${SPINNER_FRAMES[spinnerFrame]!} ${state.job.label} ` : "";
    jobText.fg = toneColor(ctx.palette(), "warn");
  }

  // --- Jobs -------------------------------------------------------------------------
  function startJob(
    kind: "run" | "scan" | "models" | "install" | "update",
    label: string,
    args: string[],
    onStderrLine?: (line: string) => void,
  ): CliProcess | null {
    if (state.job) {
      toast(`Wait for ${state.job.label} to finish, or stop it with c`, "warn");
      return null;
    }
    calls.push(args);
    const proc = cli(args, onStderrLine);
    jobProcess = proc;
    state.job = { kind, label, cancel: () => proc.cancel() };
    renderJob();
    currentScreen?.render();
    renderer.requestRender();
    void proc.result.then(() => {
      if (jobProcess === proc) jobProcess = null;
      state.job = null;
      renderJob();
      renderRail();
      currentScreen?.render();
    });
    return proc;
  }

  function cancelJob(): void {
    if (!state.job) return;
    state.job.cancel();
    toast("Stopping…", "dim");
  }

  function refreshDoctor(): void {
    state.doctor = { ...state.doctor, status: "running" };
    const args = buildDoctorArgs();
    const proc = cli(args);
    calls.push(args);
    doctorProcess = proc;
    void proc.result.then((result) => {
      if (doctorProcess !== proc) return;
      doctorProcess = null;
      const report = parseDoctorReport(result.stdout);
      state.doctor = {
        status: report ? "done" : "error",
        report,
        checkedAt: Date.now(),
        ...(report ? {} : { error: "Readiness check failed: unreadable doctor output" }),
      };
      renderRail();
      currentScreen?.render();
    });
    renderer.requestRender();
  }

  // --- Settings -----------------------------------------------------------------------
  function updateSettings(mutate: (draft: Settings) => void): void {
    const draft = structuredClone(state.settings);
    mutate(draft);
    const themeChanged = draft.tui.theme !== state.settings.tui.theme;
    state.settings = draft;
    if (themeChanged) applyTheme();
    syncForms();
    currentScreen?.render();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveSettings(state.settings, deps.settingsFile).catch((err: unknown) => {
        toast(`Could not save settings: ${err instanceof Error ? err.message : String(err)}`, "err");
      });
    }, 300);
  }

  function syncForms(): void {
    const allowTranscribe = state.transcribe.allowUpload;
    const allowEnhance = state.enhance.allowUpload;
    state.transcribe = transcribeFormFromSettings(state.settings);
    state.transcribe.allowUpload = allowTranscribe;
    state.enhance = enhanceFormFromSettings(state.settings);
    state.enhance.allowUpload = allowEnhance;
  }

  function applyTheme(): void {
    state.themeName = resolveTheme(state.settings.tui.theme, renderer.themeMode);
    titleText.fg = toneColor(ctx.palette(), "accent");
    versionText.fg = toneColor(ctx.palette(), "dim");
    jobText.fg = toneColor(ctx.palette(), "warn");
    railView.refreshAll();
    applyFocus();
    currentScreen?.render();
    renderer.requestRender();
  }

  renderer.on(CliRenderEvents.THEME_MODE, () => {
    applyTheme();
  });

  renderer.on(CliRenderEvents.RESIZE, () => {
    const tooSmall = renderer.width < 80 || renderer.height < 20;
    if (tooSmall) {
      if (overlayHost.current?.kind !== "toosmall") {
        overlayHost.open({ kind: "toosmall", width: renderer.width, height: renderer.height });
      }
    } else if (overlayHost.current?.kind === "toosmall") {
      overlayHost.close();
      currentScreen?.render();
    }
  });

  // --- Key dispatch ---------------------------------------------------------------------
  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    if (destroyed) return;
    if (overlayHost.current) {
      overlayHost.handleKey(key);
      return;
    }
    const screen = currentScreen;
    if (!screen) return;
    const name = normalizeKey(key);
    if (screen.rawKeysActive?.() === true) {
      // The search input owns typing; only these keys reach the dispatcher.
      if (name === "tab" || name === "shift+tab" || name === "escape" || name === "return") {
        dispatch(name, screen);
      }
      return;
    }
    dispatch(name, screen);
  });

  const appCommandHandlers: Record<string, () => void> = {
    "app.help": () => {
      overlayHost.open({ kind: "help" });
    },
    "app.palette": () => {
      const context = contextOf(state.screen);
      const seen = new Set<string>();
      const candidates: Array<{ id: string; title: string; keys: string; run(): void }> = [];
      for (const binding of BINDINGS) {
        if (binding.context !== "global" && binding.context !== context) continue;
        const command = COMMANDS.find(candidate => candidate.id === binding.command);
        if (!command || seen.has(command.id)) continue;
        if (command.available && !command.available({ job: state.job, items: state.items, doctor: state.doctor.report })) continue;
        seen.add(command.id);
        const keys = BINDINGS.filter(candidate => candidate.command === command.id).slice(0, 2).map(candidate => candidate.key).join(", ");
        candidates.push({
          id: command.id,
          title: command.title,
          keys,
          run: () => {
            const handler = currentScreen?.commands()[command.id] ?? appCommandHandlers[command.id];
            handler?.();
          },
        });
      }
      overlayHost.open({ kind: "palette", candidates });
    },
    "app.quit": () => {
      if (state.job) {
        overlayHost.open({
          kind: "confirm",
          title: "Stop and quit?",
          body: "A run is still active. Stopping it cancels the work in progress.",
          yes: "Stop and quit",
          no: "Keep running",
          onYes: () => void shutdown(),
        });
      } else {
        void shutdown();
      }
    },
    "app.nextPane": () => cycleFocus(1),
    "app.prevPane": () => cycleFocus(-1),
    "screen.transcribe": () => setScreen("transcribe"),
    "screen.enhance": () => setScreen("enhance"),
    "screen.models": () => setScreen("models"),
    "screen.setup": () => setScreen("setup"),
    "screen.settings": () => setScreen("settings"),
    "job.cancel": () => cancelJob(),
    "run.cancel": () => cancelJob(),
  };

  function dispatch(name: string, screen: Screen): void {
    const context = contextOf(state.screen);
    const pane = state.focus === "rail" ? undefined : state.focus;
    const command = lookup(context, pane, name);
    if (!command) return;
    const handler = screen.commands()[command.id] ?? appCommandHandlers[command.id];
    handler?.();
  }

  function cycleFocus(direction: 1 | -1): void {
    const order = ["rail", ...(currentScreen?.panes ?? [])];
    const index = order.indexOf(state.focus);
    const next = (index + direction + order.length) % order.length;
    focus(order[next]!);
  }

  // --- Spinner / lifecycle -----------------------------------------------------------------
  const spinnerTimer = setInterval(() => {
    if (destroyed || !state.job) return;
    spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
    renderJob();
    renderer.requestRender();
  }, 120);

  async function shutdown(): Promise<void> {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(toastTimer);
    clearTimeout(saveTimer);
    clearInterval(spinnerTimer);
    state.settings = { ...state.settings, tui: { ...state.settings.tui, lastFolder: state.cwd } };
    try {
      await saveSettings(state.settings, deps.settingsFile);
    } catch {
      // The renderer is going away; a failed final save is not fatal.
    }
    jobProcess?.cancel();
    doctorProcess?.cancel();
    renderer.destroy();
  }

  renderer.on("destroy", () => {
    destroyed = true;
    jobProcess?.cancel();
    doctorProcess?.cancel();
  });

  const { promise: exited, resolve: resolveExited } = Promise.withResolvers<number>();
  const exitCheck = setInterval(() => {
    if (destroyed) {
      clearInterval(exitCheck);
      resolveExited(0);
    }
  }, 100);

  setScreen("transcribe");
  void loadDir(startDir);
  refreshDoctor();

  return {
    exited,
    ready: Promise.resolve().then(() => {
      renderRail();
      renderStatusBar();
      renderJob();
      renderer.requestRender();
    }),
    destroy: () => void shutdown(),
    test: {
      rectOf: (id: string): Rect | undefined => {
        const r = registrations.get(id);
        if (!r) return undefined;
        return { x: r.screenX, y: r.screenY, width: r.width, height: r.height };
      },
      screen: () => state.screen,
      calls: () => calls.map(entry => [...entry]),
      state: () => state,
    },
  };
}

export async function runTuiApp(startDir?: string): Promise<number> {
  let settings: Settings;
  try {
    settings = await loadSettings();
  } catch (err) {
    if (err instanceof SettingsError) {
      console.error(pc.red(explainSettingsError(err)));
      return ExitCode.CONFIG_ERROR;
    }
    throw err;
  }

  let start = startDir;
  if (!start && settings.tui.lastFolder && existsSync(settings.tui.lastFolder)) {
    try {
      if (statSync(settings.tui.lastFolder).isDirectory()) start = settings.tui.lastFolder;
    } catch {
      // fall through to cwd
    }
  }

  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    targetFps: 30,
    enableMouseMovement: true,
  });
  renderer.setTerminalTitle("media-transcriber");
  const app = createTuiApp(renderer, start ?? process.cwd(), { settings });
  return app.exited;
}
