import { BoxRenderable, TextRenderable } from "@opentui/core";
import {
  buildSetupInstallArgs,
  buildSetupPlanArgs,
  parseSetupInstallEvent,
  parseSetupPlan,
  type InstallChoiceJson,
} from "../pure/reports.js";
import { SYM, toneColor, type Tone } from "../theme.js";
import { ListView, makePane, type RowSpec } from "../widgets.js";
import type { Screen, ScreenHost } from "../app.js";

/**
 * The Setup screen: what is installed on this machine, what is missing, and
 * the install options for the missing pieces. Installs run as child CLI
 * calls (`setup <target> --install <id> --json`) with their output streamed
 * into the log; sudo options are only ever offered as copyable commands.
 */

type Selection =
  | { kind: "dependency"; name: "ffmpeg" | "ffprobe" }
  | { kind: "backend"; name: string }
  | { kind: "enhancer"; name: string };

export function createSetupScreen(host: ScreenHost): Screen {
  const { state, ctx } = host;
  const renderer = ctx.renderer;
  const p = () => ctx.palette();

  const root = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const listPane = makePane(ctx, {
    id: "list",
    title: () => "This machine",
    bottomTitle: () => listBottomTitle(),
    onMouseDown: () => host.focus("list"),
    flexDirection: "column",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 24,
  });
  const listHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  listPane.add(listHost);

  const actionsPane = makePane(ctx, {
    id: "actions",
    title: () => selectionName(),
    onMouseDown: () => host.focus("actions"),
    flexDirection: "column",
    width: 44,
    flexShrink: 0,
    minWidth: 44,
  });
  const infoHost = new BoxRenderable(renderer, { flexDirection: "column" });
  const actionsListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  actionsPane.add(infoHost);
  actionsPane.add(actionsListHost);

  root.add(listPane);
  root.add(actionsPane);

  const INFO_ROWS = 8;
  const infoLines: TextRenderable[] = [];
  for (let i = 0; i < INFO_ROWS; i += 1) {
    const line = new TextRenderable(renderer, { content: "", height: 1, overflow: "hidden", wrapMode: "none" });
    infoLines.push(line);
    infoHost.add(line);
  }

  let listCursor = 0;
  let actionsCursor = 0;

  const listView = new ListView(ctx, {
    id: "setup-list",
    box: listHost,
    visible: () => Math.max(3, renderer.height - 4),
    onActivate: () => render(),
    onFocusRequest: () => host.focus("list"),
    onCursorChange: (index) => {
      listCursor = index;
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

  function listRowSpecs(): RowSpec[] {
    return machineRows().map(row => {
      if (row.skip) {
        return { skip: true, cells: [{ text: row.name ?? "", tone: "dim", bold: true }] };
      }
      const cells = [
        { text: row.glyph ?? " ", tone: (row.glyphTone ?? "dim") as Tone },
        { text: (row.name ?? "").slice(0, 30).padEnd(30), tone: "fg" as const },
        { text: row.detail ?? "", tone: (row.detailTone ?? "dim") as Tone },
      ];
      return {
        cells,
        right: row.defaultMark ? { text: `${SYM.on} default`, tone: "accent" } : undefined,
        activate: () => render(),
      };
    });
  }

  function listBottomTitle(): string {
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

    if (state.job?.kind === "install" && state.install.status === "loading" || (state.job?.kind === "install" && plan !== null && state.install.status === "loading")) {
      rows.push({ label: `${SYM.stop} Stop`, key: "c", danger: true, run: () => host.cancelJob() });
      return rows;
    }

    if (plan) {
      for (const option of [...plan.ffmpeg.options, ...plan.tool.options]) {
        rows.push({
          label: option.label,
          key: "return",
          warnSuffix: option.needsTerminal ? "needs a terminal" : undefined,
          run: () => chooseInstallOption(option),
        });
      }
      rows.push({
        label: "Copy a command",
        key: "y",
        run: () => copyManualCommand(),
      });
      rows.push({
        label: "Back",
        key: "escape",
        run: () => {
          state.install = { ...state.install, plan: null, status: "idle" };
          render();
        },
      });
      return rows;
    }

    rows.push({ label: "Re-check", key: "r", run: () => host.refreshDoctor() });

    const backend = selectedBackendRow();
    if (backend && backend.available && state.settings.transcribe.backend !== backend.name) {
      rows.push({
        label: "Make default engine",
        key: "d",
        run: () => {
          const previous = state.settings.transcribe.backend;
          host.updateSettings(draft => {
            draft.transcribe.backend = backend.name;
            const supported = backend.supportedModels ?? [];
            if (!supported.includes(draft.transcribe.model)) draft.transcribe.model = "";
          });
          void previous;
          host.toast(`${backend.displayName} is now the default engine`, "ok");
          render();
        },
      });
    }

    if (!isInstallTargetAvailable()) {
      const selection = selectedSelection();
      const target = selection?.kind === "dependency" ? "ffmpeg" : selection ? selection.name : "";
      rows.push({
        label: "Install…",
        key: "i",
        run: () => void loadPlan(target),
      });
    }
    return rows;
  }

  function actionRowSpecs(): RowSpec[] {
    return actionRows().map(row => {
      if (row.danger) {
        return { cells: [{ text: row.label, tone: "err" }], activate: row.run };
      }
      return {
        cells: [
          { text: row.label.padEnd(28), tone: "fg" },
          { text: row.key, tone: "dim" },
          ...(row.warnSuffix ? [{ text: row.warnSuffix, tone: "warn" as const }] : []),
        ],
        activate: row.run,
      };
    });
  }

  function runAction(index: number): void {
    actionRows()[index]?.run();
  }

  // --- Install flow --------------------------------------------------------------------------
  async function loadPlan(target: string): Promise<void> {
    const proc = host.startJob("install", "Reading install options", buildSetupPlanArgs(target));
    if (!proc) return;
    state.install = { target, plan: null, status: "loading", log: [] };
    render();
    const result = await proc.result;
    if (state.install.target !== target) return;
    const plan = parseSetupPlan(result.stdout);
    if (result.code === 0 && plan) {
      state.install = { ...state.install, plan, status: "ready" };
    } else {
      state.install = { ...state.install, plan: null, status: "error" };
      host.toast(`Could not read the install options for ${target}`, "err");
    }
    render();
  }

  function chooseInstallOption(option: InstallChoiceJson): void {
    if (option.needsTerminal) {
      host.toast("It asks for a password; run it in a terminal", "warn");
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
    state.install = { ...state.install, log: [], status: "loading" };
    render();
    const proc = host.startJob("install", option.display, buildSetupInstallArgs(target, option.id), (line) => {
      const event = parseSetupInstallEvent(line);
      if (!event) return;
      if (event.event === "install_output") {
        state.install = { ...state.install, log: [...state.install.log, event.line].slice(-200) };
        render();
      }
      if (event.event === "install_done" && !event.ok) {
        host.toast(event.message ?? "The installer failed", "err");
      }
    });
    if (!proc) return;
    const result = await proc.result;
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
      host.refreshDoctor();
    } else {
      state.install = { ...state.install, status: "error" };
      host.toast(message ?? "The installer failed", "err");
    }
    render();
  }

  function copyManualCommand(): void {
    const load = async (): Promise<void> => {
      let plan = state.install.plan;
      if (!plan) {
        const selection = selectedSelection();
        const target = selection?.kind === "dependency" ? "ffmpeg" : selection ? selection.name : "";
        const proc = host.startJob("install", "Reading install options", buildSetupPlanArgs(target));
        if (!proc) return;
        const result = await proc.result;
        plan = parseSetupPlan(result.stdout);
        if (!plan) return;
        state.install = { ...state.install, plan, status: "ready" };
      }
      const commands = [...plan.ffmpeg.manualCommands, ...plan.tool.manualCommands];
      if (commands.length === 0) return;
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
    const lines: Array<{ text: string; tone: Tone }> = [];
    const plan = state.install.plan;
    const installing = state.job?.kind === "install" && state.install.status === "loading" && state.install.log.length > 0;

    if (installing) {
      lines.push({ text: `${state.job?.label ?? "Installing"}`, tone: "warn" });
      for (const line of state.install.log.slice(-14)) lines.push({ text: line, tone: "dim" });
    } else if (state.install.status === "error" && !state.install.plan) {
      lines.push({ text: `${SYM.failed} Could not read the install options for ${state.install.target}`, tone: "err" });
      lines.push(...detailForSelection());
    } else if (plan) {
      const options = [...plan.ffmpeg.options, ...plan.tool.options];
      const selectedOption = options[Math.min(Math.max(0, actionsCursor), Math.max(0, options.length - 1))];
      if (options.length === 0) {
        lines.push({ text: "No installer is available on this machine. Run one of these yourself:", tone: "warn" });
        for (const command of [...plan.ffmpeg.manualCommands, ...plan.tool.manualCommands].slice(0, 6)) {
          lines.push({ text: command, tone: "dim" });
        }
      } else if (selectedOption) {
        lines.push({ text: selectedOption.display, tone: "dim" });
        if (selectedOption.needsTerminal) lines.push({ text: "needs a terminal for a password prompt", tone: "warn" });
      }
    } else {
      lines.push(...detailForSelection());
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
    const paneHeight = Math.max(6, renderer.height - 2);
    const listWidth = Math.max(30, renderer.width - 16 - 44);
    listPane.height = paneHeight;
    listPane.width = listWidth;
    actionsPane.height = paneHeight;
    actionsPane.width = 44;
    listHost.height = Math.max(1, paneHeight - 2);
    const rows = listRowSpecs();
    listView.setRows(rows);
    listView.setCursor(listCursor);
    renderInfo();
    actionsView.setRows(actionRowSpecs());
    actionsView.setCursor(Math.min(actionsCursor, Math.max(0, actionRows().length - 1)));
    renderer.requestRender();
  }

  function listPaneCommands(): Record<string, () => void> {
    const move = (delta: number): void => {
      listView.moveBy(delta);
      listCursor = listView.cursor;
      render();
    };
    return {
      "list.up": () => move(-1),
      "list.down": () => move(1),
      "list.pageUp": () => {
        listView.page(-1);
        listCursor = listView.cursor;
        render();
      },
      "list.pageDown": () => {
        listView.page(1);
        listCursor = listView.cursor;
        render();
      },
      "list.home": () => {
        listView.home();
        listCursor = listView.cursor;
        render();
      },
      "list.end": () => {
        listView.end();
        listCursor = listView.cursor;
        render();
      },
      "setup.recheck": () => host.refreshDoctor(),
      "setup.install": () => {
        const row = actionRows().find(candidate => candidate.key === "i");
        row?.run();
      },
      "setup.setDefault": () => {
        const row = actionRows().find(candidate => candidate.key === "d");
        row?.run();
      },
      "setup.copyCommand": () => copyManualCommand(),
    };
  }

  function actionsPaneCommands(): Record<string, () => void> {
    const move = (delta: number): void => {
      actionsView.moveBy(delta);
      actionsCursor = actionsView.cursor;
      render();
    };
    return {
      "list.up": () => move(-1),
      "list.down": () => move(1),
      "list.pageUp": () => {
        actionsView.page(-1);
        actionsCursor = actionsView.cursor;
        render();
      },
      "list.pageDown": () => {
        actionsView.page(1);
        actionsCursor = actionsView.cursor;
        render();
      },
      "list.home": () => {
        actionsView.home();
        actionsCursor = actionsView.cursor;
        render();
      },
      "list.end": () => {
        actionsView.end();
        actionsCursor = actionsView.cursor;
        render();
      },
      "actions.run": () => runAction(actionsCursor),
      "job.cancel": () => host.cancelJob(),
      "app.escape": () => host.focus("list"),
    };
  }

  const screen: Screen = {
    id: "setup",
    panes: ["list", "actions"],
    mount(hostBox: BoxRenderable): void {
      ctx.register("list", listPane);
      ctx.register("actions", actionsPane);
      hostBox.add(root);
      root.add(listPane);
      root.add(actionsPane);
    },
    destroy(): void {
      root.remove(listPane);
      root.remove(actionsPane);
    },
    render: () => {
      render();
    },
    onEnter(): void {
      const stale = Date.now() - state.doctor.checkedAt > 60_000;
      if (!state.doctor.report || stale) host.refreshDoctor();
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
