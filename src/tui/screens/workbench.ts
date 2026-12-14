import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  TextRenderable,
  StyledText,
  type MouseEvent,
  type TextChunk,
} from "@opentui/core";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { cacheDirPath } from "../../deps/cache.js";
import { getBackend, listBackends, registerBuiltinBackends } from "../../backends/registry.js";
import { describeModelResolution } from "../../cli/model-status.js";
import { TRANSCRIBE_ENHANCERS } from "../../config/settings.js";
import { catalogModel } from "../../models/catalog.js";
import {
  buildEnhanceArgs,
  buildTranscribeArgs,
  describeProgressEvent,
  formatElapsed,
  meter,
  parseProgressLine,
  parseRunOutcome,
  progressFraction,
  settingsFromForms,
  stepLine,
  truncateEnd,
  type DfnAtten,
} from "../pure/args.js";
import { fuzzyFilter } from "../pure/fuzzy.js";
import { expandHome } from "../pure/paste-paths.js";
import {
  compactPath,
  displayName,
  formatBytes,
  isSupportedMediaPath,
  pendingTargets,
  resetForRerun,
  scanMediaFiles,
  unstagePath,
  type QueueItem,
} from "../pure/queue.js";
import type { BackendReadiness, EnhancerReadiness } from "../pure/reports.js";
import type { PickerOption, ViewerTab } from "../overlays.js";
import { SYM, glyphFor, toneColor, type Tone } from "../theme.js";
import { fitBorderTitle, ListView, makeButton, makePane, navCommands, type Cell, type RowSpec } from "../widgets.js";
import type { Screen, ScreenHost } from "../app.js";

const BACKEND_PREFERENCE = [
  "transcribe-cpp",
  "whisper-cpp",
  "faster-whisper",
  "whisper-local",
  "parakeet",
  "granite",
  "voxtral",
  "whisper-api",
] as const;

const ENHANCER_PREFERENCE = ["basic", "deepfilternet", "unise"] as const;
const DFN_ATTEN_VALUES = ["off", "6", "12", "20"] as const;
const OPTIONS_WIDTH_PRESETS = [34, 42, 48, 56, 64, 72] as const;
const FILES_SHARE_PRESETS = [0.4, 0.5, 0.6, 0.7] as const;

/**
 * The work screens: a file browser + staged queue on the left, the run
 * options and progress on the right. One module, two option sets
 * (Transcribe and Enhance share everything else).
 */

interface OptionRow {
  label: string;
  kind: "cycle" | "toggle" | "text";
  /** cycle values, read fresh (the engine list and model list change) */
  values?: () => readonly string[];
  placeholder?: string;
  visible(): boolean;
  /** Current display value (placeholder text when unset). */
  display(): string;
  /** Current raw value handed to the picker/input. */
  raw(): string;
  apply(value: string): void;
  cycle(direction: 1 | -1): void;
}

interface FileRow {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  stagedItem?: QueueItem;
}

interface CachedFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
}

function firstMeaningfulStderrLine(stderr?: string): string | undefined {
  if (!stderr) return undefined;
  for (const raw of stderr.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (parseProgressLine(trimmed) !== null) continue;
    return trimmed;
  }
  return undefined;
}

export function createWorkbench(host: ScreenHost): Screen[] {
  registerBuiltinBackends();
  return [makeWorkbenchScreen(host, "transcribe"), makeWorkbenchScreen(host, "enhance")];
}

