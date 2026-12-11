import { BoxRenderable, TextRenderable } from "@opentui/core";
import {
  buildSetupInstallArgs,
  buildSetupPlanArgs,
  parseSetupInstallEvent,
  parseSetupPlan,
  type InstallChoiceJson,
  type SetupPlanJson,
} from "../pure/reports.js";
import { BACKEND_IDS, type BackendId } from "../../types/index.js";
import { truncateEnd } from "../pure/args.js";
import { SYM, toneColor, type Tone } from "../theme.js";
import { fitBorderTitle, ListView, makePane, navCommands, type RowSpec } from "../widgets.js";
import type { Screen, ScreenHost } from "../app.js";
/**
 * The Setup screen: what is installed on this machine, what is missing, and
 * the install options for the missing pieces. Installs run as child CLI
 * calls (`setup <target> --install <id> --json`) with their output streamed
 * into the log; sudo options are only ever offered as copyable commands.
 */
function isBackendId(value: string): value is BackendId {
  return (BACKEND_IDS as readonly string[]).includes(value);
}

type Selection =
  | { kind: "dependency"; name: "ffmpeg" | "ffprobe" }
  | { kind: "backend"; name: string }
  | { kind: "enhancer"; name: string };
function firstLine(text?: string): string {
  if (!text) return "";
  return text.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? "";
}

