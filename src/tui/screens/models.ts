import { BoxRenderable, TextRenderable } from "@opentui/core";
import { dirname } from "node:path";
import { CATALOG_MODEL_IDS, catalogModel } from "../../models/catalog.js";
import {
  buildModelsCopyArgs,
  buildModelsForgetArgs,
  buildModelsScanArgs,
  buildModelsUseArgs,
  parseModelAction,
  parseScanReport,
  type ScannedModel,
} from "../pure/reports.js";
import { formatBytes } from "../pure/queue.js";
import { SYM, toneColor, type Tone } from "../theme.js";
import { ListView, makePane, type RowSpec } from "../widgets.js";
import type { Screen, ScreenHost } from "../app.js";

/**
 * The Models screen: what GGUF files exist on this machine for the catalogue
 * models, where they came from, and which one a run takes. Scans and model
 * actions run as child CLI calls in --json mode.
 */

interface ListEntry {
  kind: "model" | "other";
  model?: ScannedModel;
  /** catalogue placeholder */
  placeholder?: { id: string; displayName: string; bytes: number };
  other?: { label: string; format: string; bytes: number; complete: boolean; location: string; path: string };
}

export function createModelsScreen(host: ScreenHost): Screen {
  const { state, ctx } = host;
  const renderer = ctx.renderer;
  const p = () => ctx.palette();

  const root = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const listPane = makePane(ctx, {
    id: "list",
    title: () => (state.scan.others ? "Other speech models" : "Model files"),
    bottomTitle: () => listBottomTitle(),
    onMouseDown: () => host.focus("list"),
    flexDirection: "column",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 24,
  });
  const statusLine = new TextRenderable(renderer, { content: "", height: 1, overflow: "hidden", wrapMode: "none" });
  const listHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  listPane.add(statusLine);
  listPane.add(listHost);

  const actionsPane = makePane(ctx, {
    id: "actions",
    title: () => selectionTitle(),
    onMouseDown: () => host.focus("actions"),
    flexDirection: "column",
    width: 44,
    flexShrink: 0,
    minWidth: 44,
  });
  const detailsHost = new BoxRenderable(renderer, { flexDirection: "column" });
  const actionsListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  const footnote = new TextRenderable(renderer, {
    content: "Runs take a model from: a saved path, the app cache, Hugging Face caches, app folders, then a download.",
    fg: toneColor(p(), "dim"),
    overflow: "hidden",
    wrapMode: "none",
  });
  actionsPane.add(detailsHost);
  actionsPane.add(actionsListHost);
  actionsPane.add(footnote);

  // Persistent detail lines: recreated rows race the layout and overprint.
  const DETAIL_ROWS = 7;
  const detailLines_: TextRenderable[] = [];
  for (let i = 0; i < DETAIL_ROWS; i += 1) {
    const line = new TextRenderable(renderer, {
      content: "",
      height: 1,
      overflow: "hidden",
      wrapMode: "none",
    });
    detailLines_.push(line);
    detailsHost.add(line);
  }

  root.add(listPane);
  root.add(actionsPane);

  let listCursor = 0;
  let actionsCursor = 0;

  const listView = new ListView(ctx, {
    id: "models",
    box: listHost,
    visible: () => Math.max(3, renderer.height - 5),
    onActivate: (index) => {
      listCursor = index;
      renderDetails();
    },
    onFocusRequest: () => host.focus("list"),
    onCursorChange: (index) => {
      listCursor = index;
      renderDetails();
    },
  });
  const actionsView = new ListView(ctx, {
    id: "actions",
    box: actionsListHost,
    visible: () => Math.max(2, Math.floor(actionsListHost.height)),
    onActivate: (index) => runAction(index),
    onFocusRequest: () => host.focus("actions"),
    onCursorChange: (index) => {
      actionsCursor = index;
    },
  });

  // Keep list row counts correct when the panes resize.
  listPane.onSizeChange = () => {
    listView.fit();
    actionsView.fit();
  };
  actionsPane.onSizeChange = () => {
    listView.fit();
    actionsView.fit();
  };

  function entries(): ListEntry[] {
    const scan = state.scan.report;
    if (state.scan.others) {
      return (scan?.others ?? []).map(other => ({ kind: "other" as const, other }));
    }
    const result: ListEntry[] = [];
    for (const id of CATALOG_MODEL_IDS) {
      const found = scan?.models.filter(candidate => candidate.model === id) ?? [];
      for (const model of found) result.push({ kind: "model", model });
      if (found.length === 0) {
        const catalog = catalogModel(id);
        result.push({
          kind: "model",
          placeholder: {
            id,
            displayName: catalog?.displayName ?? id,
            bytes: catalog?.artifacts.find(artifact => artifact.quant === catalog?.defaultQuant)?.bytes ?? 0,
          },
        });
      }
    }
    return result;
  }

  function selected(): ListEntry | undefined {
    const rows = entries();
    return rows[Math.min(listCursor, Math.max(0, rows.length - 1))];
  }

  function rowSpecs(): RowSpec[] {
    if (state.scan.others) {
      return entries().map((entry) => {
        const other = entry.other!;
        return {
          cells: [
            { text: other.complete ? SYM.ok : "…", tone: (other.complete ? "ok" : "warn") as Tone },
            { text: other.label, tone: "fg" },
            { text: other.format, tone: "dim" },
            { text: formatBytes(other.bytes).padStart(9), tone: "dim" },
            { text: other.location, tone: "dim" },
            { text: other.path, tone: "dim" },
          ],
        };
      });
    }
    return entries().map((entry) => {
      if (entry.model) {
        const model = entry.model;
        const glyph =
          model.verification === "verified" ? { text: SYM.ok, tone: "ok" as const }
          : model.saved ? { text: SYM.on, tone: "accent" as const }
          : model.verification === "not-checked" ? { text: SYM.pending, tone: "dim" as const }
          : { text: SYM.failed, tone: "err" as const };
        const pathTail = model.path.slice(Math.max(0, model.path.length - 24));
        return {
          cells: [
            glyph,
            { text: model.model.padEnd(25), tone: "fg" },
            { text: model.quant.padEnd(6), tone: "dim" },
            { text: formatBytes(model.bytes).padStart(9), tone: "dim" },
            { text: model.source.slice(0, 13).padEnd(13), tone: "dim" },
            { text: pathTail, tone: "dim" },
          ],
        };
      }
      const placeholder = entry.placeholder!;
      return {
        cells: [
          { text: SYM.pending, tone: "dim" },
          { text: placeholder.id.padEnd(25), tone: "fg" },
          { text: "—".padEnd(6), tone: "dim" },
          { text: formatBytes(placeholder.bytes).padStart(9), tone: "dim" },
          { text: "not found · downloads on first use", tone: "dim" },
        ],
      };
    });
  }

  function listBottomTitle(): string {
    if (state.scan.others) return `${state.scan.report?.others.length ?? 0} other speech-model files`;
    if (state.scan.status === "error") return state.scan.error ?? "scan failed";
    const scan = state.scan.report;
    if (!scan) return "no scan yet";
    const modelsWithFile = new Set(scan.models.map(model => model.model)).size;
    const kind = state.scan.deep ? "deep" : "fast";
    const verified = state.scan.verified ? " · hashes verified" : "";
    const time = state.scan.status === "done" ? new Date().toLocaleTimeString() : "";
    return `${scan.models.length} files for ${modelsWithFile} of ${CATALOG_MODEL_IDS.length} models · ${kind} scan${verified}${time ? ` · ${time}` : ""}`;
  }

  // --- Actions pane -----------------------------------------------------------------
  function selectionTitle(): string {
    const entry = selected();
    if (state.scan.others) return entry?.other?.label ?? "Other speech models";
    if (entry?.model) return entry.model.name;
    if (entry?.placeholder) return entry.placeholder.displayName;
    return "Details";
  }

  function detailLines(): Array<{ text: string; tone: Tone }> {
    const entry = selected();
    if (state.scan.status === "running") return [{ text: "… a scan is running", tone: "dim" }];
    if (!entry) return [];
    if (entry.other) {
      const other = entry.other;
      return [
        { text: other.path, tone: "dim" },
        { text: other.complete ? "complete download" : "download in progress", tone: other.complete ? "dim" : "warn" },
      ];
    }
    if (entry.placeholder) {
      return [
        { text: "Not on this machine.", tone: "dim" },
        { text: "It downloads automatically on the first transcription.", tone: "dim" },
      ];
    }
    const model = entry.model!;
    const lines: Array<{ text: string; tone: Tone }> = [
      { text: `${model.quant} · ${formatBytes(model.bytes)} · ${model.source}`, tone: "dim" },
      { text: model.path, tone: "dim" },
    ];
    const verification =
      model.verification === "verified" ? "SHA-256 verified"
      : model.verification === "mismatch" ? "hash does not match the official file"
      : model.official ? "size matches the official file"
      : "size is not an official one";
    lines.push({ text: verification, tone: model.verification === "mismatch" ? "err" : "dim" });
    if (model.saved) lines.push({ text: "Saved path: used before any search", tone: "accent" });
    return lines;
  }

  interface ActionRow {
    label: string;
    key: string;
    dim: boolean;
    run(): void;
  }

  function actionRows(): ActionRow[] {
    const scanning = state.scan.status === "running";
    const entry = selected();
    const rows: ActionRow[] = [];
    if (state.scan.others) return rows;
    if (entry?.model) {
      const model = entry.model;
      rows.push({
        label: "Always use this file",
        key: "u",
        dim: scanning,
        run: () => {
          const proc = host.startJob("models", "Saving the path", buildModelsUseArgs(model.model, model.path));
          if (!proc) return;
          void proc.result.then((result) => {
            const parsed = parseModelAction(result.stdout);
            if (result.code === 0 && parsed) {
              host.toast(`${model.model} now always uses this file`, "ok");
              void runScan(false, false, false);
            } else {
              toastChildFailure(result, parsed);
            }
          });
        },
      });
      rows.push({
        label: "Copy into the app cache",
        key: "C",
        dim: scanning,
        run: () => {
          const proc = host.startJob("models", `Copying ${model.model} into the app cache`, buildModelsCopyArgs(model.model, model.path));
          if (!proc) return;
          void proc.result.then((result) => {
            const parsed = parseModelAction(result.stdout);
            if (result.code === 0 && parsed?.path) {
              host.toast(`Copied to ${parsed.path}`, "ok");
              void runScan(false, false, false);
            } else {
              toastChildFailure(result, parsed);
            }
          });
        },
      });
      if (model.saved) {
        rows.push({
          label: "Forget the saved path",
          key: "f",
          dim: scanning,
          run: () => {
            const proc = host.startJob("models", `Forgetting the saved path of ${model.model}`, buildModelsForgetArgs(model.model));
            if (!proc) return;
            void proc.result.then((result) => {
              const parsed = parseModelAction(result.stdout);
              if (result.code === 0) {
                host.toast(`${model.model} searches and downloads again`, "ok");
                void runScan(false, false, false);
              } else {
                toastChildFailure(result, parsed);
              }
            });
          },
        });
      }
    } else if (entry?.placeholder) {
      rows.push({
        label: "Search this machine",
        key: "D",
        dim: scanning,
        run: () => {
          void runScan(true, false, false);
        },
      });
    } else {
      return rows;
    }
    rows.push({
      label: "Copy path",
      key: "y",
      dim: false,
      run: () => host.copyText(entry.model?.path ?? entry.placeholder!.id, "model path"),
    });
    if (entry.model) {
      rows.push({
        label: "Open folder",
        key: "o",
        dim: scanning,
        run: () => host.openPath(dirname(entry.model!.path)),
      });
    }
    return rows;
  }

  function actionRowSpecs(): RowSpec[] {
    return actionRows().map(row => ({
      cells: [
        { text: row.label.padEnd(26), tone: row.dim ? "dim" : "fg" },
        { text: row.key, tone: "dim" },
      ],
      activate: () => {
        if (row.dim) host.toast("Wait for the scan to finish", "warn");
        else row.run();
      },
    }));
  }

  function runAction(index: number): void {
    const row = actionRows()[index];
    if (!row) return;
    if (row.dim) {
      host.toast("Wait for the scan to finish", "warn");
      return;
    }
    row.run();
  }

  function toastChildFailure(result: { code: number | null; stdout: string }, parsed: unknown): void {
    let message = "";
    if (parsed !== null && typeof parsed === "object" && "message" in parsed) {
      message = String((parsed as { message?: unknown }).message ?? "");
    }
    if (!message) {
      const line = result.stdout.split("\n").find(candidate => candidate.trim().length > 0) ?? "";
      try {
        const parsedLine = JSON.parse(line) as { error?: string; message?: string };
        message = parsedLine.message ?? parsedLine.error ?? "";
      } catch {
        message = line.trim();
      }
    }
    if (!message) message = `exit ${result.code ?? "?"}`;
    host.toast(message.split("\n")[0]!.slice(0, 120), "err");
  }

  // --- Scanning ------------------------------------------------------------------------
  async function runScan(deep: boolean, verify: boolean, keepOthers: boolean): Promise<void> {
    const proc = host.startJob("scan", deep ? "Deep-scanning for model files" : "Scanning for model files", buildModelsScanArgs({ deep, verify }));
    if (!proc) return;
    state.scan = { ...state.scan, status: "running", deep, verified: verify, others: keepOthers };
    render();
    const result = await proc.result;
    const report = parseScanReport(result.stdout);
    if (result.code === 0 && report) {
      state.scan = { ...state.scan, status: "done", report, error: undefined };
    } else {
      state.scan = { ...state.scan, status: "error", error: "The scan returned unreadable output" };
    }
    listCursor = Math.min(listCursor, Math.max(0, entries().length - 1));
    render();
    host.refreshChrome();
  }

  // --- Rendering -------------------------------------------------------------------------
  function renderStatus(): void {
    const scan = state.scan;
    if (scan.status === "running") {
      statusLine.content = deepLabel(scan.deep, scan.verified);
      statusLine.fg = toneColor(p(), "dim");
    } else if (scan.status === "error") {
      statusLine.content = `${SYM.failed} ${scan.error ?? "the scan failed"}`;
      statusLine.fg = toneColor(p(), "err");
    } else {
      statusLine.content = "";
    }
    listPane.title = scan.others ? "Other speech models" : "Model files";
  }

  function deepLabel(deep: boolean, verified: boolean): string {
    if (deep) return `… ${verified ? "Verifying file hashes" : "Deep-scanning home and Windows profiles"}`;
    return `… ${verified ? "Verifying file hashes" : "Scanning known folders"}`;
  }

  function renderDetails(): void {
    const palette = p();
    const entry = selected();
    const lines: Array<{ text: string; tone: Tone; bold?: boolean }> = [];
    if (entry) lines.push({ text: selectionTitle(), tone: "fg", bold: true });
    for (const line of detailLines()) lines.push({ text: line.text, tone: line.tone });
    for (let i = 0; i < DETAIL_ROWS; i += 1) {
      const line = detailLines_[i]!;
      const spec = lines[i];
      line.content = spec?.text ?? "";
      line.fg = toneColor(palette, spec?.tone ?? "fg");
      line.attributes = spec?.bold === true ? 1 : 0;
      line.visible = spec !== undefined;
    }
    actionsListHost.height = Math.max(2, renderer.height - 4 - Math.min(DETAIL_ROWS, lines.length));
    actionsView.setRows(actionRowSpecs());
    actionsView.setCursor(Math.min(actionsCursor, Math.max(0, actionRows().length - 1)));
  }

  function render(): void {
    // Explicit pane sizes: the row pool derives from them, and content
    // width must never push the actions pane off-screen.
    const paneHeight = Math.max(6, renderer.height - 2);
    const listWidth = Math.max(30, renderer.width - 16 - 44);
    listPane.height = paneHeight;
    listPane.width = listWidth;
    actionsPane.height = paneHeight;
    actionsPane.width = 44;
    listHost.height = Math.max(1, paneHeight - 3);
    renderStatus();
    const rows = rowSpecs();
    listView.setRows(rows);
    listView.setCursor(listCursor);
    renderDetails();
    renderer.requestRender();
  }

  function runModelsCommand(id: string): void {
    switch (id) {
      case "models.scan": void runScan(false, false, state.scan.others); break;
      case "models.deepScan": void runScan(true, false, state.scan.others); break;
      case "models.verify": void runScan(state.scan.deep, true, state.scan.others); break;
      case "models.toggleOthers":
        state.scan = { ...state.scan, others: !state.scan.others };
        listCursor = 0;
        render();
        break;
      case "models.use":
      case "models.copyToCache":
      case "models.forget":
      case "models.copyPath":
      case "models.openFolder": {
        const rows = actionRows();
        const row = rows.find(candidate => candidate.key === (id === "models.use" ? "u" : id === "models.copyToCache" ? "C" : id === "models.forget" ? "f" : id === "models.copyPath" ? "y" : "o"));
        if (!row) return;
        if (row.dim) host.toast("Wait for the scan to finish", "warn");
        else row.run();
        break;
      }
    }
  }

  function listPaneCommands(): Record<string, () => void> {
    const move = (delta: number): void => {
      listView.moveBy(delta);
      listCursor = listView.cursor;
      renderDetails();
    };
    return {
      "list.up": () => move(-1),
      "list.down": () => move(1),
      "list.pageUp": () => {
        listView.page(-1);
        listCursor = listView.cursor;
        renderDetails();
      },
      "list.pageDown": () => {
        listView.page(1);
        listCursor = listView.cursor;
        renderDetails();
      },
      "list.home": () => {
        listView.home();
        listCursor = listView.cursor;
        renderDetails();
      },
      "list.end": () => {
        listView.end();
        listCursor = listView.cursor;
        renderDetails();
      },
      "models.scan": () => void runScan(false, false, state.scan.others),
      "models.deepScan": () => void runScan(true, false, state.scan.others),
      "models.verify": () => void runScan(state.scan.deep, true, state.scan.others),
      "models.toggleOthers": () => runModelsCommand("models.toggleOthers"),
      "models.use": () => runModelsCommand("models.use"),
      "models.copyToCache": () => runModelsCommand("models.copyToCache"),
      "models.forget": () => runModelsCommand("models.forget"),
      "models.copyPath": () => runModelsCommand("models.copyPath"),
      "models.openFolder": () => runModelsCommand("models.openFolder"),
      "app.escape": () => {
        if (state.scan.others) {
          state.scan = { ...state.scan, others: false };
          listCursor = 0;
          render();
        }
      },
    };
  }

  function actionsPaneCommands(): Record<string, () => void> {
    const move = (delta: number): void => {
      actionsView.moveBy(delta);
      actionsCursor = actionsView.cursor;
    };
    return {
      "list.up": () => move(-1),
      "list.down": () => move(1),
      "list.pageUp": () => {
        actionsView.page(-1);
        actionsCursor = actionsView.cursor;
      },
      "list.pageDown": () => {
        actionsView.page(1);
        actionsCursor = actionsView.cursor;
      },
      "list.home": () => {
        actionsView.home();
        actionsCursor = actionsView.cursor;
      },
      "list.end": () => {
        actionsView.end();
        actionsCursor = actionsView.cursor;
      },
      "actions.run": () => runAction(actionsCursor),
      "job.cancel": () => host.cancelJob(),
      "app.escape": () => host.focus("list"),
    };
  }

  const screen: Screen = {
    id: "models",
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
      if (state.scan.status === "idle") void runScan(false, false, false);
    },
    commands(): Record<string, () => void> {
      const base = { ...listPaneCommands(), ...actionsPaneCommands() };
      const focused = state.focus === "actions" ? actionsPaneCommands() : listPaneCommands();
      return { ...base, ...focused };
    },
    badge(): { text: string; tone: Tone } | null {
      let withFile = 0;
      const scan = state.scan.report;
      if (scan) {
        withFile = new Set(scan.models.map(model => model.model)).size;
      } else {
        const backend = state.doctor.report?.backends.find(candidate => candidate.name === "transcribe-cpp");
        const resolved = new Set((backend?.models ?? []).filter(model => "path" in model).map(model => model.model.id));
        withFile = CATALOG_MODEL_IDS.filter(id => resolved.has(id)).length;
      }
      return withFile >= 1 ? { text: `${SYM.ok}${withFile}`, tone: "ok" } : null;
    },
  };

  return screen;
}