function makeWorkbenchScreen(host: ScreenHost, mode: "transcribe" | "enhance"): Screen {
  const { state, ctx } = host;
  const renderer = ctx.renderer;
  const isTranscribe = mode === "transcribe";
  const p = () => ctx.palette();

  // --- Pane width estimates (before Yoga first layout) -------------------------
  function estimatedPaneWidths(measuredLeftW?: number): { filesW: number; queueW: number; optionsW: number } {
    const railW = renderer.width < 96 ? 14 : 16;
    // Saved width wins; otherwise the width follows the terminal size. The
    // clamp keeps room for the 22/24-column minimums of Files and Queue.
    const autoOptionsW = renderer.width >= 130 ? 48 : renderer.width < 96 ? 34 : 42;
    const maxOptionsW = Math.max(34, renderer.width - railW - 46);
    const optionsW = Math.min(Math.max(30, state.settings.tui.optionsWidth ?? autoOptionsW), maxOptionsW);
    const leftW = measuredLeftW ?? Math.max(22, renderer.width - railW - optionsW);
    if (renderer.width >= 150) {
      const share = Math.min(0.75, Math.max(0.35, state.settings.tui.filesShare ?? 0.6));
      const usable = Math.max(46, leftW);
      const filesW = Math.min(Math.max(22, Math.floor(usable * share)), usable - 24);
      return { filesW, queueW: usable - filesW, optionsW };
    }
    return { filesW: leftW, queueW: leftW, optionsW };
  }

  function filesPaneWidth(): number {
    const measured = Math.floor(filesPane.width);
    return measured >= 10 ? measured : estimatedPaneWidths().filesW;
  }

  function queuePaneWidth(): number {
    const measured = Math.floor(queuePane.width);
    return measured >= 10 ? measured : estimatedPaneWidths().queueW;
  }

  function optionsPaneWidth(): number {
    const measured = Math.floor(optionsPane.width);
    return measured >= 10 ? measured : estimatedPaneWidths().optionsW;
  }

  function optionsPaneInnerWidth(): number {
    return Math.max(28, optionsPaneWidth() - 2);
  }

  function optionsVisibleCount(): number {
    return Math.min(14, Math.max(4, renderer.height - logStripHeight() - 12 - (isSelectedUnavailable() ? 1 : 0)));
  }

  // --- Log strip fold and pane sizing ------------------------------------------------
  /** null = follow the terminal height (expanded when it can spare the rows). */
  let logExpanded: boolean | null = null;

  function logExpandedEffective(): boolean {
    return logExpanded ?? renderer.height >= 28;
  }

  function logStripHeight(): number {
    return logExpandedEffective() ? 1 + logExpandedInnerHeight() : 1;
  }

  function logExpandedInnerHeight(): number {
    return Math.min(12, Math.max(3, Math.floor((renderer.height - 6) / 3)));
  }

  /** Files pane height when Files/Queue stack: 60% of the rows left by the log. */
  function filesStackHeight(): number {
    return Math.max(4, Math.floor((renderer.height - 2 - logStripHeight()) * 0.6));
  }

  function toggleLog(): void {
    logExpanded = !logExpandedEffective();
    relayout();
    renderLog();
    renderer.requestRender();
  }

  function cycleOptionsWidth(direction: 1 | -1): void {
    const current = state.settings.tui.optionsWidth ?? estimatedPaneWidths().optionsW;
    host.updateSettings(draft => {
      draft.tui.optionsWidth = nextPreset(current, direction, OPTIONS_WIDTH_PRESETS);
    });
  }

  function cycleFilesWidth(direction: 1 | -1): void {
    const current = state.settings.tui.filesShare ?? 0.6;
    host.updateSettings(draft => {
      draft.tui.filesShare = nextPreset(current, direction, FILES_SHARE_PRESETS);
    });
  }

  /** Widening the queue is narrowing Files; both share the same preset ladder. */
  function nextPreset(current: number, direction: 1 | -1, presets: readonly number[]): number {
    if (direction === 1) return presets.find(width => width > current) ?? presets[presets.length - 1]!;
    const below = presets.filter(width => width < current);
    return below.length > 0 ? below[below.length - 1]! : presets[0]!;
  }

  // --- Structure ---------------------------------------------------------------
  const initialWidths = estimatedPaneWidths();
  const root = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  const contentRow = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const filesColumn = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 3, minWidth: 22 });
  const filesPane = makePane(ctx, {
    id: "files",
    title: () => fitBorderTitle("Files", initialWidths.filesW),
    onMouseDown: () => host.focus("files"),
    flexDirection: "column",
    flexGrow: 3,
    flexShrink: 1,
    minWidth: 22,
  });
  const queuePane = makePane(ctx, {
    id: "queue",
    title: () => fitBorderTitle("Queue", initialWidths.queueW),
    onMouseDown: () => host.focus("queue"),
    flexDirection: "column",
    flexGrow: 2,
    flexShrink: 1,
    minWidth: 20,
  });
  const optionsPane = makePane(ctx, {
    id: "options",
    title: () => fitBorderTitle(isTranscribe ? "Transcribe options" : "Enhance options", initialWidths.optionsW),
    onMouseDown: () => host.focus("options"),
    flexDirection: "column",
    width: initialWidths.optionsW,
    flexShrink: 0,
  });

  const filesInputHost = new BoxRenderable(renderer, { flexDirection: "row", height: 1 });
  const filesInput = new InputRenderable(renderer, {
    placeholder: "Search this folder and its subfolders",
    textColor: toneColor(p(), "fg"),
    width: "100%",
    overflow: "hidden",
  });
  filesInput.onMouseDown = () => {
    host.focus("files");
    state.filterMode = true;
    filesInput.focus();
    void host.refreshFilterScan();
  };
  filesInputHost.add(filesInput);
  const filesListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  const queueListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });

  filesPane.add(filesInputHost);
  filesPane.add(filesListHost);
  queuePane.add(queueListHost);

  const optionsListHost = new BoxRenderable(renderer, { flexDirection: "column" });
  const readinessLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  readinessLine.onMouseDown = () => {
    if (isSelectedUnavailable()) {
      host.openSetupFor(unavailableSetupTarget());
    }
  };
  readinessLine.onMouseOver = () => {
    if (isSelectedUnavailable()) renderer.setMousePointer("pointer");
  };
  readinessLine.onMouseOut = () => {
    renderer.setMousePointer("default");
  };

  let actionSwitchEndX = 0;
  const readinessActionLine = new TextRenderable(renderer, {
    content: "",
    overflow: "hidden",
    wrapMode: "none",
    visible: false,
  });
  readinessActionLine.onMouseDown = (event: MouseEvent) => {
    if (!isSelectedUnavailable()) return;
    const localX = event.x - readinessActionLine.screenX;
    if (actionSwitchEndX > 0 && localX < actionSwitchEndX) {
      switchToReadyEngine();
    } else {
      host.openSetupFor(unavailableSetupTarget());
    }
  };
  readinessActionLine.onMouseOver = () => {
    if (isSelectedUnavailable()) renderer.setMousePointer("pointer");
  };
  readinessActionLine.onMouseOut = () => {
    renderer.setMousePointer("default");
  };

  const modelLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const startButton = makeButton(ctx, {
    id: "button:start",
    label: () => {
      if (state.job !== null) {
        return `${SYM.stop}  Stop${state.run.active && state.run.mode !== mode ? ` (${state.run.mode})` : ""}`;
      }
      return isTranscribe ? `${SYM.running}  Start transcription` : `${SYM.running}  Start enhancement`;
    },
    look: () => {
      if (state.job !== null) return "danger";
      return canStart() ? "primary" : "plain";
    },
    onPress: () => {
      if (state.job !== null) {
        if (state.run.active && state.run.mode === mode) stopRun();
        else host.cancelJob();
      } else {
        void startRun(false);
      }
    },
  });
  const infoLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const meterLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const stepLineText = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const logHeader = new TextRenderable(renderer, {
    content: "─ Log ──────────────────────────",
    fg: toneColor(p(), "dim"),
    height: 1,
    overflow: "hidden",
    wrapMode: "none",
  });
  logHeader.onMouseDown = () => toggleLog();
  logHeader.onMouseOver = () => renderer.setMousePointer("pointer");
  logHeader.onMouseOut = () => renderer.setMousePointer("default");
  const logHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  const logLines: TextRenderable[] = [];
  // Full-width strip under Files/Queue and Options; the header row doubles as
  // the fold toggle and shows the latest entry while collapsed.
  const logStrip = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", height: 1 });
  logStrip.add(logHeader);
  logStrip.add(logHost);
  logStrip.onMouseScroll = (event) => {
    const scroll = event.scroll;
    if (!scroll) return;
    const step = Math.max(1, scroll.delta);
    scrollLog(scroll.direction === "up" ? step : -step);
  };

  optionsPane.add(optionsListHost);
  optionsPane.add(readinessLine);
  optionsPane.add(readinessActionLine);
  optionsPane.add(modelLine);
  optionsPane.add(startButton);
  optionsPane.add(infoLine);
  optionsPane.add(meterLine);
  optionsPane.add(stepLineText);

  let layoutMode: "row" | "column" | null = null;
  function relayout(): void {
    // Row text keeps its full padded length and OpenTUI derives flex basis
    // from content, so leaving the panes to flex lets the files pane eat the
    // whole row and drop the queue pane onto the options pane. Pin the split
    // from settings (measured column width once laid out, estimate before).
    const columnW = Math.floor(filesColumn.width);
    const widths = estimatedPaneWidths(columnW >= 30 ? columnW : undefined);
    optionsPane.width = widths.optionsW;
    logStrip.height = logStripHeight();
    const wide = renderer.width >= 150;
    const wanted: "row" | "column" = wide ? "row" : "column";
    if (wanted === "row") {
      filesPane.width = widths.filesW;
      queuePane.width = widths.queueW;
    } else {
      // Stack mode stretches the panes; explicit widths would fight it.
      filesPane.width = "auto";
      queuePane.width = "auto";
    }
    if (layoutMode === wanted) {
      if (wanted === "column") {
        filesPane.height = filesStackHeight();
      }
      return;
    }
    layoutMode = wanted;
    if (filesPane.parent === filesColumn) filesColumn.remove(filesPane);
    if (queuePane.parent === filesColumn) filesColumn.remove(queuePane);
    if (wide) {
      filesColumn.flexDirection = "row";
      filesPane.height = "100%";
      queuePane.height = "100%";
      queuePane.minWidth = 24;
    } else {
      filesColumn.flexDirection = "column";
      filesPane.height = filesStackHeight();
      queuePane.height = "auto";
      queuePane.minWidth = undefined;
    }
    filesColumn.add(filesPane);
    filesColumn.add(queuePane);
  }

  // --- Lists ----------------------------------------------------------------------
  const filesView = new ListView(ctx, {
    id: "files",
    box: filesListHost,
    visible: () => Math.max(3, Math.floor(filesListHost.height)),
    onActivate: (index, button) => activateFileRow(fileRows()[index], button),
    onFocusRequest: () => host.focus("files"),
    onCursorChange: (index) => {
      state.filesCursor = index;
      renderScreen();
    },
    empty: () =>
      state.filter.length > 0
        ? { text: "No matching files", hint: "Press esc to clear search" }
        : { text: "No media files here", hint: "Press t for all files or d to jump" },
  });
  const queueView = new ListView(ctx, {
    id: "queue",
    box: queueListHost,
    visible: () => Math.max(1, Math.floor(queueListHost.height)),
    onActivate: (index, button) => activateQueueRow(state.items[index], button),
    onFocusRequest: () => host.focus("queue"),
    onCursorChange: (index) => {
      state.queueCursor = index;
      renderScreen();
    },
    empty: () => ({ text: "Queue is empty", hint: "Press space on a file to add it" }),
  });
  const optionsView = new ListView(ctx, {
    id: "options",
    box: optionsListHost,
    visible: () => optionsVisibleCount(),
    onActivate: (index, button) => activateOptionRow(index, button),
    onFocusRequest: () => host.focus("options"),
    onCursorChange: (index) => {
      state.optionsCursor = index;
      renderScreen();
    },
  });

  function folderTail(): string {
    const maxTail = Math.max(6, filesPaneWidth() - 11);
    return compactPath(state.cwd, maxTail);
  }

  function filesBottomTitle(): string {
    const total = fileRows().length;
    const current = total === 0 ? 0 : Math.min(state.filesCursor, total - 1) + 1;
    return fitBorderTitle(`${current}/${total} · ${state.items.length} added`, filesPaneWidth());
  }

  function queueBottomTitle(): string {
    const item = state.items[Math.min(state.queueCursor, Math.max(0, state.items.length - 1))];
    if (item?.status === "failed" && item.error) {
      return fitBorderTitle(`${SYM.failed} ${item.error}`, queuePaneWidth());
    }
    const total = state.items.reduce((sum, candidate) => sum + candidate.sizeBytes, 0);
    return fitBorderTitle(`${state.items.length} files · ${total > 0 ? formatBytes(total) : "0 B"}`, queuePaneWidth());
  }

  let filterCacheKey: { cwd: string; filter: string; scan: string[] | null } | null = null;
  let filterCacheEntries: CachedFileEntry[] = [];

  function filteredEntries(): CachedFileEntry[] {
    if (
      filterCacheKey
      && filterCacheKey.cwd === state.cwd
      && filterCacheKey.filter === state.filter
      && filterCacheKey.scan === state.filterScan
    ) {
      return filterCacheEntries;
    }
    const scanned = state.filterScan ?? [];
    filterCacheKey = { cwd: state.cwd, filter: state.filter, scan: state.filterScan };
    filterCacheEntries = fuzzyFilter(state.filter, scanned, candidate => candidate)
      .slice(0, 200)
      .map(match => {
        try {
          const st = statSync(match.item);
          return {
            name: match.item,
            path: match.item,
            isDir: st.isDirectory(),
            sizeBytes: st.size,
          };
        } catch {
          return { name: match.item, path: match.item, isDir: false, sizeBytes: 0 };
        }
      });
    return filterCacheEntries;
  }

  function fileRows(): FileRow[] {
    const stagedByPath = new Map(state.items.map(item => [item.path, item]));
    if (state.filter.length > 0) {
      return filteredEntries().map(entry => ({
        ...entry,
        stagedItem: stagedByPath.get(entry.path),
      }));
    }
    return state.dirEntries.map(entry => ({
      name: entry.name,
      path: entry.path,
      isDir: entry.isDir,
      sizeBytes: entry.sizeBytes,
      stagedItem: stagedByPath.get(entry.path),
    }));
  }

  function fileMarker(row: FileRow): Cell {
    if (row.isDir) return { text: SYM.folder, tone: "accent" };
    const staged = row.stagedItem;
    if (staged) {
      const glyph = glyphFor(staged.status);
      if (staged.status === "pending") return { text: SYM.pending, tone: "accent" };
      return { text: glyph.glyph, tone: glyph.tone };
    }
    if (!isSupportedMediaPath(row.path)) return { text: SYM.unsupported, tone: "dim" };
    return { text: SYM.addable, tone: "dim" };
  }

  function fileRowSpecs(): RowSpec[] {
    const inner = Math.max(10, filesPaneWidth() - 2);
    const nameWidth = Math.max(6, inner - 14);
    const filtering = state.filter.length > 0;
    return fileRows().map(row => {
      const name = filtering ? compactPath(row.name, nameWidth) : displayName(row.name, nameWidth);
      return {
        cells: [
          fileMarker(row),
          {
            text: row.isDir ? `${name}/` : name,
            tone: row.isDir ? "accent" : row.stagedItem ? "fg" : isSupportedMediaPath(row.path) ? "fg" : "dim",
          },
        ],
        right: row.isDir ? undefined : { text: formatBytes(row.sizeBytes).padStart(9) },
        activate: (button: 0 | 2) => activateFileRow(row, button),
      };
    });
  }

  function queueRowSpecs(): RowSpec[] {
    const inner = Math.max(10, queuePaneWidth() - 2);
    const basenameCounts = new Map<string, number>();
    for (const item of state.items) {
      const base = basename(item.path);
      basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
    }
    return state.items.map(item => {
      const glyph = glyphFor(item.status);
      const base = basename(item.path);
      const duplicate = (basenameCounts.get(base) ?? 0) > 1;
      const rawLabel = duplicate ? `${basename(dirname(item.path))}/${base}` : base;
      const rightText = [outputsLabel(item), formatBytes(item.sizeBytes)].filter(Boolean).join(" ");
      const rightReserve = rightText.length > 0 ? rightText.length + 1 : 0;
      const nameWidth = Math.max(8, inner - 4 - rightReserve);
      const label = duplicate ? compactPath(rawLabel, nameWidth) : truncateEnd(rawLabel, nameWidth);
      return {
        cells: [
          { text: glyph.glyph, tone: glyph.tone },
          { text: label, tone: "fg" },
        ],
        ...(rightText ? { right: { text: rightText, tone: "dim" as const } } : {}),
        activate: (button: 0 | 2) => activateQueueRow(item, button),
      };
    });
  }

  function outputsLabel(item: QueueItem): string {
    const outputs = item.outputs ?? (item.output ? [item.output] : []);
    return (["txt", "srt", "wav"] as const)
      .filter(ext => outputs.some(path => path.toLowerCase().endsWith(`.${ext}`)))
      .join(" ");
  }

  // --- Option rows -----------------------------------------------------------------
  function warnIfRemoteWithoutConsent(isRemote: boolean, consented: boolean): void {
    if (isRemote && !consented) {
      host.toast("unise uploads audio to a remote service — turn on 'Allow upload' to consent", "warn");
    }
  }

  function writeForms(): void {
    host.updateSettings(draft => {
      const next = settingsFromForms(draft, state.transcribe, state.enhance, mode);
      draft.transcribe = next.transcribe;
      draft.enhance = next.enhance;
      draft.enhanceOptions = next.enhanceOptions;
    });
  }

  function cycleOf(values: readonly string[], current: string): string {
    const index = values.indexOf(current);
    return values[(index + 1) % values.length] ?? values[0]!;
  }

  function cycleReverse(values: readonly string[], current: string): string {
    const index = values.indexOf(current);
    return values[(index - 1 + values.length) % values.length] ?? values[0]!;
  }

  function cycleRow(opts: {
    label: string;
    values: () => readonly string[];
    visible?: () => boolean;
    display?: () => string;
    raw: () => string;
    apply: (value: string) => void;
  }): OptionRow {
    return {
      label: opts.label,
      kind: "cycle",
      values: opts.values,
      visible: opts.visible ?? (() => true),
      display: opts.display ?? opts.raw,
      raw: opts.raw,
      apply: opts.apply,
      cycle: (direction) => {
        const vals = opts.values();
        const next = direction === 1 ? cycleOf(vals, opts.raw()) : cycleReverse(vals, opts.raw());
        opts.apply(next);
      },
    };
  }

  function textRow(opts: {
    label: string;
    placeholder: string;
    visible?: () => boolean;
    raw: () => string;
    apply: (value: string) => void;
  }): OptionRow {
    return {
      label: opts.label,
      kind: "text",
      placeholder: opts.placeholder,
      visible: opts.visible ?? (() => true),
      display: () => (opts.raw() === "" ? opts.placeholder : opts.raw()),
      raw: opts.raw,
      apply: opts.apply,
      cycle: () => undefined,
    };
  }

  function toggleRow(label: string, visible: () => boolean, get: () => boolean, set: (value: boolean) => void): OptionRow {
    return {
      label,
      kind: "toggle",
      visible,
      display: () => (get() ? `${SYM.on} on` : `${SYM.off} off`),
      raw: () => (get() ? "on" : "off"),
      apply: (value) => set(value === "on" || value === "true"),
      cycle: () => set(!get()),
    };
  }

  const transcribeRows: OptionRow[] = [
    cycleRow({
      label: "Engine",
      values: () => listBackends(),
      raw: () => state.transcribe.backend,
      apply: (value) => {
        state.transcribe.backend = value;
        const supported = getBackend(value)?.supportedModels() ?? [];
        if (!supported.includes(state.transcribe.model)) state.transcribe.model = "";
        writeForms();
        host.refreshChrome();
      },
    }),
    cycleRow({
      label: "Model",
      values: () => ["", ...(getBackend(state.transcribe.backend)?.supportedModels() ?? [])],
      display: () => (state.transcribe.model === "" ? "(engine default)" : state.transcribe.model),
      raw: () => state.transcribe.model,
      apply: (value) => {
        state.transcribe.model = value;
        writeForms();
      },
    }),
    textRow({
      label: "Language",
      placeholder: "auto",
      visible: () => state.transcribe.backend === "transcribe-cpp",
      raw: () => state.transcribe.language,
      apply: (value) => {
        state.transcribe.language = value.toLowerCase();
        writeForms();
      },
    }),
    cycleRow({
      label: "Style",
      values: () => ["clean", "verbatim"],
      visible: () => state.transcribe.backend === "transcribe-cpp" && state.transcribe.model.startsWith("cohere"),
      raw: () => state.transcribe.style,
      apply: (value) => {
        state.transcribe.style = value as "clean" | "verbatim";
        writeForms();
      },
    }),
    textRow({
      label: "Output",
      placeholder: "(next to each file)",
      raw: () => state.transcribe.outputDir,
      apply: (value) => {
        state.transcribe.outputDir = value;
        writeForms();
      },
    }),
    cycleRow({
      label: "Formats",
      values: () => ["txt,srt", "txt", "srt"],
      raw: () => state.transcribe.formats,
      apply: (value) => {
        state.transcribe.formats = value;
        writeForms();
      },
    }),
    cycleRow({
      label: "Device",
      values: () => ["auto", "cuda", "cpu"],
      raw: () => state.transcribe.device,
      apply: (value) => {
        state.transcribe.device = value as typeof state.transcribe.device;
        writeForms();
      },
    }),
    cycleRow({
      label: "Enhance",
      values: () => TRANSCRIBE_ENHANCERS,
      display: () => (state.transcribe.enhancer === "none" ? "off" : state.transcribe.enhancer),
      raw: () => state.transcribe.enhancer,
      apply: (value) => {
        state.transcribe.enhancer = value as typeof state.transcribe.enhancer;
        warnIfRemoteWithoutConsent(value === "unise", state.transcribe.allowUpload);
        writeForms();
        host.refreshChrome();
      },
    }),
    cycleRow({
      label: "Profile",
      values: () => ["asr", "master"],
      visible: () => state.transcribe.enhancer !== "none",
      raw: () => state.transcribe.enhanceProfile,
      apply: (value) => {
        state.transcribe.enhanceProfile = value as "asr" | "master";
        writeForms();
      },
    }),
    toggleRow("Declick", () => state.transcribe.enhancer !== "none", () => state.transcribe.declick, (value) => {
      state.transcribe.declick = value;
      writeForms();
    }),
    toggleRow("Hum notch", () => state.transcribe.enhancer !== "none", () => state.transcribe.humNotch, (value) => {
      state.transcribe.humNotch = value;
      writeForms();
    }),
    toggleRow("Howl notch", () => state.transcribe.enhancer !== "none", () => state.transcribe.howlNotch, (value) => {
      state.transcribe.howlNotch = value;
      writeForms();
    }),
    cycleRow({
      label: "DFN atten",
      values: () => DFN_ATTEN_VALUES,
      visible: () => state.transcribe.enhancer === "deepfilternet",
      raw: () => state.transcribe.dfnAtten,
      apply: (value) => {
        state.transcribe.dfnAtten = value as DfnAtten;
        writeForms();
      },
    }),
    toggleRow("Allow upload", () => state.transcribe.enhancer === "unise", () => state.transcribe.allowUpload, (value) => {
      state.transcribe.allowUpload = value;
      writeForms();
    }),
  ];

  const enhanceRows: OptionRow[] = [
    cycleRow({
      label: "Engine",
      values: () => ["basic", "deepfilternet", "unise"],
      raw: () => state.enhance.enhancer,
      apply: (value) => {
        state.enhance.enhancer = value as typeof state.enhance.enhancer;
        warnIfRemoteWithoutConsent(value === "unise", state.enhance.allowUpload);
        writeForms();
        host.refreshChrome();
      },
    }),
    toggleRow("Allow upload", () => state.enhance.enhancer === "unise", () => state.enhance.allowUpload, (value) => {
      state.enhance.allowUpload = value;
      writeForms();
    }),
    toggleRow("Declick", () => true, () => state.enhance.declick, (value) => {
      state.enhance.declick = value;
      writeForms();
    }),
    toggleRow("Hum notch", () => true, () => state.enhance.humNotch, (value) => {
      state.enhance.humNotch = value;
      writeForms();
    }),
    toggleRow("Howl notch", () => true, () => state.enhance.howlNotch, (value) => {
      state.enhance.howlNotch = value;
      writeForms();
    }),
    cycleRow({
      label: "DFN atten",
      values: () => DFN_ATTEN_VALUES,
      visible: () => state.enhance.enhancer === "deepfilternet",
      raw: () => state.enhance.dfnAtten,
      apply: (value) => {
        state.enhance.dfnAtten = value as DfnAtten;
        writeForms();
      },
    }),
    cycleRow({
      label: "Profile",
      values: () => ["asr", "master"],
      raw: () => state.enhance.profile,
      apply: (value) => {
        state.enhance.profile = value as "asr" | "master";
        writeForms();
      },
    }),
    textRow({
      label: "Output",
      placeholder: "(next to each file)",
      raw: () => state.enhance.outputDir,
      apply: (value) => {
        state.enhance.outputDir = value;
        writeForms();
      },
    }),
    toggleRow("Report", () => true, () => state.enhance.report, (value) => {
      state.enhance.report = value;
      writeForms();
    }),
  ];

  function visibleOptionRows(): OptionRow[] {
    return (isTranscribe ? transcribeRows : enhanceRows).filter(row => row.visible());
  }

  function optionRowSpecs(): RowSpec[] {
    const inner = optionsPaneInnerWidth();
    const valueWidth = Math.max(6, inner - 21);
    const textWidth = Math.max(6, inner - 16);
    return visibleOptionRows().map((row) => {
      if (row.kind === "toggle") {
        return {
          cells: [
            { text: row.label.padEnd(13), tone: "fg" as const },
            { text: row.display(), tone: row.raw() === "on" ? ("ok" as const) : ("dim" as const) },
          ],
          activate: () => {
            row.cycle(1);
          },
        };
      }
      if (row.kind === "text") {
        return {
          cells: [
            { text: row.label.padEnd(13), tone: "fg" as const },
            { text: truncateEnd(row.display(), textWidth), tone: row.raw() === "" ? "dim" as const : "fg" as const },
          ],
          activate: () => openTextInput(row),
        };
      }
      const value = truncateEnd(row.display(), valueWidth).padEnd(valueWidth);
      return {
        cells: [
          { text: row.label.padEnd(13), tone: "fg" as const },
          { text: SYM.cyclePrev, tone: "dim" as const },
          { text: value, tone: "fg" as const },
          { text: SYM.cycleNext, tone: "dim" as const },
        ],
        zones: [
          { x: 13, width: 3, activate: () => row.cycle(-1) },
          { x: 16 + valueWidth, width: 3, activate: () => row.cycle(1) },
        ],
        activate: () => openPicker(row),
      };
    });
  }

  function enhancerOptionDescription(name: string): { description?: string; descriptionTone?: Tone } {
    if (name === "none") return {};
    const report = state.doctor.report;
    if (state.doctor.status !== "done" || !report) return {};
    const enhancer = report.enhancers.find(candidate => candidate.name === name);
    if (enhancer?.available) {
      return {
        description: enhancer.requiresUpload ? `${SYM.ok} ready (remote)` : `${SYM.ok} ready`,
        descriptionTone: "ok",
      };
    }
    if (enhancer?.requiresUpload || name === "unise") {
      return { description: "remote", descriptionTone: "warn" };
    }
    if (enhancer) return { description: `${SYM.failed} not installed`, descriptionTone: "err" };
    return {};
  }

  function engineOptionDescription(name: string): { description?: string; descriptionTone?: Tone } {
    const report = state.doctor.report;
    if (state.doctor.status !== "done" || !report) return {};
    if (isTranscribe) {
      const backend = report.backends.find(candidate => candidate.name === name);
      if (backend?.available) return { description: `${SYM.ok} ready`, descriptionTone: "ok" };
      if (name === "whisper-api") return { description: "remote", descriptionTone: "warn" };
      if (backend) return { description: `${SYM.failed} not installed`, descriptionTone: "err" };
      return {};
    }
    return enhancerOptionDescription(name);
  }

  function modelOptionDescription(value: string): { description?: string; descriptionTone?: Tone } {
    if (!isTranscribe || state.transcribe.backend !== "transcribe-cpp") return {};
    const backend = state.doctor.report?.backends.find(candidate => candidate.name === "transcribe-cpp");
    const fallbackDefault = getBackend("transcribe-cpp")?.defaultModel ?? "";
    const modelId = value !== "" ? value : backend?.defaultModel ?? fallbackDefault;
    if (!modelId) return {};
    const resolved = backend?.models?.find(candidate => candidate.model.id === modelId);
    if (resolved) {
      if ("path" in resolved) return { description: `${SYM.ok} on disk`, descriptionTone: "ok" };
      if (resolved.status === "error") return { description: `${SYM.failed} error`, descriptionTone: "err" };
      return { description: `downloads (~${formatBytes(resolved.bytes)})`, descriptionTone: "dim" };
    }
    const entry = catalogModel(modelId);
    if (entry) {
      const artifact = entry.artifacts.find(a => a.quant === entry.defaultQuant) ?? entry.artifacts[0];
      const size = artifact ? ` (~${formatBytes(artifact.bytes)})` : "";
      return { description: `downloads${size}`, descriptionTone: "dim" };
    }
    return {};
  }

  function openPicker(row: OptionRow): void {
    const values = row.kind === "cycle" ? row.values?.() ?? [] : [];
    const options: PickerOption[] = values.map(value => {
      const label = value === "" ? "(engine default)" : row.label === "Enhance" && value === "none" ? "off" : value;
      let meta: { description?: string; descriptionTone?: Tone } = {};
      if (row.label === "Engine") meta = engineOptionDescription(value);
      else if (row.label === "Enhance") meta = enhancerOptionDescription(value);
      else if (row.label === "Model") meta = modelOptionDescription(value);
      return { label, value, ...meta };
    });
    host.openOverlay({
      kind: "picker",
      title: row.label,
      options,
      selected: row.raw(),
      onSelect: (value) => row.apply(value),
    });
  }

  function openTextInput(row: OptionRow): void {
    host.openOverlay({
      kind: "input",
      title: row.label,
      initial: row.raw(),
      placeholder: row.placeholder,
      onSubmit: (value) => {
        const trimmed = value.trim();
        if (trimmed === "") {
          row.apply("");
        } else if (row.label === "Language" && !/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(trimmed)) {
          host.toast("Not a valid value for Language", "warn");
        } else if (row.label === "Output") {
          row.apply(expandHome(trimmed));
        } else {
          row.apply(trimmed);
        }
      },
    });
  }

  function activateOptionRow(index: number, button: 0 | 2): void {
    const rows = visibleOptionRows();
    const row = rows[index];
    if (!row) return;
    state.optionsCursor = index;
    if (button === 2) return;
    if (row.kind === "toggle") row.cycle(1);
    else if (row.kind === "text") openTextInput(row);
    else openPicker(row);
  }

  // --- Run area ---------------------------------------------------------------------
  function canStart(): boolean {
    return state.job === null && !state.run.active && pendingTargets(state.items).length > 0;
  }

  function readyAlternativeBackend(): BackendReadiness | undefined {
    const report = state.doctor.report;
    if (state.doctor.status !== "done" || !report) return undefined;
    const available = report.backends.filter(
      candidate => candidate.available && candidate.name !== state.transcribe.backend,
    );
    if (available.length === 0) return undefined;
    for (const name of BACKEND_PREFERENCE) {
      const match = available.find(candidate => candidate.name === name);
      if (match) return match;
    }
    return available[0];
  }

  function readyAlternativeEnhancer(): EnhancerReadiness | undefined {
    const report = state.doctor.report;
    if (state.doctor.status !== "done" || !report) return undefined;
    const available = report.enhancers.filter(
      candidate => candidate.available && candidate.name !== state.enhance.enhancer,
    );
    if (available.length === 0) return undefined;
    for (const name of ENHANCER_PREFERENCE) {
      const match = available.find(candidate => candidate.name === name);
      if (match) return match;
    }
    return available[0];
  }

  function switchToReadyEngine(): void {
    if (isTranscribe) {
      const readyAlt = readyAlternativeBackend();
      if (!readyAlt) {
        host.toast("No other ready engine — press F for Setup", "warn");
        return;
      }
      state.transcribe.backend = readyAlt.name;
      const supported = getBackend(readyAlt.name)?.supportedModels() ?? [];
      if (!supported.includes(state.transcribe.model)) state.transcribe.model = "";
      writeForms();
      host.refreshChrome();
      host.toast(`Switched to ${readyAlt.displayName}`, "ok");
      return;
    }
    const readyEnh = readyAlternativeEnhancer();
    if (!readyEnh) {
      host.toast("No other ready enhancer — press F for Setup", "warn");
      return;
    }
    state.enhance.enhancer = readyEnh.name as typeof state.enhance.enhancer;
    writeForms();
    host.refreshChrome();
    host.toast(`Switched to ${readyEnh.displayName}`, "ok");
  }

  function unavailableSetupTarget(): string {
    const report = state.doctor.report;
    if (report) {
      if (isTranscribe) {
        const backend = report.backends.find(candidate => candidate.name === state.transcribe.backend);
        if (!backend || !backend.available) return state.transcribe.backend;
        if (!report.dependencies.ffmpeg.available || !report.dependencies.ffprobe.available) return "ffmpeg";
        if (state.transcribe.enhancer !== "none") {
          const enh = report.enhancers.find(candidate => candidate.name === state.transcribe.enhancer);
          if (enh && !enh.available) return enh.name;
        }
      } else {
        const enh = report.enhancers.find(candidate => candidate.name === state.enhance.enhancer);
        if (!enh || !enh.available) return state.enhance.enhancer;
        if (!report.dependencies.ffmpeg.available || !report.dependencies.ffprobe.available) return "ffmpeg";
      }
    }
    return isTranscribe ? state.transcribe.backend : state.enhance.enhancer;
  }

  function isSelectedUnavailable(): boolean {
    if (state.doctor.status === "error") return true;
    const report = state.doctor.report;
    if (state.doctor.status !== "done" || !report) return false;
    const depsMissing = !report.dependencies.ffmpeg.available || !report.dependencies.ffprobe.available;
    if (isTranscribe) {
      const backend = report.backends.find(candidate => candidate.name === state.transcribe.backend);
      const enh = state.transcribe.enhancer !== "none"
        ? report.enhancers.find(candidate => candidate.name === state.transcribe.enhancer)
        : undefined;
      return depsMissing || !backend || !backend.available || (enh !== undefined && !enh.available);
    }
    const enhancer = report.enhancers.find(candidate => candidate.name === state.enhance.enhancer);
    return depsMissing || !enhancer || !enhancer.available;
  }

  function readinessChunks(): TextChunk[] {
    const palette = p();
    const inner = optionsPaneInnerWidth();
    const maxText = Math.max(8, inner - 2);
    const chunks: TextChunk[] = [];
    const push = (text: string, tone: Tone): void => {
      chunks.push({ __isChunk: true, text, fg: toneColor(palette, tone) });
    };
    const report = state.doctor.report;
    if (state.doctor.status === "error") {
      push(`${SYM.failed} ${truncateEnd(state.doctor.error ?? "readiness check failed", maxText)}`, "err");
      return chunks;
    }
    if (state.doctor.status !== "done" || !report) {
      push("… checking this machine", "dim");
      return chunks;
    }
    if (isTranscribe) {
      const engine = state.transcribe.backend;
      const backend = report.backends.find(candidate => candidate.name === engine);
      if (!backend) {
        push(`${SYM.failed} ${truncateEnd(`${engine} not reported`, maxText)}`, "err");
      } else if (!backend.available) {
        push(`${SYM.failed} ${truncateEnd(backend.error ?? "unavailable", maxText)}`, "err");
      } else if (!report.dependencies.ffmpeg.available || !report.dependencies.ffprobe.available) {
        const missing = !report.dependencies.ffmpeg.available ? "ffmpeg" : "ffprobe";
        push(`${SYM.failed} ${truncateEnd(`${missing} not found`, maxText)}`, "err");
      } else {
        const enh = state.transcribe.enhancer !== "none"
          ? report.enhancers.find(candidate => candidate.name === state.transcribe.enhancer)
          : undefined;
        if (enh && !enh.available) {
          push(`${SYM.failed} ${truncateEnd(`${enh.displayName}: ${enh.error ?? "unavailable"}`, maxText)}`, "err");
        } else {
          const label = `${backend.displayName} · ${backend.version ?? "ready"}${backend.source ? ` · ${backend.source}` : ""}`;
          push(`${SYM.ok} ${truncateEnd(label, maxText)}`, "ok");
        }
      }
    } else {
      const enhancer = report.enhancers.find(candidate => candidate.name === state.enhance.enhancer);
      if (!enhancer || !enhancer.available) {
        push(`${SYM.failed} ${truncateEnd(enhancer?.error ?? "unavailable", maxText)}`, "err");
      } else if (!report.dependencies.ffmpeg.available || !report.dependencies.ffprobe.available) {
        const missing = !report.dependencies.ffmpeg.available ? "ffmpeg" : "ffprobe";
        push(`${SYM.failed} ${truncateEnd(`${missing} not found`, maxText)}`, "err");
      } else {
        const label = `${enhancer.displayName} · ${enhancer.version ?? "ready"}${enhancer.source ? ` · ${enhancer.source}` : ""}`;
        push(`${SYM.ok} ${truncateEnd(label, maxText)}`, "ok");
      }
    }
    return chunks;
  }

  function readinessActionSpec(): { chunks: TextChunk[]; switchEndX: number } | null {
    if (!isSelectedUnavailable()) return null;
    const palette = p();
    const inner = optionsPaneInnerWidth();
    const report = state.doctor.report;
    let readyName: string | null = null;
    if (state.doctor.status === "done" && report) {
      if (isTranscribe) {
        const backend = report.backends.find(candidate => candidate.name === state.transcribe.backend);
        if (!backend || !backend.available) {
          readyName = readyAlternativeBackend()?.name ?? null;
        }
      } else {
        const enhancer = report.enhancers.find(candidate => candidate.name === state.enhance.enhancer);
        if (!enhancer || !enhancer.available) {
          readyName = readyAlternativeEnhancer()?.name ?? null;
        }
      }
    }
    const chunks: TextChunk[] = [];
    const push = (text: string, tone: Tone, bold = false): void => {
      const chunk: TextChunk = { __isChunk: true, text, fg: toneColor(palette, tone) };
      if (bold) chunk.attributes = 1;
      chunks.push(chunk);
    };
    if (!readyName) {
      push("→ ", "dim");
      push("[F]", "accent", true);
      push(" Fix in Setup", "fg");
      return { chunks, switchEndX: 0 };
    }
    const sep = " · ";
    const setupTail = "[F] Setup";
    const fullSwitch = `→ [S] Use ${readyName} (ready)`;
    const medSwitch = `→ [S] Use ${readyName}`;
    if (fullSwitch.length + sep.length + setupTail.length <= inner) {
      push("→ ", "dim");
      push("[S]", "accent", true);
      push(` Use ${readyName} `, "fg");
      push("(ready)", "ok");
      push(sep, "dim");
      push("[F]", "accent", true);
      push(" Setup", "fg");
      return { chunks, switchEndX: fullSwitch.length };
    }
    if (medSwitch.length + sep.length + setupTail.length <= inner) {
      push("→ ", "dim");
      push("[S]", "accent", true);
      push(` Use ${readyName}`, "fg");
      push(sep, "dim");
      push("[F]", "accent", true);
      push(" Setup", "fg");
      return { chunks, switchEndX: medSwitch.length };
    }
    const maxName = Math.max(4, inner - "[S] ".length - sep.length - setupTail.length);
    const shortName = truncateEnd(readyName, maxName);
    push("[S]", "accent", true);
    push(` ${shortName}`, "fg");
    push(sep, "dim");
    push("[F]", "accent", true);
    push(" Setup", "fg");
    return { chunks, switchEndX: `[S] ${shortName}`.length };
  }
  function modelLineText(): { text: string; tone: Tone } | null {
    if (!isTranscribe || state.transcribe.backend !== "transcribe-cpp") return null;
    const backend = state.doctor.report?.backends.find(candidate => candidate.name === "transcribe-cpp");
    const fallbackDefault = getBackend("transcribe-cpp")?.defaultModel ?? "";
    const modelId = state.transcribe.model !== "" ? state.transcribe.model : backend?.defaultModel ?? fallbackDefault;
    const model = backend?.models?.find(candidate => candidate.model.id === modelId);
    if (model) {
      if ("path" in model) return { text: describeModelResolution(model), tone: "dim" };
      if (model.status === "error") return { text: describeModelResolution(model), tone: "err" };
      return { text: `downloads on first use (~${formatBytes(model.bytes)})`, tone: "dim" };
    }
    const entry = catalogModel(modelId);
    if (entry) {
      const artifact = entry.artifacts.find(a => a.quant === entry.defaultQuant) ?? entry.artifacts[0];
      const size = artifact ? ` (~${formatBytes(artifact.bytes)})` : "";
      return { text: `downloads on first use${size}`, tone: "dim" };
    }
    if (modelId) {
      return { text: `unknown model '${modelId}'`, tone: "err" };
    }
    return null;
  }

  function infoText(): { text: string; tone: Tone } {
    const run = state.run;
    if (run.active && run.mode === mode) {
      const elapsedSec = (Date.now() - run.startedAt) / 1000;
      const frac = runFraction();
      const eta = frac >= 0.05 && frac < 1 && elapsedSec >= 4
        ? ` · ~${formatElapsed((elapsedSec * (1 - frac)) / frac)} left`
        : "";
      return { text: `${run.done} of ${run.total} files · ${formatElapsed(elapsedSec)}${eta}`, tone: "dim" };
    }
    if (state.job) return { text: `Wait for ${state.job.label}`, tone: "dim" };
    const pending = pendingTargets(state.items);
    const retry = pending.filter(item => item.status === "failed").length;
    if (state.items.length === 0) return { text: "Add files on the left to start", tone: "dim" };
    if (pending.length === 0) return { text: `All done · R runs everything again`, tone: "dim" };
    const ready = pending.length - retry;
    return { text: `${ready} files ready${retry > 0 ? ` · ${retry} to retry` : ""}`, tone: "dim" };
  }

  function runFraction(): number {
    const run = state.run;
    if (run.total === 0) return 0;
    return Math.min(1, (run.done + run.fileFraction) / run.total);
  }

  // --- Files/queue actions -------------------------------------------------------------
  function clearStaleRunIfQueueEmpty(): void {
    if (state.items.length === 0 && !state.run.active) {
      state.run.total = 0;
      state.run.done = 0;
      state.run.fileFraction = 0;
      state.lastRunSummary = "";
    }
  }

  async function stageFolder(dir: string): Promise<void> {
    const paths = await scanMediaFiles(dir);
    const added = host.stagePaths(paths);
    if (added > 0) host.toast(`+${added} added from ${basename(dir)}`, "ok");
    else host.toast("No new media files there", "dim");
  }

  function activateFileRow(row: FileRow | undefined, button: 0 | 2): void {
    if (!row) return;
    if (row.isDir) {
      if (button === 2) {
        void stageFolder(row.path);
      } else {
        if (state.filterMode || state.filter.length > 0) {
          state.filterMode = false;
          state.filter = "";
          filesInput.value = "";
          filesInput.blur();
        }
        void host.loadDir(row.path);
      }
      return;
    }
    if (button === 2) {
      if (row.stagedItem && row.stagedItem.status !== "running") {
        state.items = unstagePath(state.items, row.path);
        clearStaleRunIfQueueEmpty();
        host.refreshChrome();
        renderScreen();
      }
      return;
    }
    if (row.stagedItem) return;
    if (!isSupportedMediaPath(row.path)) {
      host.toast("Unsupported format (audio and video only)", "warn");
      return;
    }
    const added = host.stagePaths([row.path]);
    if (added > 0) host.toast(`+1 added: ${basename(row.path)}`, "ok");
  }

  function activateQueueRow(item: QueueItem | undefined, button: 0 | 2): void {
    if (!item || button === 2) return;
    if (item.status === "running") {
      host.toast("still running — waits for the run to finish", "warn");
      return;
    }
    state.items = unstagePath(state.items, item.path);
    state.queueCursor = Math.min(state.queueCursor, Math.max(0, state.items.length - 1));
    clearStaleRunIfQueueEmpty();
    host.refreshChrome();
    renderScreen();
  }
  async function showViewerFor(item: QueueItem | undefined): Promise<void> {
    if (!item) {
      host.toast("Nothing to view yet", "dim");
      return;
    }
    if (item.status === "done") {
      const rawOutputs = item.outputs ?? (item.output ? [item.output] : []);
      const uniqueOutputs = [...new Set(rawOutputs)].filter(path => existsSync(path));
      const tabs: ViewerTab[] = [];
      for (const filePath of uniqueOutputs) {
        const ext = extname(filePath).slice(1).toLowerCase();
        const label = ext || basename(filePath);
        const text = ext === "wav"
          ? `Enhanced audio written:\n${filePath}`
          : await readFile(filePath, "utf-8").catch(() => "(unreadable output)");
        tabs.push({ label, text, path: filePath });
      }
      if (item.reportPath && existsSync(item.reportPath) && !uniqueOutputs.includes(item.reportPath)) {
        const raw = await readFile(item.reportPath, "utf-8").catch(() => "(unreadable report)");
        let text = raw;
        try {
          text = JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
          // Keep raw content if report is not valid JSON.
        }
        tabs.push({ label: "report", text, path: item.reportPath });
      }
      if (tabs.length > 0) {
        const first = tabs[0]!;
        const title = tabs.length > 1 ? basename(item.path) : basename(first.path ?? item.path);
        host.openOverlay({
          kind: "viewer",
          title,
          text: first.text,
          path: first.path,
          tabs,
          activeTab: 0,
        });
        return;
      }
      host.toast("Nothing to view yet", "dim");
      return;
    }
    if (item.status === "failed" && item.error) {
      host.openOverlay({
        kind: "viewer",
        title: `${basename(item.path)}: why it failed`,
        text: item.error,
      });
      return;
    }
    host.toast("Nothing to view yet", "dim");
  }

  function openOutput(item: QueueItem | undefined): void {
    if (item?.output) {
      host.openPath(item.output);
    } else {
      host.toast("No output yet — run it first", "warn");
    }
  }

  // --- Run loop ---------------------------------------------------------------------------
  function stopRun(): void {
    state.runCancelled = true;
    host.cancelJob();
  }

  /** The log pane clips long lines, so split text into wrapped, scrollable rows. */
  function pushWrappedLog(text: string): void {
    const width = Math.max(28, optionsPaneInnerWidth() - 2);
    for (const raw of text.split(/\r?\n/)) {
      if (raw.length <= width) {
        host.pushLog(raw);
        continue;
      }
      const maxRows = 12;
      for (let i = 0, row = 0; i < raw.length && row < maxRows; i += width, row += 1) {
        host.pushLog(raw.slice(i, i + width));
      }
      if (raw.length > width * maxRows) {
        host.pushLog(`${SYM.ellipsis} full text: press v on the file`);
      }
    }
  }

  /**
   * Copy the whole run's log pane plus each failure's full stderr to a
   * file, so failures stay extractable after the TUI closes.
   */
  async function persistRunLog(mode: string, failures: Array<{ target: string; error: string; stderr?: string }>): Promise<void> {
    try {
      const dir = join(cacheDirPath(), "logs");
      await mkdir(dir, { recursive: true });
      const path = join(dir, "last-run.log");
      const sections = failures.map(entry => [
        `── ${basename(entry.target)} ──`,
        entry.error,
        ...(entry.stderr?.trim() ? ["", "--- child stderr ---", entry.stderr.trim()] : []),
      ].join("\n"));
      const body = [
        `media-transcriber ${mode} run — ${new Date().toISOString()}`,
        ...state.logs,
        ...(sections.length > 0 ? ["", ...sections] : []),
      ].join("\n") + "\n";
      await writeFile(path, body, "utf-8");
      host.pushLog(`run log written: ${path}`);
    } catch {
      // cache dir not writable — the log pane keeps the details
    }
  }

  async function startRun(forceAll: boolean): Promise<void> {
    if (state.run.active || state.job) {
      if (state.job) host.toast(`Wait for ${state.job.label} to finish, or stop it with c`, "warn");
      return;
    }
    if (forceAll) state.items = resetForRerun(state.items);
    const targets = pendingTargets(state.items).map(item => item.path);
    if (targets.length === 0) {
      host.toast(state.items.length > 0 ? "r runs pending and failed files · R runs everything" : "No files selected", "warn");
      return;
    }

    const snapshotTranscribe = { ...state.transcribe };
    const snapshotEnhance = { ...state.enhance };
    state.runCancelled = false;
    state.run = {
      active: true,
      mode,
      total: targets.length,
      done: 0,
      startedAt: Date.now(),
      fileFraction: 0,
      lastStep: "",
    };
    state.logs = ["Ready."];
    state.logOffset = 0;
    state.lastRunSummary = "";
    host.refreshChrome();
    let ok = 0;
    let failed = 0;
    let cancelled = 0;
    const failures: Array<{ target: string; error: string; stderr?: string }> = [];

    for (const target of targets) {
      if (state.runCancelled) break;
      const startIdx = state.items.findIndex(item => item.path === target);
      if (startIdx === -1) continue;
      state.items[startIdx]!.status = "running";
      state.run.lastStep = "";
      state.run.fileFraction = 0;
      const args = isTranscribe
        ? buildTranscribeArgs(snapshotTranscribe, target)
        : buildEnhanceArgs(snapshotEnhance, target);
      const label = `${isTranscribe ? "Transcribing" : "Enhancing"} ${basename(target)}`;
      const proc = host.startJob("run", label, args, (line) => {
        const event = parseProgressLine(line);
        if (!event) {
          const trimmed = line.trim();
          if (trimmed.length > 0) host.pushLog(trimmed);
          return;
        }
        const step = stepLine(event);
        if (step) state.run.lastStep = step;
        const frac = progressFraction(event);
        if (frac !== null) state.run.fileFraction = frac;
        const described = describeProgressEvent(event);
        if (described) host.pushLog(described);
        else renderScreen();
      });
      if (!proc) break;
      const result = await proc.result;
      const idx = state.items.findIndex(item => item.path === target);
      if (state.runCancelled || result.cancelled) {
        if (idx !== -1) {
          state.items[idx] = { ...state.items[idx]!, status: "failed", error: "cancelled" };
        }
        cancelled += 1;
        state.run.done += 1;
        break;
      }
      const outcome = parseRunOutcome(result.stdout);
      if (result.code === 0 && outcome.success) {
        if (idx !== -1) {
          state.items[idx] = {
            ...state.items[idx]!,
            status: "done",
            output: outcome.output,
            outputs: outcome.outputs,
            reportPath: outcome.reportPath,
            error: undefined,
          };
        }
        for (const warning of outcome.warnings ?? []) {
          host.pushLog(`${SYM.warning} ${basename(target)}: ${warning}`);
        }
        ok += 1;
      } else {
        const stderrFallback = firstMeaningfulStderrLine(result.stderr);
        const errorMsg = outcome.error ?? stderrFallback ?? `exit ${result.code ?? "?"}`;
        if (idx !== -1) {
          state.items[idx] = {
            ...state.items[idx]!,
            status: "failed",
            error: errorMsg,
          };
        }
        pushWrappedLog(`${SYM.failed} ${basename(target)}: ${errorMsg}`);
        failures.push({ target, error: errorMsg, stderr: result.stderr });
        failed += 1;
      }
      state.run.done += 1;
      state.run.fileFraction = 0;
      renderScreen();
    }

    const run = state.run;
    state.run = { ...run, active: false, fileFraction: 0, lastStep: "" };
    await persistRunLog(mode, failures);
    const summaryParts = [`${ok} ok`];
    if (failed > 0) summaryParts.push(`${failed} failed`);
    if (cancelled > 0) summaryParts.push(`${cancelled} cancelled`);
    state.lastRunSummary = `Run done: ${summaryParts.join(" · ")}`;
    state.lastRunTone = failed + cancelled > 0 ? "warn" : "ok";
    host.refreshChrome();
    renderScreen();
    host.toast(`Run done: ${summaryParts.join(" · ")}`, state.lastRunTone);
    try {
      renderer.triggerNotification(`${ok} of ${targets.length} files ${mode === "transcribe" ? "transcribed" : "enhanced"}`, "media-transcriber");
    } catch {
      // notifications unsupported on this terminal
    }
  }

  // --- Screen commands -----------------------------------------------------------------------
  function filesPaneCommands(): Record<string, () => void> {
    const rows = () => fileRows();
    const cursorItem = () => rows()[Math.min(state.filesCursor, Math.max(0, rows().length - 1))];
    return {
      ...navCommands(filesView, (cursor) => {
        state.filesCursor = cursor;
      }),
      "files.open": () => {
        activateFileRow(cursorItem(), 0);
      },
      "files.parent": () => {
        if (state.filterMode) {
          exitFilterMode(true);
          return;
        }
        const parent = dirname(state.cwd);
        if (parent !== state.cwd) void host.loadDir(parent);
      },
      "files.toggle": () => {
        const row = cursorItem();
        if (!row) return;
        if (row.isDir) void stageFolder(row.path);
        else if (row.stagedItem) {
          if (row.stagedItem.status !== "running") {
            state.items = unstagePath(state.items, row.path);
            clearStaleRunIfQueueEmpty();
            host.refreshChrome();
            renderScreen();
          }
        } else if (!isSupportedMediaPath(row.path)) {
          host.toast("Unsupported format (audio and video only)", "warn");
        } else {
          host.stagePaths([row.path]);
          host.toast(`+1 added: ${basename(row.path)}`, "ok");
        }
      },
      "files.stageAll": () => {
        const filtering = state.filter.length > 0;
        const candidates = filtering
          ? fileRows().filter(r => !r.isDir && isSupportedMediaPath(r.path)).map(r => r.path)
          : state.dirEntries.filter(entry => !entry.isDir && entry.supported).map(entry => entry.path);
        if (candidates.length === 0) {
          host.toast("No media files here", "dim");
          return;
        }
        const stagedPaths = new Set(state.items.map(item => item.path));
        const allStaged = candidates.every(path => stagedPaths.has(path));
        if (allStaged) {
          for (const path of candidates) state.items = unstagePath(state.items, path);
          clearStaleRunIfQueueEmpty();
          host.refreshChrome();
          renderScreen();
          host.toast(filtering ? "cleared search matches" : "cleared this folder", "dim");
        } else {
          const added = host.stagePaths(candidates);
          host.toast(`+${added} added`, "ok");
        }
      },
      "files.showAll": () => {
        state.showAllFiles = !state.showAllFiles;
        void host.loadDir(state.cwd);
      },
      "files.search": () => {
        host.focus("files");
        state.filterMode = true;
        queueMicrotask(() => {
          if (state.filterMode) filesInput.focus();
        });
        void host.refreshFilterScan();
      },
      "files.reload": () => {
        void host.loadDir(state.cwd);
      },
      "files.goTo": () => {
        host.openOverlay({
          kind: "input",
          title: "Go to",
          initial: "",
          placeholder: "go to directory or file…",
          onSubmit: (value) => {
            const trimmed = value.trim();
            const target = resolve(state.cwd, trimmed ? expandHome(trimmed) : ".");
            if (!existsSync(target)) {
              host.toast(`No such path: ${target}`, "err");
            } else if (statSync(target).isDirectory()) {
              void host.loadDir(target);
            } else if (!isSupportedMediaPath(target)) {
              host.toast(`Unsupported format (audio and video only): ${basename(target)}`, "warn");
            } else {
              const added = host.stagePaths([target]);
              if (added > 0) host.toast(`+1 added: ${basename(target)}`, "ok");
              else host.toast(`Already in queue: ${basename(target)}`, "dim");
            }
          },
        });
      },
      "files.paste": () => {
        void host.stageFromClipboard();
      },
    };
  }

  function exitFilterMode(keepText: boolean): void {
    state.filterMode = false;
    if (!keepText) {
      state.filter = "";
      filesInput.value = "";
      state.filesCursor = 0;
    }
    filesInput.blur();
    renderScreen();
  }

  function queuePaneCommands(): Record<string, () => void> {
    const cursorItem = () => state.items[Math.min(state.queueCursor, Math.max(0, state.items.length - 1))];
    return {
      ...navCommands(queueView, (cursor) => {
        state.queueCursor = cursor;
      }),
      "queue.remove": () => {
        const item = cursorItem();
        if (!item) return;
        if (item.status === "running") {
          host.toast("still running — waits for the run to finish", "warn");
          return;
        }
        state.items = unstagePath(state.items, item.path);
        state.queueCursor = Math.min(state.queueCursor, Math.max(0, state.items.length - 1));
        clearStaleRunIfQueueEmpty();
        host.refreshChrome();
        renderScreen();
        host.toast(`Removed ${basename(item.path)}`, "dim");
      },
      "queue.clearFinished": () => {
        const removable = state.items.filter(item => item.status !== "running" && item.status !== "failed" && item.status !== "pending");
        if (removable.length === 0) {
          host.toast("Nothing to remove", "dim");
          return;
        }
        state.items = state.items.filter(item => item.status === "running" || item.status === "failed" || item.status === "pending");
        state.queueCursor = 0;
        clearStaleRunIfQueueEmpty();
        host.refreshChrome();
        renderScreen();
        host.toast(`Removed ${removable.length} finished files`, "dim");
      },
      "queue.clearAll": () => {
        const removable = state.items.filter(item => item.status !== "running");
        if (removable.length === 0) {
          host.toast(state.items.length > 0 ? "still running — waits for the run to finish" : "Queue is already empty", "dim");
          return;
        }
        state.items = state.items.filter(item => item.status === "running");
        state.queueCursor = 0;
        clearStaleRunIfQueueEmpty();
        host.refreshChrome();
        renderScreen();
        host.toast(`Cleared ${removable.length} file${removable.length === 1 ? "" : "s"} from queue`, "dim");
      },
      "queue.copyPath": () => {
        const item = cursorItem();
        if (!item) return;
        const primary = item.output ?? item.outputs?.[0];
        if (primary) host.copyText(primary, "output path");
        else host.copyText(item.path, "path");
      },
      "queue.openOutput": () => openOutput(cursorItem()),
      "queue.view": () => void showViewerFor(cursorItem()),
    };
  }

  function optionsPaneCommands(): Record<string, () => void> {
    const rows = () => visibleOptionRows();
    const currentRow = () => {
      const list = rows();
      if (list.length === 0) return undefined;
      const clamped = Math.min(Math.max(0, state.optionsCursor), list.length - 1);
      state.optionsCursor = clamped;
      return list[clamped];
    };
    return {
      ...navCommands(optionsView, (cursor) => {
        state.optionsCursor = cursor;
      }),
      "options.previous": () => {
        currentRow()?.cycle(-1);
      },
      "options.next": () => {
        currentRow()?.cycle(1);
      },
      "options.edit": () => {
        const row = currentRow();
        if (!row) return;
        if (row.kind === "toggle") row.cycle(1);
        else if (row.kind === "text") openTextInput(row);
        else openPicker(row);
      },
      "workbench.fixInSetup": () => {
        host.openSetupFor(unavailableSetupTarget());
      },
      "workbench.useReadyEngine": () => {
        switchToReadyEngine();
      },
      "run.start": () => {
        void startRun(false);
      },
      "run.rerunAll": () => {
        void startRun(true);
      },
      "run.cancel": () => {
        if (state.run.active && state.run.mode === mode) stopRun();
        else host.cancelJob();
      },
      "app.escape": () => {
        if (state.filterMode || state.filter.length > 0) exitFilterMode(false);
      },
    };
  }
  function logPaneCommands(): Record<string, () => void> {
    return {
      "list.up": () => scrollLog(1),
      "list.down": () => scrollLog(-1),
      "list.pageUp": () => scrollLog(Math.max(1, logVisibleLines())),
      "list.pageDown": () => scrollLog(-Math.max(1, logVisibleLines())),
      "list.home": () => {
        state.logOffset = Math.max(0, state.logs.length - Math.max(1, logVisibleLines()));
        renderLog();
        renderer.requestRender();
      },
      "list.end": () => {
        state.logOffset = 0;
        renderLog();
        renderer.requestRender();
      },
      "workbench.logToggle": toggleLog,
    };
  }

  /** `[` / `]` resize whatever pane has focus: options width or the Files/Queue split. */
  function layoutCommands(): Record<string, () => void> {
    return {
      "workbench.shrink": () => {
        if (state.focus === "options") cycleOptionsWidth(-1);
        else if (state.focus === "queue") cycleFilesWidth(1);
        else cycleFilesWidth(-1);
      },
      "workbench.widen": () => {
        if (state.focus === "options") cycleOptionsWidth(1);
        else if (state.focus === "queue") cycleFilesWidth(-1);
        else cycleFilesWidth(1);
      },
    };
  }

  // --- Filter input ------------------------------------------------------------------------------
  filesInput.on(InputRenderableEvents.INPUT, (value: string) => {
    state.filter = value;
    state.filesCursor = 0;
    void host.refreshFilterScan();
  });

  // --- Rendering ------------------------------------------------------------------------------------
  function renderFiles(): void {
    if (!state.filterMode && filesInput.value !== state.filter) {
      filesInput.value = state.filter;
    }
    filesInput.textColor = toneColor(p(), "fg");
    const rows = fileRowSpecs();
    state.filesCursor = filesView.setRows(rows, state.filesCursor);
    const rawTitle = state.filter.length > 0 ? "Search results" : `Files  ${folderTail()}`;
    filesPane.title = fitBorderTitle(rawTitle, filesPaneWidth());
    filesPane.bottomTitle = filesBottomTitle();
  }

  function renderQueue(): void {
    state.queueCursor = queueView.setRows(queueRowSpecs(), state.queueCursor);
    queuePane.title = fitBorderTitle("Queue", queuePaneWidth());
    queuePane.bottomTitle = queueBottomTitle();
  }

  let lastStyledOptionsListH = -1;
  function renderOptions(): void {
    const rows = optionRowSpecs();
    const maxVisible = optionsVisibleCount();
    const desiredListHeight = Math.min(rows.length, maxVisible);
    if (lastStyledOptionsListH !== desiredListHeight) {
      lastStyledOptionsListH = desiredListHeight;
      optionsListHost.height = desiredListHeight;
    }
    state.optionsCursor = optionsView.setRows(rows, state.optionsCursor);

    const measuredListH = Math.floor(optionsListHost.height);
    const actualVisible = measuredListH > 0 ? Math.min(maxVisible, measuredListH) : maxVisible;
    optionsPane.title = fitBorderTitle(isTranscribe ? "Transcribe options" : "Enhance options", optionsPaneWidth());
    optionsPane.bottomTitle = rows.length > actualVisible
      ? fitBorderTitle(`${state.optionsCursor + 1}/${rows.length} · ↑↓ scroll`, optionsPaneWidth())
      : undefined;

    readinessLine.content = new StyledText(readinessChunks());
    const actionSpec = readinessActionSpec();
    if (actionSpec) {
      actionSwitchEndX = actionSpec.switchEndX;
      readinessActionLine.content = new StyledText(actionSpec.chunks);
      readinessActionLine.visible = true;
    } else {
      actionSwitchEndX = 0;
      readinessActionLine.content = "";
      readinessActionLine.visible = false;
    }

    const modelInfo = modelLineText();
    const modelMax = Math.max(8, optionsPaneInnerWidth() - 2);
    modelLine.content = modelInfo ? `  ${truncateEnd(modelInfo.text, modelMax)}` : "";
    modelLine.fg = toneColor(p(), modelInfo?.tone ?? "dim");
    modelLine.visible = modelInfo !== null;
    startButton.update();

    const info = infoText();
    infoLine.content = info.text;
    infoLine.fg = toneColor(p(), info.tone);

    const sameModeRun = state.run.mode === mode;
    const fraction = runFraction();
    meterLine.content = `${meter(fraction, 20)} ${Math.round(fraction * 100)}%`;
    meterLine.fg = toneColor(p(), "dim");
    meterLine.visible = sameModeRun && state.run.total > 0;

    if (state.run.active && sameModeRun) {
      stepLineText.content = state.run.lastStep;
      stepLineText.fg = toneColor(p(), "dim");
      stepLineText.visible = true;
    } else if (sameModeRun && state.lastRunSummary) {
      stepLineText.content = state.lastRunSummary;
      stepLineText.fg = toneColor(p(), state.lastRunTone);
      stepLineText.visible = true;
    } else {
      stepLineText.visible = false;
    }
  }

  function logVisibleLines(): number {
    if (!logExpandedEffective()) return 0;
    const measured = Math.floor(logHost.height);
    if (measured > 0) return Math.max(1, measured);
    return logExpandedInnerHeight();
  }

  function scrollLog(delta: number): void {
    if (!logExpandedEffective()) return;
    const maxOffset = Math.max(0, state.logs.length - logVisibleLines());
    const next = Math.min(maxOffset, Math.max(0, state.logOffset + delta));
    if (next === state.logOffset) return;
    state.logOffset = next;
    renderLog();
    renderer.requestRender();
  }

  function renderLog(): void {
    const palette = p();
    const expanded = logExpandedEffective();
    const visible = logVisibleLines();
    state.logOffset = expanded
      ? Math.min(state.logOffset, Math.max(0, state.logs.length - visible))
      : 0;

    const stripWidth = Math.max(10, Math.floor(logStrip.width) || renderer.width - (renderer.width < 96 ? 14 : 16));
    logHeader.fg = toneColor(palette, state.focus === "log" ? "accent" : "dim");
    if (!expanded) {
      // The folded strip still reports: the header carries the latest entry.
      const last = state.logs[state.logs.length - 1] ?? "Ready.";
      logHeader.content = truncateEnd(`─ Log ─ ${last}`, stripWidth);
    } else {
      const label = state.logOffset > 0 ? `─ Log (+${state.logOffset}) ` : "─ Log ";
      logHeader.content = `${label}${"─".repeat(Math.max(1, stripWidth - label.length))}`;
    }

    const end = state.logs.length - state.logOffset;
    const slice = state.logs.slice(Math.max(0, end - visible), end);

    while (logLines.length > visible) {
      const line = logLines.pop()!;
      if (line.parent === logHost) logHost.remove(line);
    }
    while (logLines.length < visible) {
      const line = new TextRenderable(renderer, {
        content: "",
        height: 1,
        width: "100%",
        overflow: "hidden",
        wrapMode: "none",
      });
      logLines.push(line);
      logHost.add(line);
    }

    for (let i = 0; i < logLines.length; i += 1) {
      const node = logLines[i]!;
      const text = slice[i];
      if (text === undefined) {
        node.content = "";
        node.visible = false;
      } else {
        const tone: Tone = text.startsWith(SYM.ok)
          ? "ok"
          : text.startsWith(SYM.failed)
            ? "err"
            : text.startsWith(SYM.warning)
              ? "warn"
              : text.startsWith(SYM.running)
                ? "accent"
                : "dim";
        node.content = text;
        node.fg = toneColor(palette, tone);
        node.visible = true;
      }
    }
  }

  let parentBox: BoxRenderable | null = null;

  let rendering = false;
  function renderScreen(): void {
    if (rendering) return;
    rendering = true;
    try {
      relayout();
      renderFiles();
      renderQueue();
      renderOptions();
      renderLog();
      renderer.requestRender();
    } finally {
      rendering = false;
    }
  }

  let lastFilesW = -1;
  let lastQueueW = -1;
  let lastOptionsW = -1;
  let lastOptionsListH = -1;

  const screen: Screen = {
    id: mode,
    panes: ["files", "queue", "options", "log"],
    mount(hostBox: BoxRenderable): void {
      parentBox = hostBox;
      ctx.register("files", filesPane);
      ctx.register("queue", queuePane);
      ctx.register("options", optionsPane);
      // Register the header line, not the strip box: applyFocus assigns
      // borderColor to registered boxes, and on a BoxRenderable that turns the
      // border on, wrapping this borderless strip in a frame.
      ctx.register("log", logHeader);
      ctx.register("button:start", startButton);
      relayout();
      hostBox.add(root);
      root.add(contentRow);
      root.add(logStrip);
      contentRow.add(filesColumn);
      contentRow.add(optionsPane);
    },
    destroy(): void {
      lastFilesW = -1;
      lastQueueW = -1;
      lastOptionsW = -1;
      lastOptionsListH = -1;
      lastStyledOptionsListH = -1;
      filesView.dispose();
      queueView.dispose();
      optionsView.dispose();
      ctx.unregister("files");
      ctx.unregister("queue");
      ctx.unregister("options");
      ctx.unregister("log");
      ctx.unregister("button:start");
      if (filesColumn.parent === contentRow) contentRow.remove(filesColumn);
      if (optionsPane.parent === contentRow) contentRow.remove(optionsPane);
      if (contentRow.parent === root) root.remove(contentRow);
      if (logStrip.parent === root) root.remove(logStrip);
      if (parentBox && root.parent === parentBox) parentBox.remove(root);
    },
    render(): void {
      renderScreen();
    },
    onEnter(): void {
      if (!state.doctor.report && state.doctor.status !== "running") host.refreshDoctor();
    },
    onBlur(): void {
      state.filterMode = false;
      filesInput.blur();
    },
    commands(): Record<string, () => void> {
      const base = {
        ...filesPaneCommands(),
        ...queuePaneCommands(),
        ...optionsPaneCommands(),
        ...logPaneCommands(),
        ...layoutCommands(),
      };
      const focused = state.focus === "files"
        ? filesPaneCommands()
        : state.focus === "queue"
          ? queuePaneCommands()
          : state.focus === "log"
            ? logPaneCommands()
            : optionsPaneCommands();
      const all = { ...base, ...focused };
      if (state.filterMode) {
        all["list.up"] = () => {
          filesView.moveBy(-1);
          state.filesCursor = filesView.cursor;
        };
        all["list.down"] = () => {
          filesView.moveBy(1);
          state.filesCursor = filesView.cursor;
        };
        all["list.pageUp"] = () => {
          filesView.page(-1);
          state.filesCursor = filesView.cursor;
        };
        all["list.pageDown"] = () => {
          filesView.page(1);
          state.filesCursor = filesView.cursor;
        };
        all["app.nextPane"] = () => {
          exitFilterMode(true);
          host.focus("queue");
        };
        all["app.prevPane"] = () => {
          exitFilterMode(true);
          host.focus("rail");
        };
        all["app.escape"] = () => exitFilterMode(false);
      }
      return all;
    },
    rawKeysActive(): boolean {
      return state.filterMode && state.focus === "files";
    },
    badge(): { text: string; tone: Tone } | null {
      if (state.run.active && state.run.mode === mode) return { text: SYM.running, tone: "accent" };
      return null;
    },
  };

  // Re-measure text widths and border titles whenever pane sizes change.
  const refit = (): void => {
    if (rendering) return;
    const fw = Math.floor(filesPane.width);
    const qw = Math.floor(queuePane.width);
    const ow = Math.floor(optionsPane.width);
    const olh = Math.floor(optionsListHost.height);
    if (fw !== lastFilesW || qw !== lastQueueW || ow !== lastOptionsW || olh !== lastOptionsListH) {
      lastFilesW = fw;
      lastQueueW = qw;
      lastOptionsW = ow;
      lastOptionsListH = olh;
      renderScreen();
      return;
    }
    filesView.fit();
    queueView.fit();
    optionsView.fit();
    renderLog();
  };
  filesPane.onSizeChange = refit;
  queuePane.onSizeChange = refit;
  optionsPane.onSizeChange = refit;
  logStrip.onSizeChange = refit;
  const prevOptionsListResize = optionsListHost.onSizeChange;
  optionsListHost.onSizeChange = () => {
    prevOptionsListResize?.();
    refit();
  };

  return screen;
}
