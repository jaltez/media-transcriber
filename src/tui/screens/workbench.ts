import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  TextRenderable,
  StyledText,
  type TextChunk,
} from "@opentui/core";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { getBackend, listBackends, registerBuiltinBackends } from "../../backends/registry.js";
import { describeModelResolution } from "../../cli/model-status.js";
import { formatElapsed, meter, parseRunOutcome, parseProgressLine, describeProgressEvent, stepLine, settingsFromForms, buildTranscribeArgs, buildEnhanceArgs, type DfnAtten } from "../pure/args.js";
import { fuzzyFilter } from "../pure/fuzzy.js";
import { displayPath, displayName, formatBytes, isSupportedMediaPath, pendingTargets, resetForRerun, scanMediaFiles, unstagePath, type QueueItem } from "../pure/queue.js";
import { SYM, glyphFor, toneColor, type Tone } from "../theme.js";
import { ListView, makeButton, makePane, type Cell, type RowSpec } from "../widgets.js";
import type { Screen, ScreenHost } from "../app.js";

const DFN_ATTEN_VALUES = ["off", "6", "12", "20"] as const;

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
  /** Current raw value handed to the picker/input ("off" for unset). */
  raw(): string;
  apply(value: string): void;
  cycle(direction: 1 | -1): void;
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

  // --- Structure ---------------------------------------------------------------
  const root = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const filesColumn = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 3, minWidth: 28 });
  const filesPane = makePane(ctx, {
    id: "files",
    title: () => (state.filterMode && state.filter ? "Search results" : `Files  ${folderTail()}`),
    bottomTitle: () => filesBottomTitle(),
    onMouseDown: () => host.focus("files"),
    flexDirection: "column",
    flexGrow: 3,
    flexShrink: 1,
    minWidth: 28,
  });
  const queuePane = makePane(ctx, {
    id: "queue",
    title: () => "Queue",
    bottomTitle: () => queueBottomTitle(),
    onMouseDown: () => host.focus("queue"),
    flexDirection: "column",
    flexGrow: 2,
    flexShrink: 1,
    minWidth: 20,
  });
  const optionsPane = makePane(ctx, {
    id: "options",
    title: () => (isTranscribe ? "Transcribe options" : "Enhance options"),
    onMouseDown: () => host.focus("options"),
    flexDirection: "column",
    width: 42,
    flexShrink: 0,
  });

  const filesInputHost = new BoxRenderable(renderer, { flexDirection: "row", height: 1 });
  const filesInput = new InputRenderable(renderer, {
    placeholder: "Search this folder and its subfolders",
    textColor: toneColor(p(), "fg"),
    width: "100%",
    overflow: "hidden",
  });
  filesInputHost.add(filesInput);
  const filesListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  const queueListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });

  filesPane.add(filesInputHost);
  filesPane.add(filesListHost);
  queuePane.add(queueListHost);

  const optionsListHost = new BoxRenderable(renderer, { flexDirection: "column" });
  const readinessLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const modelLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const startButton = makeButton(ctx, {
    id: "button:start",
    label: () => (state.run.active ? `${SYM.stop}  Stop` : isTranscribe ? `${SYM.running}  Start transcription` : `${SYM.running}  Start enhancement`),
    look: () => {
      if (state.run.active && state.run.mode === mode) return "danger";
      return canStart() ? "primary" : "plain";
    },
    onPress: () => {
      if (state.run.active && state.run.mode === mode) stopRun();
      else void startRun(false);
    },
  });
  const infoLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const meterLine = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const stepLineText = new TextRenderable(renderer, { content: "", overflow: "hidden", wrapMode: "none" });
  const logPane = makePane(ctx, {
    id: "log",
    title: () => "Log",
    flexDirection: "column",
    flexGrow: 1,
  });
  const logHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  logPane.add(logHost);

  optionsPane.add(optionsListHost);
  optionsPane.add(readinessLine);
  optionsPane.add(modelLine);
  optionsPane.add(startButton);
  optionsPane.add(infoLine);
  optionsPane.add(meterLine);
  optionsPane.add(stepLineText);
  optionsPane.add(logPane);

  let layoutMode: "row" | "column" | null = null;
  function relayout(): void {
    const wide = renderer.width >= 150;
    const wanted: "row" | "column" = wide ? "row" : "column";
    if (layoutMode === wanted) return;
    layoutMode = wanted;
    filesColumn.remove(filesPane);
    filesColumn.remove(queuePane);
    if (wide) {
      filesColumn.flexDirection = "row";
      filesPane.height = "100%";
      queuePane.height = "100%";
      queuePane.minWidth = 24;
    } else {
      filesColumn.flexDirection = "column";
      filesPane.height = Math.max(4, Math.floor((renderer.height - 2) * 0.6));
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
  });
  const optionsView = new ListView(ctx, {
    id: "options",
    box: optionsListHost,
    visible: () => Math.min(12, Math.max(4, renderer.height - 13)),
    onActivate: (index, button) => activateOptionRow(index, button),
    onFocusRequest: () => host.focus("options"),
    onCursorChange: (index) => {
      state.optionsCursor = index;
      renderScreen();
    },
  });

  function folderTail(): string {
    const inner = Math.max(8, Math.floor(filesPane.width) - 10);
    return displayPath(state.cwd, Math.max(6, inner - 2));
  }

  function filesBottomTitle(): string {
    const staged = state.items.length;
    return `${state.filesCursor + 1}/${fileRows().length} · ${staged} added`;
  }

  function queueBottomTitle(): string {
    const item = state.items[Math.min(state.queueCursor, Math.max(0, state.items.length - 1))];
    if (item?.status === "failed" && item.error) return `${SYM.failed} ${item.error}`;
    const total = state.items.reduce((sum, candidate) => sum + candidate.sizeBytes, 0);
    return `${state.items.length} files · ${total > 0 ? formatBytes(total) : "0 B"}`;
  }

  interface FileRow {
    name: string;
    path: string;
    isDir: boolean;
    sizeBytes: number;
    stagedItem?: QueueItem;
  }

  function fileRows(): FileRow[] {
    if (state.filterMode && state.filter.length > 0) {
      const scanned = state.filterScan ?? [];
      return fuzzyFilter(state.filter, scanned, candidate => candidate)
        .slice(0, 200)
        .map(match => {
          try {
            return {
              name: match.item,
              path: match.item,
              isDir: statSync(match.item).isDirectory(),
              sizeBytes: fileSizeOf(match.item),
              stagedItem: state.items.find(item => item.path === match.item),
            };
          } catch {
            return { name: match.item, path: match.item, isDir: false, sizeBytes: 0, stagedItem: undefined };
          }
        });
    }
    return state.dirEntries.map(entry => ({
      name: entry.name,
      path: entry.path,
      isDir: entry.isDir,
      sizeBytes: entry.sizeBytes,
      stagedItem: state.items.find(item => item.path === entry.path),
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
    const inner = Math.max(10, Math.floor(filesPane.width) - 2);
    const nameWidth = Math.max(6, inner - 14);
    return fileRows().map(row => {
      const name = state.filterMode ? displayPath(row.name, nameWidth) : displayName(row.name, nameWidth);
      return {
        cells: [
          fileMarker(row),
          { text: row.isDir ? `${name}/` : name, tone: row.isDir ? "accent" : row.stagedItem ? "fg" : isSupportedMediaPath(row.path) ? "fg" : "dim" },
        ],
        right: row.isDir ? undefined : { text: formatBytes(row.sizeBytes).padStart(9) },
        activate: (button: 0 | 2) => activateFileRow(row, button),
      };
    });
  }

  function queueRowSpecs(): RowSpec[] {
    const inner = Math.max(10, Math.floor(queuePane.width) - 2);
    const pathWidth = Math.max(8, inner - 26);
    return state.items.map(item => {
      const glyph = glyphFor(item.status);
      return {
        cells: [
          { text: glyph.glyph, tone: glyph.tone },
          { text: displayPath(item.path, pathWidth), tone: "fg" },
          { text: formatBytes(item.sizeBytes).padStart(8), tone: "dim" },
          { text: outputsLabel(item), tone: "dim" },
        ],
        activate: (button: 0 | 2) => activateQueueRow(item, button),
      };
    });
  }

  function outputsLabel(item: QueueItem): string {
    const outputs = item.outputs ?? (item.output ? [item.output] : []);
    if (outputs.some(path => path.endsWith(".wav"))) return "wav";
    const hasTxt = outputs.some(path => path.endsWith(".txt"));
    const hasSrt = outputs.some(path => path.endsWith(".srt"));
    if (hasTxt && hasSrt) return "txt srt";
    if (hasTxt) return "txt";
    if (hasSrt) return "srt";
    return "";
  }

  // --- Option rows -----------------------------------------------------------------
  function warnIfRemoteWithoutConsent(isRemote: boolean, consented: boolean): void {
    if (isRemote && !consented) {
      host.toast("unise uploads audio to a remote service — turn on 'Allow upload' to consent", "warn");
    }
  }

  function writeForms(): void {
    host.updateSettings(draft => {
      const next = settingsFromForms(draft, state.transcribe, state.enhance);
      draft.transcribe = next.transcribe;
      draft.enhance = next.enhance;
      draft.enhanceOptions = next.enhanceOptions;
    });
  }

  function cycleOf(values: readonly string[], current: string): string {
    const index = values.indexOf(current);
    return values[(index + 1) % values.length] ?? values[0]!;
  }

  const transcribeRows: OptionRow[] = [
    {
      label: "Engine",
      kind: "cycle",
      values: () => listBackends(),
      visible: () => true,
      display: () => state.transcribe.backend,
      raw: () => state.transcribe.backend,
      apply: (value) => {
        state.transcribe.backend = value;
        const supported = getBackend(value)?.supportedModels() ?? [];
        if (!supported.includes(state.transcribe.model)) state.transcribe.model = "";
        writeForms();
      },
      cycle: (direction) => {
        const next = direction === 1 ? cycleOf(listBackends(), state.transcribe.backend) : cycleReverse(listBackends(), state.transcribe.backend);
        transcribeRows[0]!.apply(next);
      },
    },
    {
      label: "Model",
      kind: "cycle",
      values: () => ["", ...(getBackend(state.transcribe.backend)?.supportedModels() ?? [])],
      visible: () => true,
      display: () => state.transcribe.model === "" ? "(engine default)" : state.transcribe.model,
      raw: () => state.transcribe.model,
      apply: (value) => {
        state.transcribe.model = value;
        writeForms();
      },
      cycle: (direction) => {
        const values = ["", ...(getBackend(state.transcribe.backend)?.supportedModels() ?? [])];
        transcribeRows[1]!.apply(direction === 1 ? cycleOf(values, state.transcribe.model) : cycleReverse(values, state.transcribe.model));
      },
    },
    {
      label: "Language",
      kind: "text",
      placeholder: "auto",
      visible: () => state.transcribe.backend === "transcribe-cpp",
      display: () => state.transcribe.language === "" ? "auto" : state.transcribe.language,
      raw: () => state.transcribe.language,
      apply: (value) => {
        state.transcribe.language = value.toLowerCase();
        writeForms();
      },
      cycle: () => undefined,
    },
    {
      label: "Style",
      kind: "cycle",
      values: () => ["clean", "verbatim"],
      visible: () => state.transcribe.backend === "transcribe-cpp" && state.transcribe.model.startsWith("cohere"),
      display: () => state.transcribe.style,
      raw: () => state.transcribe.style,
      apply: (value) => {
        state.transcribe.style = value as "clean" | "verbatim";
        writeForms();
      },
      cycle: (direction) => {
        transcribeRows[3]!.apply(direction === 1 ? cycleOf(["clean", "verbatim"], state.transcribe.style) : cycleReverse(["clean", "verbatim"], state.transcribe.style));
      },
    },
    {
      label: "Output",
      kind: "text",
      placeholder: "(next to each file)",
      visible: () => true,
      display: () => state.transcribe.outputDir === "" ? "(next to each file)" : state.transcribe.outputDir,
      raw: () => state.transcribe.outputDir,
      apply: (value) => {
        state.transcribe.outputDir = value;
        writeForms();
      },
      cycle: () => undefined,
    },
    {
      label: "Formats",
      kind: "cycle",
      values: () => ["txt,srt", "txt", "srt"],
      visible: () => true,
      display: () => state.transcribe.formats,
      raw: () => state.transcribe.formats,
      apply: (value) => {
        state.transcribe.formats = value;
        writeForms();
      },
      cycle: (direction) => {
        transcribeRows[5]!.apply(direction === 1 ? cycleOf(["txt,srt", "txt", "srt"], state.transcribe.formats) : cycleReverse(["txt,srt", "txt", "srt"], state.transcribe.formats));
      },
    },
    {
      label: "Device",
      kind: "cycle",
      values: () => ["auto", "cuda", "cpu"],
      visible: () => true,
      display: () => state.transcribe.device,
      raw: () => state.transcribe.device,
      apply: (value) => {
        state.transcribe.device = value as typeof state.transcribe.device;
        writeForms();
      },
      cycle: (direction) => {
        transcribeRows[6]!.apply(direction === 1 ? cycleOf(["auto", "cuda", "cpu"], state.transcribe.device) : cycleReverse(["auto", "cuda", "cpu"], state.transcribe.device));
      },
    },
    {
      label: "Enhance",
      kind: "cycle",
      values: () => ["off", "basic", "deepfilternet", "unise"],
      visible: () => true,
      display: () => state.transcribe.enhancer,
      raw: () => state.transcribe.enhancer,
      apply: (value) => {
        state.transcribe.enhancer = value as typeof state.transcribe.enhancer;
        warnIfRemoteWithoutConsent(value === "unise", state.transcribe.allowUpload);
        writeForms();
      },
      cycle: (direction) => {
        transcribeRows[7]!.apply(direction === 1 ? cycleOf(["off", "basic", "deepfilternet", "unise"], state.transcribe.enhancer) : cycleReverse(["off", "basic", "deepfilternet", "unise"], state.transcribe.enhancer));
      },
    },
    {
      label: "Profile",
      kind: "cycle",
      values: () => ["asr", "master"],
      visible: () => state.transcribe.enhancer !== "none",
      display: () => state.transcribe.enhanceProfile,
      raw: () => state.transcribe.enhanceProfile,
      apply: (value) => {
        state.transcribe.enhanceProfile = value as "asr" | "master";
        writeForms();
      },
      cycle: (direction) => {
        transcribeRows[8]!.apply(direction === 1 ? cycleOf(["asr", "master"], state.transcribe.enhanceProfile) : cycleReverse(["asr", "master"], state.transcribe.enhanceProfile));
      },
    },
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
    {
      label: "DFN atten",
      kind: "cycle",
      values: () => DFN_ATTEN_VALUES,
      visible: () => state.transcribe.enhancer === "deepfilternet",
      display: () => state.transcribe.dfnAtten === "off" ? "off" : state.transcribe.dfnAtten,
      raw: () => state.transcribe.dfnAtten,
      apply: (value) => {
        state.transcribe.dfnAtten = value as DfnAtten;
        writeForms();
      },
      cycle: (direction) => {
        transcribeRows[12]!.apply(direction === 1 ? cycleOf(DFN_ATTEN_VALUES, state.transcribe.dfnAtten) : cycleReverse(DFN_ATTEN_VALUES, state.transcribe.dfnAtten));
      },
    },
    toggleRow("Allow upload", () => state.transcribe.enhancer === "unise", () => state.transcribe.allowUpload, (value) => {
      state.transcribe.allowUpload = value;
      writeForms();
    }),
  ];

  const enhanceRows: OptionRow[] = [
    {
      label: "Engine",
      kind: "cycle",
      values: () => ["basic", "deepfilternet", "unise"],
      visible: () => true,
      display: () => state.enhance.enhancer,
      raw: () => state.enhance.enhancer,
      apply: (value) => {
        state.enhance.enhancer = value as typeof state.enhance.enhancer;
        warnIfRemoteWithoutConsent(value === "unise", state.enhance.allowUpload);
        writeForms();
      },
      cycle: (direction) => {
        enhanceRows[0]!.apply(direction === 1 ? cycleOf(["basic", "deepfilternet", "unise"], state.enhance.enhancer) : cycleReverse(["basic", "deepfilternet", "unise"], state.enhance.enhancer));
      },
    },
    toggleRow("Allow upload", () => true, () => state.enhance.allowUpload, (value) => {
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
    {
      label: "DFN atten",
      kind: "cycle",
      values: () => DFN_ATTEN_VALUES,
      visible: () => state.enhance.enhancer === "deepfilternet",
      display: () => state.enhance.dfnAtten === "off" ? "off" : state.enhance.dfnAtten,
      raw: () => state.enhance.dfnAtten,
      apply: (value) => {
        state.enhance.dfnAtten = value as DfnAtten;
        writeForms();
      },
      cycle: (direction) => {
        enhanceRows[5]!.apply(direction === 1 ? cycleOf(DFN_ATTEN_VALUES, state.enhance.dfnAtten) : cycleReverse(DFN_ATTEN_VALUES, state.enhance.dfnAtten));
      },
    },
    {
      label: "Profile",
      kind: "cycle",
      values: () => ["asr", "master"],
      visible: () => true,
      display: () => state.enhance.profile,
      raw: () => state.enhance.profile,
      apply: (value) => {
        state.enhance.profile = value as "asr" | "master";
        writeForms();
      },
      cycle: (direction) => {
        enhanceRows[6]!.apply(direction === 1 ? cycleOf(["asr", "master"], state.enhance.profile) : cycleReverse(["asr", "master"], state.enhance.profile));
      },
    },
    {
      label: "Output",
      kind: "text",
      placeholder: "(next to each file)",
      visible: () => true,
      display: () => state.enhance.outputDir === "" ? "(next to each file)" : state.enhance.outputDir,
      raw: () => state.enhance.outputDir,
      apply: (value) => {
        state.enhance.outputDir = value;
        writeForms();
      },
      cycle: () => undefined,
    },
    toggleRow("Report", () => true, () => state.enhance.report, (value) => {
      state.enhance.report = value;
      writeForms();
    }),
  ];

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

  function cycleReverse(values: readonly string[], current: string): string {
    const index = values.indexOf(current);
    return values[(index - 1 + values.length) % values.length] ?? values[0]!;
  }

  function visibleOptionRows(): OptionRow[] {
    return (isTranscribe ? transcribeRows : enhanceRows).filter(row => row.visible());
  }

  function optionRowSpecs(): RowSpec[] {
    const inner = Math.max(20, Math.floor(optionsPane.width) - 2);
    const valueWidth = Math.min(20, Math.max(6, inner - 17));
    return visibleOptionRows().map((row, index) => {
      if (row.kind === "toggle") {
        return {
          cells: [
            { text: row.label.padEnd(13), tone: "fg" as const },
            { text: row.display(), tone: row.raw() === "on" ? ("ok" as const) : ("dim" as const) },
          ],
          activate: () => {
            row.cycle(1);
          },
          marker: state.optionsCursor === index ? undefined : undefined,
        };
      }
      if (row.kind === "text") {
        return {
          cells: [
            { text: row.label.padEnd(13), tone: "fg" as const },
            { text: row.display(), tone: row.raw() === "" ? "dim" as const : "fg" as const },
          ],
          activate: () => openTextInput(row),
        };
      }
      const value = row.display().slice(0, valueWidth).padEnd(valueWidth);
      const zoneStart = 13;
      return {
        cells: [
          { text: row.label.padEnd(13), tone: "fg" as const },
          { text: `${SYM.cyclePrev} `, tone: "dim" as const },
          { text: value, tone: "fg" as const },
          { text: ` ${SYM.cycleNext}`, tone: "dim" as const },
        ],
        zones: [
          { x: zoneStart, width: 2, activate: () => row.cycle(-1) },
          { x: zoneStart + 2 + valueWidth, width: 2, activate: () => row.cycle(1) },
        ],
        activate: () => openPicker(row),
      };
    });
  }

  function openPicker(row: OptionRow): void {
    const values = row.kind === "cycle" ? row.values?.() ?? [] : [];
    const options = values.map(value => ({
      label: value === "" ? "(engine default)" : value,
      value,
    }));
    host.openOverlay({
      kind: "picker",
      title: row.label,
      options,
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
        if (value === "") {
          row.apply("");
        } else if (row.label === "Language" && !/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(value)) {
          host.toast("Not a valid value for Language", "warn");
        } else {
          row.apply(value);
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
    return !state.run.active && pendingTargets(state.items).length > 0;
  }

  function readinessChunks(): TextChunk[] {
    const palette = p();
    const chunks: TextChunk[] = [];
    const push = (text: string, tone: Tone): void => {
      chunks.push({ __isChunk: true, text, fg: toneColor(palette, tone) });
    };
    const engine = isTranscribe ? state.transcribe.backend : null;
    const report = state.doctor.report;
    if (state.doctor.status !== "done" || !report) {
      push("… checking this machine", "dim");
      return chunks;
    }
    if (engine) {
      const backend = report.backends.find(candidate => candidate.name === engine);
      if (!backend) {
        push(`${SYM.failed} ${engine} not reported · fix in Setup`, "err");
      } else if (backend.available) {
        push(`${SYM.ok} ${backend.displayName} · ${backend.version ?? "ready"}${backend.source ? ` · ${backend.source}` : ""}`, "ok");
      } else {
        push(`${SYM.failed} ${backend.error ?? "unavailable"} · fix in Setup`, "err");
      }
    } else {
      const enhancer = report.enhancers.find(candidate => candidate.name === state.enhance.enhancer);
      if (enhancer?.available) {
        push(`${SYM.ok} ${enhancer.displayName} · ${enhancer.version ?? "ready"}${enhancer.source ? ` · ${enhancer.source}` : ""}`, "ok");
      } else {
        push(`${SYM.failed} ${enhancer?.error ?? "unavailable"} · fix in Setup`, "err");
      }
    }
    return chunks;
  }

  function modelLineText(): { text: string; tone: Tone } | null {
    if (!isTranscribe || state.transcribe.backend !== "transcribe-cpp") return null;
    const backend = state.doctor.report?.backends.find(candidate => candidate.name === "transcribe-cpp");
    const modelId = state.transcribe.model !== "" ? state.transcribe.model : backend?.defaultModel ?? "";
    const model = backend?.models?.find(candidate => candidate.model.id === modelId);
    if (!backend || !model) return null;
    return { text: describeModelResolution(model), tone: model.status === "error" ? "err" : "dim" };
  }

  function infoText(): { text: string; tone: Tone } {
    const run = state.run;
    if (run.active && run.mode === mode) {
      return { text: `${run.done} of ${run.total} files · ${formatElapsed((Date.now() - run.startedAt) / 1000)}`, tone: "dim" };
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
  function fileSizeOf(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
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
      if (button === 2) void stageFolder(row.path);
      else void host.loadDir(row.path);
      return;
    }
    if (button === 2) {
      if (row.stagedItem && row.stagedItem.status !== "running") {
        state.items = unstagePath(state.items, row.path);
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
    if (added > 0) host.toast(`+1 added: ${row.name}`, "ok");
  }

  function activateQueueRow(item: QueueItem | undefined, button: 0 | 2): void {
    if (!item || button === 2) return;
    if (item.status === "running") {
      host.toast("still running — waits for the run to finish", "warn");
      return;
    }
    state.items = unstagePath(state.items, item.path);
    state.queueCursor = Math.min(state.queueCursor, Math.max(0, state.items.length - 1));
    renderScreen();
  }

  async function showViewerFor(item: QueueItem): Promise<void> {
    const { readFile } = await import("node:fs/promises");
    if (item.status === "done") {
      const candidates = item.outputs ?? (item.output ? [item.output] : []);
      const first = candidates.find(path => existsSync(path));
      if (first) {
        const text = first.endsWith(".wav")
          ? "Enhanced audio written:\n" + first
          : await readFile(first, "utf-8").catch(() => "(unreadable output)");
        host.openOverlay({ kind: "viewer", title: basename(first), text, path: first });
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
  let runCancelled = false;

  function stopRun(): void {
    runCancelled = true;
    host.cancelJob();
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

    runCancelled = false;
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
    state.lastRunSummary = "";
    let ok = 0;
    let failed = 0;
    let cancelled = 0;

    for (const target of targets) {
      if (runCancelled) break;
      const masterIndex = state.items.findIndex(item => item.path === target);
      if (masterIndex === -1) continue;
      state.items[masterIndex]!.status = "running";
      state.run.lastStep = "";
      state.run.fileFraction = 0;
      const args = isTranscribe
        ? buildTranscribeArgs(state.transcribe, target)
        : buildEnhanceArgs(state.enhance, target);
      const label = `${isTranscribe ? "Transcribing" : "Enhancing"} ${basename(target)}`;
      const proc = host.startJob("run", label, args, (line) => {
        const event = parseProgressLine(line);
        if (!event) return;
        const described = describeProgressEvent(event);
        if (described) host.pushLog(described);
        const step = stepLine(event);
        if (step) state.run.lastStep = step;
        if (event.event === "step_progress" && event.total > 0) {
          state.run.fileFraction = event.current / event.total;
        }
      });
      if (!proc) break;
      const result = await proc.result;
      const item = state.items[masterIndex]!;
      if (runCancelled) {
        state.items[masterIndex] = { ...item, status: "failed", error: "cancelled" };
        cancelled += 1;
        state.run.done += 1;
        break;
      }
      const outcome = parseRunOutcome(result.stdout);
      if (result.code === 0 && outcome.success) {
        state.items[masterIndex] = {
          ...item,
          status: "done",
          output: outcome.output,
          outputs: outcome.outputs,
          reportPath: outcome.reportPath,
          error: undefined,
        };
        ok += 1;
      } else {
        state.items[masterIndex] = {
          ...item,
          status: "failed",
          error: outcome.error ?? `exit ${result.code ?? "?"}`,
        };
        failed += 1;
      }
      state.run.done += 1;
      state.run.fileFraction = 0;
      renderScreen();
    }

    const run = state.run;
    state.run = { ...run, active: false, fileFraction: 0, lastStep: "" };
    const summaryParts = [`${ok} ok`];
    if (failed > 0) summaryParts.push(`${failed} failed`);
    if (cancelled > 0) summaryParts.push(`${cancelled} cancelled`);
    state.lastRunSummary = `Run done: ${summaryParts.join(" · ")}`;
    state.lastRunTone = failed + cancelled > 0 ? "warn" : "ok";
    renderScreen();
    host.toast(`Run done: ${summaryParts.join(" · ")}`, state.lastRunTone);
    // Desktop notification (most terminals ignore it; that is fine).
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
      "list.up": () => {
        filesView.moveBy(-1);
        state.filesCursor = filesView.cursor;
      },
      "list.down": () => {
        filesView.moveBy(1);
        state.filesCursor = filesView.cursor;
      },
      "list.pageUp": () => {
        filesView.page(-1);
        state.filesCursor = filesView.cursor;
      },
      "list.pageDown": () => {
        filesView.page(1);
        state.filesCursor = filesView.cursor;
      },
      "list.home": () => {
        filesView.home();
        state.filesCursor = filesView.cursor;
      },
      "list.end": () => {
        filesView.end();
        state.filesCursor = filesView.cursor;
      },
      "files.open": () => {
        if (state.filterMode) {
          exitFilterMode(true);
          return;
        }
        const row = cursorItem();
        if (row?.isDir) void host.loadDir(row.path);
        else if (row && !row.stagedItem && isSupportedMediaPath(row.path)) {
          host.stagePaths([row.path]);
          host.toast(`+1 added: ${row.name}`, "ok");
        } else if (row && !row.stagedItem) {
          host.toast("Unsupported format (audio and video only)", "warn");
        }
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
            renderScreen();
          }
        } else if (!isSupportedMediaPath(row.path)) {
          host.toast("Unsupported format (audio and video only)", "warn");
        } else {
          host.stagePaths([row.path]);
          host.toast(`+1 added: ${row.name}`, "ok");
        }
      },
      "files.stageAll": () => {
        const mediaRows = state.dirEntries.filter(entry => !entry.isDir && entry.supported);
        const stagedPaths = new Set(state.items.map(item => item.path));
        const allStaged = mediaRows.every(entry => stagedPaths.has(entry.path));
        if (allStaged) {
          for (const entry of mediaRows) state.items = unstagePath(state.items, entry.path);
          renderScreen();
          host.toast(`cleared this folder`, "dim");
        } else {
          const added = host.stagePaths(mediaRows.map(entry => entry.path));
          host.toast(`+${added} added`, "ok");
        }
      },
      "files.showAll": () => {
        state.showAllFiles = !state.showAllFiles;
        void host.loadDir(state.cwd);
      },
      "files.search": () => {
        state.filterMode = true;
        filesInput.focus();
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
            const target = resolve(state.cwd, value.trim() || ".");
            if (!existsSync(target)) {
              host.toast(`No such path: ${target}`, "err");
            } else if (statSync(target).isDirectory()) {
              void host.loadDir(target);
            } else {
              host.stagePaths([target]);
              host.toast(`+1 added: ${basename(target)}`, "ok");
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
    }
    filesInput.blur();
    state.filesCursor = 0;
    renderScreen();
  }

  function queuePaneCommands(): Record<string, () => void> {
    const cursorItem = () => state.items[Math.min(state.queueCursor, Math.max(0, state.items.length - 1))];
    const move = (delta: number): void => {
      queueView.moveBy(delta);
      state.queueCursor = queueView.cursor;
    };
    return {
      "list.up": () => move(-1),
      "list.down": () => move(1),
      "list.pageUp": () => {
        queueView.page(-1);
        state.queueCursor = queueView.cursor;
      },
      "list.pageDown": () => {
        queueView.page(1);
        state.queueCursor = queueView.cursor;
      },
      "list.home": () => {
        queueView.home();
        state.queueCursor = queueView.cursor;
      },
      "list.end": () => {
        queueView.end();
        state.queueCursor = queueView.cursor;
      },
      "queue.remove": () => {
        const item = cursorItem();
        if (!item) return;
        if (item.status === "running") {
          host.toast("still running — waits for the run to finish", "warn");
          return;
        }
        state.items = unstagePath(state.items, item.path);
        state.queueCursor = Math.min(state.queueCursor, Math.max(0, state.items.length - 1));
        renderScreen();
        host.toast(`Removed ${basename(item.path)}`, "dim");
      },
      "queue.clearFinished": () => {
        const removable = state.items.filter(item => item.status !== "running" && item.status !== "failed" && item.status !== "pending");
        if (removable.length === 0) {
          host.toast("Nothing to remove", "dim");
          return;
        }
        const keep = state.items.filter(item => item.status === "running" || item.status === "failed" || item.status === "pending");
        state.items = keep;
        state.queueCursor = 0;
        renderScreen();
        host.toast(`Removed ${removable.length} finished files`, "dim");
      },
      "queue.openOutput": () => openOutput(cursorItem()),
      "queue.view": () => void showViewerFor(cursorItem()),
    };
  }

  function optionsPaneCommands(): Record<string, () => void> {
    const move = (delta: number): void => {
      optionsView.moveBy(delta);
      state.optionsCursor = optionsView.cursor;
    };
    const rows = () => visibleOptionRows();
    return {
      "list.up": () => move(-1),
      "list.down": () => move(1),
      "list.pageUp": () => {
        optionsView.page(-1);
        state.optionsCursor = optionsView.cursor;
      },
      "list.pageDown": () => {
        optionsView.page(1);
        state.optionsCursor = optionsView.cursor;
      },
      "list.home": () => {
        optionsView.home();
        state.optionsCursor = optionsView.cursor;
      },
      "list.end": () => {
        optionsView.end();
        state.optionsCursor = optionsView.cursor;
      },
      "options.previous": () => {
        rows()[state.optionsCursor]?.cycle(-1);
      },
      "options.next": () => {
        rows()[state.optionsCursor]?.cycle(1);
      },
      "options.edit": () => {
        const row = rows()[state.optionsCursor];
        if (!row) return;
        if (row.kind === "toggle") row.cycle(1);
        else if (row.kind === "text") openTextInput(row);
        else openPicker(row);
      },
      "run.start": () => {
        void startRun(false);
      },
      "run.rerunAll": () => {
        void startRun(true);
      },
      "run.cancel": () => {
        if (state.run.active && state.run.mode === mode) stopRun();
      },
      "queue.openOutput": () => openOutput(state.items[Math.min(state.queueCursor, Math.max(0, state.items.length - 1))]),
      "queue.view": () => void showViewerFor(state.items[Math.min(state.queueCursor, Math.max(0, state.items.length - 1))]),
      "app.escape": () => {
        if (state.filterMode) exitFilterMode(false);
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
    filesPane.title = state.filterMode && state.filter ? "Search results" : `Files  ${folderTail()}`;
    filesPane.bottomTitle = filesBottomTitle();
    const rows = fileRowSpecs();
    filesView.setRows(rows);
    filesView.setCursor(state.filesCursor);
  }

  function renderQueue(): void {
    queuePane.title = "Queue";
    queuePane.bottomTitle = queueBottomTitle();
    queueView.setRows(queueRowSpecs());
    queueView.setCursor(state.queueCursor);
  }

  function renderOptions(): void {
    const rows = optionRowSpecs();
    optionsView.setRows(rows);
    optionsView.setCursor(state.optionsCursor);

    readinessLine.content = new StyledText(readinessChunks());
    const modelInfo = modelLineText();
    modelLine.content = modelInfo ? `  ${modelInfo.text}` : "";
    modelLine.fg = toneColor(p(), modelInfo?.tone ?? "dim");
    modelLine.visible = modelInfo !== null;
    startButton.update();

    const info = infoText();
    infoLine.content = info.text;
    infoLine.fg = toneColor(p(), info.tone);

    const fraction = runFraction();
    meterLine.content = `${meter(fraction, 20)} ${Math.round(fraction * 100)}%`;
    meterLine.fg = toneColor(p(), "dim");
    meterLine.visible = state.run.total > 0;

    if (state.run.active && state.run.mode === mode) {
      stepLineText.content = state.run.lastStep;
      stepLineText.fg = toneColor(p(), "dim");
      stepLineText.visible = true;
    } else if (state.lastRunSummary) {
      stepLineText.content = state.lastRunSummary;
      stepLineText.fg = toneColor(p(), state.lastRunTone);
      stepLineText.visible = true;
    } else {
      stepLineText.visible = false;
    }

    renderLog();
  }

  function renderLog(): void {
    for (const child of [...logHost.getChildren()]) logHost.remove(child);
    const visible = Math.max(3, renderer.height - Math.min(12, Math.max(4, renderer.height - 13)) - 16);
    state.logOffset = Math.min(state.logOffset, Math.max(0, state.logs.length - visible));
    const end = state.logs.length - state.logOffset;
    const slice = state.logs.slice(Math.max(0, end - visible), end);
    const palette = p();
    for (const line of slice) {
      const tone: Tone = line.startsWith("✓") ? "ok" : line.startsWith("✗") ? "err" : line.startsWith("▶") ? "accent" : "dim";
      const text = new TextRenderable(renderer, {
        content: line,
        fg: toneColor(palette, tone),
        height: 1,
        overflow: "hidden",
      });
      logHost.add(text);
    }
  }

  logPane.onMouseScroll = (event) => {
    const scroll = event.scroll;
    if (!scroll) return;
    const step = Math.max(1, scroll.delta);
    if (scroll.direction === "up") state.logOffset = Math.min(400, state.logOffset + step);
    else state.logOffset = Math.max(0, state.logOffset - step);
    renderLog();
    renderer.requestRender();
  };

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
      renderer.requestRender();
    } finally {
      rendering = false;
    }
  }

  const screen: Screen = {
    id: mode,
    panes: ["files", "queue", "options"],
    mount(hostBox: BoxRenderable): void {
      parentBox = hostBox;
      // Registered at mount so the mounted screen owns the shared ids.
      ctx.register("files", filesPane);
      ctx.register("queue", queuePane);
      ctx.register("options", optionsPane);
      ctx.register("log", logPane);
      ctx.register("button:start", startButton);
      relayout();
      hostBox.add(root);
      root.add(filesColumn);
      root.add(optionsPane);
    },
    destroy(): void {
      root.remove(filesColumn);
      root.remove(optionsPane);
      if (parentBox) parentBox.remove(root);
    },
    render(): void {
      renderScreen();
    },
    onEnter(): void {
      if (!state.doctor.report && state.doctor.status !== "running") host.refreshDoctor();
    },
    commands(): Record<string, () => void> {
      const base = { ...filesPaneCommands(), ...queuePaneCommands(), ...optionsPaneCommands() };
      const focused = state.focus === "files"
        ? filesPaneCommands()
        : state.focus === "queue"
          ? queuePaneCommands()
          : optionsPaneCommands();
      const all = { ...base, ...focused };
      if (state.filterMode) {
        all["app.nextPane"] = () => {
          exitFilterMode(true);
          host.focus("queue");
        };
        all["app.escape"] = () => exitFilterMode(false);
        all["files.open"] = () => exitFilterMode(true);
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

  // Keep list row counts correct when the panes resize.
  const refit = (): void => {
    filesView.fit();
    queueView.fit();
    optionsView.fit();
  };
  filesPane.onSizeChange = refit;
  queuePane.onSizeChange = refit;
  optionsPane.onSizeChange = refit;

  return screen;
}