function lastNonEmpty(lines: readonly string[]): string {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const words = rawLine.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let current = "";
    for (const word of words) {
      if (current.length === 0) {
        current = word;
      } else if (current.length + 1 + word.length <= width) {
        current += ` ${word}`;
      } else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

function dedupedOptions(plan: SetupPlanJson): InstallChoiceJson[] {
  const seen = new Set<string>();
  const out: InstallChoiceJson[] = [];
  for (const option of [...plan.ffmpeg.options, ...plan.tool.options]) {
    const key = `${option.id}\0${option.display}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(option);
  }
  return out;
}

function dedupedManualCommands(plan: SetupPlanJson): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const command of [...plan.ffmpeg.manualCommands, ...plan.tool.manualCommands]) {
    if (seen.has(command)) continue;
    seen.add(command);
    out.push(command);
  }
  return out;
}

function planNotes(plan: SetupPlanJson): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const raw = [
    ...(plan.tool.info ?? []),
    ...(plan.tool.note ? [plan.tool.note] : []),
    ...(plan.ffmpeg.info ?? []),
    ...(plan.ffmpeg.note ? [plan.ffmpeg.note] : []),
  ];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createSetupScreen(host: ScreenHost): Screen {
  const { state, ctx } = host;
  const renderer = ctx.renderer;
  const p = () => ctx.palette();

  function paneWidths(): { listW: number; actionsW: number } {
    const railW = renderer.width < 96 ? 14 : 16;
    const avail = Math.max(50, renderer.width - railW);
    const actionsW = avail >= 84 ? 42 : Math.min(40, Math.max(30, Math.floor(avail * 0.46)));
    const listW = Math.max(24, avail - actionsW);
    return { listW, actionsW };
  }

  let suppressListFocus = false;
  const root = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const listPane = makePane(ctx, {
    id: "list",
    title: () => fitBorderTitle("This machine", paneWidths().listW),
    bottomTitle: () => fitBorderTitle(listBottomTitle(), paneWidths().listW),
    onMouseDown: () => {
      if (suppressListFocus) {
        suppressListFocus = false;
        return;
      }
      host.focus("list");
    },
    flexDirection: "column",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 24,
  });
  const listHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  listPane.add(listHost);

  const actionsPane = makePane(ctx, {
    id: "actions",
    title: () => fitBorderTitle(actionsPaneTitle(), paneWidths().actionsW),
    onMouseDown: () => host.focus("actions"),
    flexDirection: "column",
    width: 42,
    flexShrink: 0,
    minWidth: 30,
  });
  const infoHost = new BoxRenderable(renderer, { flexDirection: "column", flexShrink: 0 });
  const actionsListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  actionsPane.add(infoHost);
  actionsPane.add(actionsListHost);

  const INFO_ROWS = 8;
  const infoLines: TextRenderable[] = [];
  for (let i = 0; i < INFO_ROWS; i += 1) {
    const line = new TextRenderable(renderer, { content: "", height: 1, overflow: "hidden", wrapMode: "none" });
    infoLines.push(line);
    infoHost.add(line);
  }

  let listCursor = 0;
  let actionsCursor = 0;
  let verifyingInstall = false;

  function targetForSelection(selection = selectedSelection()): string {
    if (!selection) return "";
    return selection.kind === "dependency" ? "ffmpeg" : selection.name;
  }

  function isInstalling(): boolean {
    return state.job?.kind === "install" && state.install.status === "loading";
  }

  function syncPlanWithSelection(): void {
    if (isInstalling()) return;
    const currentTarget = targetForSelection();
    if (state.install.target && state.install.target !== currentTarget) {
      state.install = { target: "", plan: null, status: "idle", log: [] };
      actionsCursor = 0;
    }
  }

  function clearInstallPlan(): void {
    state.install = { target: "", plan: null, status: "idle", log: [] };
    actionsCursor = 0;
    host.focus("list");
    render();
  }

  function handleEscape(): void {
    if (state.install.plan !== null && !isInstalling()) {
      clearInstallPlan();
      return;
    }
    if (state.focus !== "list") {
      host.focus("list");
    }
  }

  function openSelected(): void {
    const selection = selectedSelection();
    if (!selection) return;
    if (!isInstallTargetAvailable()) {
      const target = targetForSelection(selection);
      if (state.install.plan && state.install.target === target) {
        host.focus("actions");
      } else if (target) {
        void loadPlan(target);
      }
    } else {
      host.focus("actions");
    }
  }

  const listView = new ListView(ctx, {
    id: "setup-list",
    box: listHost,
    visible: () => Math.max(3, renderer.height - 4),
    onActivate: (index) => {
      listCursor = index;
      syncPlanWithSelection();
      openSelected();
      if (state.focus === "actions") {
        suppressListFocus = true;
        queueMicrotask(() => { suppressListFocus = false; });
      }
    },
    onFocusRequest: () => {
      if (!suppressListFocus) host.focus("list");
    },
    onCursorChange: (index) => {
      listCursor = index;
      syncPlanWithSelection();
      render();
    },
  });
  const actionsView = new ListView(ctx, {
    id: "setup-actions",
    box: actionsListHost,
    visible: () => Math.max(2, Math.floor(actionsListHost.height)),
    onActivate: (index) => runAction(index),
    onFocusRequest: () => host.focus("actions"),
    onCursorChange: (index) => {
      actionsCursor = index;
      renderInfo();
      renderer.requestRender();
    },
  });

  listPane.onSizeChange = () => {
    listView.fit();
    actionsView.fit();
  };
  actionsPane.onSizeChange = () => {
    listView.fit();
    actionsView.fit();
  };

  // --- Machine rows ----------------------------------------------------------------------
  interface MachineRow {
    skip?: boolean;
    name?: string;
    selection?: Selection;
    glyph?: string;
    glyphTone?: Tone;
    detail?: string;
    detailTone?: Tone;
    defaultMark?: boolean;
  }

  function machineRows(): MachineRow[] {
    const report = state.doctor.report;
    if (state.doctor.status === "running" && !report) {
      return [{ skip: true, name: "… Checking this machine" }];
    }
    if (state.doctor.status === "error" && !report) {
      return [{ skip: true, name: `${SYM.failed} Readiness check failed: ${state.doctor.error ?? "unknown"}` }];
    }
    if (!report) return [{ skip: true, name: "… Checking this machine" }];

    const rows: MachineRow[] = [
      { skip: true, name: "Dependencies" },
      {
        name: "ffmpeg",
        selection: { kind: "dependency", name: "ffmpeg" },
        glyph: report.dependencies.ffmpeg.available ? SYM.ok : SYM.failed,
        glyphTone: report.dependencies.ffmpeg.available ? "ok" : "err",
        detail: report.dependencies.ffmpeg.available
          ? report.dependencies.ffmpeg.version ?? "available"
          : report.dependencies.ffmpeg.error ?? "not found",
        detailTone: report.dependencies.ffmpeg.available ? "dim" : "err",
      },
      {
        name: "ffprobe",
        selection: { kind: "dependency", name: "ffprobe" },
        glyph: report.dependencies.ffprobe.available ? SYM.ok : SYM.failed,
        glyphTone: report.dependencies.ffprobe.available ? "ok" : "err",
        detail: report.dependencies.ffprobe.available
          ? report.dependencies.ffprobe.version ?? "available"
          : report.dependencies.ffprobe.error ?? "not found",
        detailTone: report.dependencies.ffprobe.available ? "dim" : "err",
      },
      { skip: true, name: "Engines" },
    ];
    for (const backend of report.backends) {
      rows.push({
        name: backend.displayName,
        selection: { kind: "backend", name: backend.name },
        glyph: backend.available ? SYM.ok : SYM.failed,
        glyphTone: backend.available ? "ok" : "err",
        detail: backend.available
          ? [backend.version, backend.source].filter(Boolean).join(" · ")
          : backend.error ?? "unavailable",
        detailTone: backend.available ? "dim" : "err",
        defaultMark: state.settings.transcribe.backend === backend.name,
      });
    }
    rows.push({ skip: true, name: "Audio enhancement" });
    for (const enhancer of report.enhancers) {
      rows.push({
        name: `${enhancer.displayName}${enhancer.experimental ? " (experimental)" : ""}`,
        selection: { kind: "enhancer", name: enhancer.name },
        glyph: enhancer.available ? SYM.ok : enhancer.requiresUpload ? SYM.pending : SYM.failed,
        glyphTone: enhancer.available ? "ok" : enhancer.requiresUpload ? "dim" : "err",
        detail: enhancer.requiresUpload
          ? "remote · uploads audio"
          : enhancer.available
            ? [enhancer.version, enhancer.source].filter(Boolean).join(" · ")
            : enhancer.error ?? "unavailable",
        detailTone: enhancer.requiresUpload ? "dim" : enhancer.available ? "dim" : "err",
      });
    }
    return rows;
  }

  function selectedSelection(): Selection | undefined {
    const rows = machineRows();
    const row = rows[Math.min(listCursor, Math.max(0, rows.length - 1))];
    return row?.selection;
  }

  function selectionName(): string {
    const selection = selectedSelection();
    if (!selection) return "This machine";
    if (selection.kind === "dependency") return selection.name;
    const report = state.doctor.report;
    if (selection.kind === "backend") {
      return report?.backends.find(candidate => candidate.name === selection.name)?.displayName ?? selection.name;
    }
    return report?.enhancers.find(candidate => candidate.name === selection.name)?.displayName ?? selection.name;
  }

  function actionsPaneTitle(): string {
    if (state.install.plan) {
      return `Install ${state.install.plan.target.displayName || state.install.target}`;
    }
    if (state.install.status === "loading" && state.install.target) {
      return `Install ${state.install.target}`;
    }
    return selectionName();
  }

  function applySetupTarget(): void {
    const target = state.setupTarget;
    if (!target || !state.doctor.report) return;
    const rows = machineRows();
    const index = rows.findIndex(row => row.selection?.name === target);
    if (index >= 0) {
      listCursor = index;
      syncPlanWithSelection();
    }
    state.setupTarget = undefined;
  }

  function listRowSpecs(): RowSpec[] {
    const { listW } = paneWidths();
    const nameW = Math.min(24, Math.max(14, Math.floor(listW * 0.45)));
    return machineRows().map(row => {
      if (row.skip) {
        return { skip: true, cells: [{ text: row.name ?? "", tone: "dim", bold: true }] };
      }
      const cells = [
        { text: row.glyph ?? " ", tone: (row.glyphTone ?? "dim") as Tone },
        { text: truncateEnd(row.name ?? "", nameW).padEnd(nameW), tone: "fg" as const },
        { text: row.detail ?? "", tone: (row.detailTone ?? "dim") as Tone },
      ];
      return {
        cells,
        right: row.defaultMark ? { text: `${SYM.on} default`, tone: "accent" } : undefined,
      };
    });
  }

  function listBottomTitle(): string {
    if (state.doctor.status === "running") return "checking…";
    if (state.doctor.checkedAt > 0) {
      return `checked ${new Date(state.doctor.checkedAt).toLocaleTimeString()} · r checks again`;
    }
    return "checking…";
  }

  // --- Actions pane ------------------------------------------------------------------------
  function selectedBackendRow() {
    const selection = selectedSelection();
    if (selection?.kind !== "backend") return undefined;
    return state.doctor.report?.backends.find(candidate => candidate.name === selection.name);
  }

  function selectedEnhancerRow() {
    const selection = selectedSelection();
    if (selection?.kind !== "enhancer") return undefined;
    return state.doctor.report?.enhancers.find(candidate => candidate.name === selection.name);
  }

  function isInstallTargetAvailable(): boolean {
    const selection = selectedSelection();
    if (!selection) return true;
    if (selection.kind === "dependency") {
      const dependencies = state.doctor.report?.dependencies;
      if (!dependencies) return true;
      return selection.name === "ffmpeg" ? dependencies.ffmpeg.available : dependencies.ffprobe.available;
    }
    if (selection.kind === "backend") {
      return selectedBackendRow()?.available ?? true;
    }
    return selectedEnhancerRow()?.available ?? true;
  }

  function detailForSelection(): Array<{ text: string; tone: Tone }> {
    const selection = selectedSelection();
    if (!selection) return [];
    const lines: Array<{ text: string; tone: Tone }> = [];
    if (selection.kind === "dependency") {
      const status = selection.name === "ffmpeg"
        ? state.doctor.report?.dependencies.ffmpeg
        : state.doctor.report?.dependencies.ffprobe;
      if (!status) return [];
      lines.push({ text: status.available ? `${SYM.ok} available${status.version ? ` · ${status.version}` : ""}` : `${SYM.failed} ${status.error ?? "not found"}`, tone: status.available ? "ok" : "err" });
      if (!status.available && status.installHint) lines.push({ text: status.installHint, tone: "warn" });
      return lines;
    }
    if (selection.kind === "backend") {
      const backend = selectedBackendRow();
      if (!backend) return [];
      if (backend.available) {
        lines.push({ text: `${SYM.ok} Ready · ${backend.version ?? "ready"}${backend.source ? ` · ${backend.source}` : ""}`, tone: "ok" });
      } else {
        lines.push({ text: `${SYM.failed} ${backend.error ?? "unavailable"}`, tone: "err" });
      }
      if (backend.command) lines.push({ text: `command: ${backend.command}`, tone: "dim" });
      lines.push({ text: `default model: ${backend.defaultModel}`, tone: "dim" });
      for (const model of backend.models ?? []) {
        const resolved = "path" in model
          ? `${model.model.id}: ${model.quant} at ${model.path} (${model.source})`
          : model.status === "error"
            ? `${model.model.id}: ${model.error ?? "cannot be resolved"}`
            : `${model.model.id}: downloads on first use`;
        lines.push({ text: resolved, tone: model.status === "error" ? "err" : "dim" });
      }
      if (!backend.available && backend.installHint) lines.push({ text: backend.installHint, tone: "warn" });
      return lines;
    }
    const enhancer = selectedEnhancerRow();
    if (!enhancer) return [];
    if (enhancer.available) {
      lines.push({ text: `${SYM.ok} Ready · ${enhancer.version ?? "ready"}${enhancer.source ? ` · ${enhancer.source}` : ""}`, tone: "ok" });
    } else {
      lines.push({ text: `${SYM.failed} ${enhancer.error ?? "unavailable"}`, tone: "err" });
    }
    if (enhancer.requiresUpload) lines.push({ text: "Uploads audio to a remote service", tone: "warn" });
    if (!enhancer.available && enhancer.installHint) lines.push({ text: enhancer.installHint, tone: "warn" });
    return lines;
  }

  interface ActionRow {
    label: string;
    key: string;
    danger?: boolean;
    warnSuffix?: string;
    run(): void;
  }

  function actionRows(): ActionRow[] {
    const rows: ActionRow[] = [];
    const plan = state.install.plan;

    if (isInstalling()) {
      rows.push({ label: `${SYM.stop} Stop`, key: "c", danger: true, run: () => host.cancelJob() });
      return rows;
    }

    if (plan) {
      for (const option of dedupedOptions(plan)) {
        rows.push({
          label: option.label,
          key: "↵",
          warnSuffix: option.needsTerminal ? "sudo" : undefined,
          run: () => chooseInstallOption(option),
        });
      }
      if (dedupedManualCommands(plan).length > 0) {
        rows.push({
          label: "Copy a command",
          key: "y",
          run: () => copyManualCommand(),
        });
      }
      rows.push({
        label: "Back",
        key: "esc",
        run: () => clearInstallPlan(),
      });
    }

    rows.push({ label: "Re-check", key: "r", run: () => host.refreshDoctor({ noCache: true }) });

    const backend = selectedBackendRow();
    if (backend && backend.available && isBackendId(backend.name) && state.settings.transcribe.backend !== backend.name) {
      const backendId: BackendId = backend.name;
      rows.push({
        label: "Make default engine",
        key: "d",
        run: () => {
          host.updateSettings(draft => {
            draft.transcribe.backend = backendId;
            const supported = backend.supportedModels ?? [];
            if (!supported.includes(draft.transcribe.model)) draft.transcribe.model = "";
          });
          host.toast(`${backend.displayName} is now the default engine`, "ok");
          render();
        },
      });
    }

    if (!plan && !isInstallTargetAvailable()) {
      const target = targetForSelection();
      if (target) {
        rows.push({
          label: "Install…",
          key: "i",
          run: () => void loadPlan(target),
        });
      }
    }
    return rows;
  }

  function actionRowSpecs(): RowSpec[] {
    return actionRows().map(row => {
      if (row.danger) {
        return {
          cells: [{ text: row.label, tone: "err" }],
          right: { text: row.key, tone: "dim" },
          activate: row.run,
        };
      }
      return {
        cells: [{ text: row.label, tone: "fg" }],
        right: {
          text: row.warnSuffix ? `${row.warnSuffix} ${row.key}` : row.key,
          tone: row.warnSuffix ? "warn" : "dim",
        },
        activate: row.run,
      };
    });
  }

  function runAction(index: number): void {
    actionRows()[index]?.run();
  }

  // --- Install flow --------------------------------------------------------------------------
  async function loadPlan(target: string): Promise<void> {
    if (!target) return;
    const proc = host.startJob("install", "Reading install options", buildSetupPlanArgs(target));
    if (!proc) return;
    state.install = { target, plan: null, status: "loading", log: [] };
    render();
    const result = await proc.result;
    if (state.install.target !== target) return;
    if (result.cancelled) {
      state.install = { target: "", plan: null, status: "idle", log: [] };
      host.toast("Cancelled", "dim");
      render();
      return;
    }
    const plan = parseSetupPlan(result.stdout);
    if (plan) {
      state.install = { ...state.install, plan, status: "ready" };
      actionsCursor = 0;
      host.focus("actions");
    } else {
      state.install = { ...state.install, plan: null, status: "error" };
      const err = firstLine(result.stderr);
      host.toast(
        err ? `Could not read install options for ${target}: ${err}` : `Could not read the install options for ${target}`,
        "err",
      );
    }
    render();
  }

  function chooseInstallOption(option: InstallChoiceJson): void {
    if (option.needsTerminal) {
      host.copyText(option.display, "install command");
      host.toast("Copied sudo command — run it in a terminal, then press r", "warn");
      return;
    }
    host.openOverlay({
      kind: "confirm",
      title: "Run this installer?",
      body: `${option.display}\nIt changes this machine outside the app.`,
      yes: "Run it",
      no: "Cancel",
      onYes: () => void runInstall(option),
    });
  }

  async function runInstall(option: InstallChoiceJson): Promise<void> {
    const target = state.install.target;
    verifyingInstall = false;
    let doneError: string | undefined;
    state.install = { ...state.install, log: [], status: "loading" };
    render();
    const proc = host.startJob("install", option.display, buildSetupInstallArgs(target, option.id), (line) => {
      const event = parseSetupInstallEvent(line);
      if (!event) return;
      if (event.event === "install_output") {
        state.install = { ...state.install, log: [...state.install.log, event.line].slice(-200) };
        render();
      } else if (event.event === "install_done") {
        if (event.ok) {
          verifyingInstall = true;
          render();
        } else {
          doneError = event.message;
        }
      }
    });
    if (!proc) return;
    const result = await proc.result;
    verifyingInstall = false;
    if (result.cancelled) {
      state.install = { ...state.install, status: state.install.plan ? "ready" : "idle", log: [] };
      host.toast("Install cancelled", "dim");
      render();
      return;
    }
    let ok = false;
    let message: string | undefined;
    try {
      const parsed = JSON.parse(result.stdout.trim()) as { install?: { ok?: boolean; message?: string } };
      ok = parsed.install?.ok === true;
      message = parsed.install?.message;
    } catch {
      ok = false;
    }
    if (ok) {
      host.toast("Installed. Checking this machine again…", "ok");
      state.install = { target: "", plan: null, status: "idle", log: [] };
      host.refreshDoctor({ noCache: true });
    } else {
      state.install = { ...state.install, status: "error" };
      const detail = message || doneError || lastNonEmpty(state.install.log) || firstLine(result.stderr);
      host.toast(detail || "The installer failed", "err");
    }
    render();
  }

  function copyManualCommand(): void {
    const load = async (): Promise<void> => {
      let plan = state.install.plan;
      if (!plan) {
        const target = targetForSelection();
        if (!target) return;
        const proc = host.startJob("install", "Reading install options", buildSetupPlanArgs(target));
        if (!proc) return;
        const result = await proc.result;
        if (result.cancelled) {
          host.toast("Cancelled", "dim");
          return;
        }
        plan = parseSetupPlan(result.stdout);
        if (!plan) {
          const err = firstLine(result.stderr);
          host.toast(err || `Could not read the install options for ${target}`, "err");
          return;
        }
        state.install = { target, plan, status: "ready", log: [] };
        render();
      }
      const commands = dedupedManualCommands(plan);
      if (commands.length === 0) {
        host.toast("No manual commands for this item", "dim");
        return;
      }
      host.openOverlay({
        kind: "picker",
        title: "Copy a command",
        options: commands.map(command => ({ label: command, value: command })),
        onSelect: (command) => host.copyText(command, "command"),
      });
    };
    void load();
  }

  // --- Rendering ------------------------------------------------------------------------------
  function renderInfo(): void {
    const palette = p();
    const { actionsW } = paneWidths();
    const infoWidth = Math.max(16, actionsW - 2);
    const lines: Array<{ text: string; tone: Tone }> = [];
    const pushWrapped = (text: string, tone: Tone): void => {
      for (const wrapped of wrapText(text, infoWidth)) lines.push({ text: wrapped, tone });
    };

    const plan = state.install.plan;
    if (isInstalling()) {
      const header = verifyingInstall ? "Verifying install…" : (state.job?.label ?? "Installing…");
      lines.push({ text: truncateEnd(header, infoWidth), tone: "warn" });
      for (const line of state.install.log.slice(-(INFO_ROWS - 1))) {
        lines.push({ text: line, tone: "dim" });
      }
    } else if (state.install.status === "error" && !state.install.plan) {
      pushWrapped(`${SYM.failed} Could not read the install options for ${state.install.target}`, "err");
      for (const item of detailForSelection()) pushWrapped(item.text, item.tone);
    } else if (plan) {
      const options = dedupedOptions(plan);
      const manual = dedupedManualCommands(plan);
      const notes = planNotes(plan);
      const selectedOption = options[Math.min(Math.max(0, actionsCursor), Math.max(0, options.length - 1))];
      if (options.length === 0) {
        if (notes.length > 0) {
          for (const note of notes) pushWrapped(note, "fg");
          for (const command of manual.slice(0, 4)) pushWrapped(command, "dim");
        } else if (manual.length > 0) {
          pushWrapped("No installer is available on this machine. Run one of these yourself:", "warn");
          for (const command of manual.slice(0, 6)) pushWrapped(command, "dim");
        } else {
          pushWrapped("No installer options are available for this item.", "dim");
        }
      } else {
        if (selectedOption) {
          pushWrapped(selectedOption.display, "dim");
          if (selectedOption.needsTerminal) {
            pushWrapped("Press Enter to copy this sudo command for your terminal.", "warn");
          }
        }
        for (const note of notes) pushWrapped(note, "dim");
      }
    } else {
      for (const item of detailForSelection()) pushWrapped(item.text, item.tone);
    }

    for (let i = 0; i < INFO_ROWS; i += 1) {
      const line = infoLines[i]!;
      const spec = lines[i];
      line.content = spec?.text ?? "";
      line.fg = toneColor(palette, spec?.tone ?? "dim");
      line.visible = spec !== undefined;
    }
  }

  function render(): void {
    applySetupTarget();
    const paneHeight = Math.max(6, renderer.height - 2);
    const { listW, actionsW } = paneWidths();
    listPane.height = paneHeight;
    listPane.width = listW;
    listPane.title = fitBorderTitle("This machine", listW);
    listPane.bottomTitle = fitBorderTitle(listBottomTitle(), listW);
    actionsPane.height = paneHeight;
    actionsPane.width = actionsW;
    listHost.height = Math.max(1, paneHeight - 2);
    const rows = listRowSpecs();
    listCursor = listView.setRows(rows, listCursor);
    syncPlanWithSelection();
    actionsPane.title = fitBorderTitle(actionsPaneTitle(), actionsW);
    renderInfo();
    actionsCursor = actionsView.setRows(actionRowSpecs(), actionsCursor);
    renderer.requestRender();
  }

  function listPaneCommands(): Record<string, () => void> {
    return {
      ...navCommands(listView),
      "setup.open": () => openSelected(),
      "setup.recheck": () => host.refreshDoctor({ noCache: true }),
      "setup.install": () => {
        const row = actionRows().find(candidate => candidate.key === "i");
        row?.run();
      },
      "setup.setDefault": () => {
        const row = actionRows().find(candidate => candidate.key === "d");
        row?.run();
      },
      "setup.copyCommand": () => copyManualCommand(),
      "app.escape": () => handleEscape(),
    };
  }

  function actionsPaneCommands(): Record<string, () => void> {
    return {
      ...navCommands(actionsView),
      "actions.run": () => runAction(actionsCursor),
      "job.cancel": () => host.cancelJob(),
      "app.escape": () => handleEscape(),
    };
  }

  const screen: Screen = {
    id: "setup",
    panes: ["list", "actions"],
    mount(hostBox: BoxRenderable): void {
      ctx.register("list", listPane);
      ctx.register("actions", actionsPane);
      hostBox.add(root);
      if (listPane.parent !== root) root.add(listPane);
      if (actionsPane.parent !== root) root.add(actionsPane);
    },
    destroy(): void {
      listView.dispose();
      actionsView.dispose();
      ctx.unregister("list");
      ctx.unregister("actions");
      if (listPane.parent === root) root.remove(listPane);
      if (actionsPane.parent === root) root.remove(actionsPane);
      if (state.install.status === "idle" || state.install.status === "ready") {
        state.install = { target: "", plan: null, status: "idle", log: [] };
      }
    },
    render: () => {
      render();
    },
    onEnter(): void {
      applySetupTarget();
      const stale = Date.now() - state.doctor.checkedAt > 60_000;
      if (state.doctor.status !== "running" && (!state.doctor.report || stale)) {
        host.refreshDoctor();
      }
    },
    commands(): Record<string, () => void> {
      const base = { ...listPaneCommands(), ...actionsPaneCommands() };
      const focused = state.focus === "actions" ? actionsPaneCommands() : listPaneCommands();
      return { ...base, ...focused };
    },
    badge(): { text: string; tone: Tone } | null {
      const report = state.doctor.report;
      if (report) {
        if (!report.dependencies.ffmpeg.available || !report.dependencies.ffprobe.available) {
          return { text: SYM.failed, tone: "err" };
        }
        const backend = report.backends.find(candidate => candidate.name === state.settings.transcribe.backend);
        const modelError = (backend?.models ?? []).some(model => model.status === "error");
        if (backend && !backend.available) return { text: "!", tone: "warn" };
        if (modelError) return { text: "!", tone: "warn" };
      }
      return null;
    },
  };

  return screen;
}
