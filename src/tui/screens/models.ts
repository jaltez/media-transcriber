import { BoxRenderable, TextRenderable } from "@opentui/core";
import { dirname } from "node:path";
import { CATALOG_MODEL_IDS, catalogModel } from "../../models/catalog.js";
import {
  buildModelsCopyArgs,
  buildModelsDownloadArgs,
  buildModelsForgetArgs,
  buildModelsRemoveArgs,
  buildModelsScanArgs,
  buildModelsUseArgs,
  parseModelAction,
  parseModelDownload,
  parseModelDownloadProgress,
  parseModelRemove,
  parseScanReport,
  type ScannedModel,
} from "../pure/reports.js";
import { truncateEnd, truncateStart } from "../pure/args.js";
import { formatBytes } from "../pure/queue.js";
import { SYM, toneColor, type Tone } from "../theme.js";
import { fitBorderTitle, ListView, makePane, navCommands, type RowSpec } from "../widgets.js";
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

function firstLine(text?: string): string {
  if (!text) return "";
  return text.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? "";
}

function isInAppCache(model: ScannedModel): boolean {
  return model.source === "own cache" || model.source === "app cache";
}

export function createModelsScreen(host: ScreenHost): Screen {
  const { state, ctx } = host;
  const renderer = ctx.renderer;
  const p = () => ctx.palette();

  function paneWidths(): { listW: number; actionsW: number } {
    const railW = renderer.width < 96 ? 14 : 16;
    const avail = Math.max(50, renderer.width - railW);
    const actionsW = Math.min(44, Math.max(30, Math.floor(avail * 0.44)));
    const listW = Math.max(24, avail - actionsW);
    return { listW, actionsW };
  }

  const root = new BoxRenderable(renderer, { flexDirection: "row", flexGrow: 1 });
  const listPane = makePane(ctx, {
    id: "list",
    title: () => fitBorderTitle(state.scan.others ? "Other speech models" : "Model files", paneWidths().listW),
    bottomTitle: () => fitBorderTitle(listBottomTitle(), paneWidths().listW),
    onMouseDown: () => host.focus("list"),
    flexDirection: "column",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 24,
  });
  const statusLine = new TextRenderable(renderer, {
    content: "",
    height: 1,
    flexShrink: 0,
    overflow: "hidden",
    wrapMode: "none",
    visible: false,
  });
  const listHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1, flexShrink: 1 });
  listPane.add(statusLine);
  listPane.add(listHost);

  const actionsPane = makePane(ctx, {
    id: "actions",
    title: () => fitBorderTitle(selectionTitle(), paneWidths().actionsW),
    onMouseDown: () => host.focus("actions"),
    flexDirection: "column",
    width: 44,
    flexShrink: 0,
    minWidth: 30,
  });
  const detailsHost = new BoxRenderable(renderer, { flexDirection: "column", flexShrink: 0 });
  const actionsListHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1, flexShrink: 1 });
  const footnote = new TextRenderable(renderer, {
    content: "Order: saved → cache → HF → download",
    fg: toneColor(p(), "dim"),
    height: 1,
    flexShrink: 0,
    overflow: "hidden",
    wrapMode: "none",
  });
  actionsPane.add(detailsHost);
  actionsPane.add(actionsListHost);
  actionsPane.add(footnote);

  // Persistent detail lines: recreated rows race the layout and overprint.
  const DETAIL_ROWS = 8;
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

  let listCursor = 0;
  let actionsCursor = 0;
  let scannedAt = 0;
  let downloadProgress: string | null = null;
  let visibleDetailCount = 0;

  const listView = new ListView(ctx, {
    id: "models",
    box: listHost,
    visible: () => Math.max(3, renderer.height - 4 - (statusLine.visible ? 1 : 0)),
    onFocusRequest: () => host.focus("list"),
    onCursorChange: (index) => {
      listCursor = index;
      renderDetails();
      renderer.requestRender();
    },
  });
  const actionsView = new ListView(ctx, {
    id: "models-actions",
    box: actionsListHost,
    visible: () => {
      const measured = Math.floor(actionsListHost.height);
      if (measured > 0) return Math.max(2, measured);
      return Math.max(2, renderer.height - 5 - visibleDetailCount);
    },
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

  function isDefaultRunModel(modelId: string): boolean {
    return state.settings.transcribe.backend === "transcribe-cpp" && state.settings.transcribe.model === modelId;
  }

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
    const { listW } = paneWidths();
    const rowWidth = Math.max(20, listW - 2);
    const inner = Math.max(20, listW - 4);
    const ultraCompact = inner < 36;
    const showSource = inner >= 56;
    const showPath = inner >= 72;
    const sizeW = 8;
    const sourceW = 12;
    const defaultBadge = showSource ? `${SYM.on} default` : SYM.on;
    const badgeReserve = showSource ? 0 : defaultBadge.length + 1;
    const nameW = ultraCompact
      ? Math.max(7, rowWidth - 5 - sizeW - badgeReserve)
      : !showSource
        ? Math.min(26, Math.max(12, rowWidth - 12 - sizeW - badgeReserve))
        : Math.min(26, Math.max(18, Math.floor(inner * 0.36)));

    if (state.scan.others) {
      return entries().map((entry) => {
        const other = entry.other!;
        const cells = [
          { text: other.complete ? SYM.ok : "…", tone: (other.complete ? "ok" : "warn") as Tone },
          { text: truncateEnd(other.label, nameW).padEnd(nameW), tone: "fg" as const },
          ...(ultraCompact ? [] : [{ text: truncateEnd(other.format, 6).padEnd(6), tone: "dim" as const }]),
          { text: formatBytes(other.bytes).padStart(sizeW), tone: "dim" as const },
          ...(showSource ? [{ text: truncateEnd(other.location, sourceW).padEnd(sourceW), tone: "dim" as const }] : []),
          ...(showPath ? [{ text: other.path, tone: "dim" as const }] : []),
        ];
        return { cells };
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
        const cells = [
          glyph,
          { text: truncateEnd(model.model, nameW).padEnd(nameW), tone: "fg" as const },
          ...(ultraCompact ? [] : [{ text: truncateEnd(model.quant, 6).padEnd(6), tone: "dim" as const }]),
          { text: formatBytes(model.bytes).padStart(sizeW), tone: "dim" as const },
          ...(showSource ? [{ text: truncateEnd(model.source, sourceW).padEnd(sourceW), tone: "dim" as const }] : []),
          ...(showPath ? [{ text: pathTail, tone: "dim" as const }] : []),
        ];
        return {
          cells,
          right: isDefaultRunModel(model.model) ? { text: defaultBadge, tone: "accent" } : undefined,
        };
      }
      const placeholder = entry.placeholder!;
      const cells = [
        { text: SYM.pending, tone: "dim" as const },
        { text: truncateEnd(placeholder.id, nameW).padEnd(nameW), tone: "fg" as const },
        ...(ultraCompact ? [] : [{ text: "—".padEnd(6), tone: "dim" as const }]),
        { text: formatBytes(placeholder.bytes).padStart(sizeW), tone: "dim" as const },
        ...(showSource ? [{ text: "not found · d to download", tone: "dim" as const }] : []),
      ];
      return {
        cells,
        right: isDefaultRunModel(placeholder.id) ? { text: defaultBadge, tone: "accent" } : undefined,
      };
    });
  }

  function listBottomTitle(): string {
    if (state.scan.others) {
      const others = state.scan.report?.others ?? [];
      const total = others.reduce((sum, item) => sum + item.bytes, 0);
      return `${others.length} other speech-model files${total > 0 ? ` · ${formatBytes(total)}` : ""}`;
    }
    if (state.scan.status === "error") return state.scan.error ?? "scan failed";
    const scan = state.scan.report;
    if (!scan) return "no scan yet";
    const modelsWithFile = new Set(scan.models.map(model => model.model)).size;
    const totalBytes = scan.models.reduce((sum, model) => sum + model.bytes, 0);
    const totalStr = totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : "";
    const kind = state.scan.deep ? "deep" : "fast";
    const verified = state.scan.verified ? " · hashes verified" : "";
    const time = scannedAt > 0 ? ` · ${new Date(scannedAt).toLocaleTimeString()}` : "";
    return `${scan.models.length} files (${modelsWithFile}/${CATALOG_MODEL_IDS.length} models)${totalStr} · ${kind}${verified}${time}`;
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
    const { actionsW } = paneWidths();
    const pathW = Math.max(16, actionsW - 2);
    if (entry.other) {
      const other = entry.other;
      return [
        { text: `${other.format} · ${formatBytes(other.bytes)} · ${other.location}`, tone: "dim" },
        { text: truncateStart(other.path, pathW), tone: "dim" },
        { text: other.complete ? "complete download" : "download in progress", tone: other.complete ? "dim" : "warn" },
      ];
    }
    if (entry.placeholder) {
      const lines: Array<{ text: string; tone: Tone }> = [
        { text: "Not on this machine.", tone: "dim" },
        { text: "Press d to download now, or it downloads on first use.", tone: "dim" },
        { text: "Engine: transcribe-cpp", tone: "dim" },
      ];
      if (isDefaultRunModel(entry.placeholder.id)) {
        lines.push({ text: `${SYM.on} Default model for runs`, tone: "accent" });
      }
      return lines;
    }
    const model = entry.model!;
    const lines: Array<{ text: string; tone: Tone }> = [
      { text: `${model.quant} · ${formatBytes(model.bytes)} · ${model.source}`, tone: "dim" },
      { text: truncateStart(model.path, pathW), tone: "dim" },
    ];
    const verification =
      model.verification === "verified" ? "SHA-256 verified"
      : model.verification === "mismatch" ? "hash does not match the official file"
      : model.official ? "size matches the official file"
      : "size is not an official one";
    lines.push({ text: verification, tone: model.verification === "mismatch" ? "err" : "dim" });
    lines.push({ text: "Engine: transcribe-cpp", tone: "dim" });
    if (model.saved) lines.push({ text: "Saved path: used before any search", tone: "accent" });
    if (isDefaultRunModel(model.model)) lines.push({ text: `${SYM.on} Default model for runs`, tone: "accent" });
    return lines;
  }

  interface ActionRow {
    label: string;
    key: string;
    dim: boolean;
    danger?: boolean;
    run(): void;
  }

  async function startDownload(modelId: string): Promise<void> {
    const proc = host.startJob(
      "models",
      `Downloading ${modelId}`,
      buildModelsDownloadArgs(modelId),
      (line) => {
        const event = parseModelDownloadProgress(line);
        if (!event) return;
        const downloaded = formatBytes(event.bytes);
        if (event.totalBytes && event.totalBytes > 0) {
          const pct = Math.min(100, Math.round((event.bytes / event.totalBytes) * 100));
          downloadProgress = `↓ Downloading ${modelId} · ${downloaded} / ${formatBytes(event.totalBytes)} (${pct}%)`;
        } else {
          downloadProgress = `↓ Downloading ${modelId} · ${downloaded}`;
        }
        renderStatus();
        renderer.requestRender();
      },
    );
    if (!proc) return;
    downloadProgress = `↓ Downloading ${modelId}…`;
    renderStatus();
    renderer.requestRender();
    const result = await proc.result;
    downloadProgress = null;
    if (result.cancelled) {
      host.toast("Download cancelled", "dim");
      render();
      return;
    }
    const parsed = parseModelDownload(result.stdout);
    if (result.code === 0) {
      host.toast(`Downloaded ${modelId}`, "ok");
      host.refreshDoctor({ noCache: true });
      void runScan(false, false, state.scan.others);
    } else {
      toastChildFailure(result, parsed);
      render();
    }
  }

  function deleteCachedModel(model: ScannedModel): void {
    host.openOverlay({
      kind: "confirm",
      title: "Delete cached model?",
      body: `Remove ${model.model} (${formatBytes(model.bytes)}) from the app cache?\nYou can download it again later.`,
      yes: "Delete",
      no: "Cancel",
      onYes: () => {
        const proc = host.startJob("models", `Deleting ${model.model}`, buildModelsRemoveArgs(model.model));
        if (!proc) return;
        void proc.result.then((result) => {
          if (result.cancelled) {
            host.toast("Delete cancelled", "dim");
            render();
            return;
          }
          const parsed = parseModelRemove(result.stdout);
          if (result.code === 0) {
            const freed = parsed ? formatBytes(parsed.bytesFreed) : formatBytes(model.bytes);
            host.toast(`Deleted ${model.model} (freed ${freed})`, "ok");
            host.refreshDoctor({ noCache: true });
            void runScan(false, false, state.scan.others);
          } else {
            toastChildFailure(result, parsed);
          }
        });
      },
    });
  }

  function useForRuns(modelId: string): void {
    host.updateSettings(draft => {
      draft.transcribe.backend = "transcribe-cpp";
      draft.transcribe.model = modelId;
    });
    host.toast(`Default run model set to ${modelId} (transcribe-cpp)`, "ok");
    render();
  }

  function actionRows(): ActionRow[] {
    const scanning = state.scan.status === "running";
    const entry = selected();
    const rows: ActionRow[] = [];
    if (state.scan.others) {
      if (!entry?.other) return rows;
      rows.push({
        label: "Copy path",
        key: "y",
        dim: false,
        run: () => host.copyText(entry.other!.path, "model path"),
      });
      rows.push({
        label: "Open folder",
        key: "o",
        dim: scanning,
        run: () => host.openPath(dirname(entry.other!.path)),
      });
      return rows;
    }
    if (entry?.model) {
      const model = entry.model;
      rows.push({
        label: "Use for runs",
        key: "s",
        dim: false,
        run: () => useForRuns(model.model),
      });
      if (!(state.scan.report?.models ?? []).some(candidate => candidate.model === model.model && isInAppCache(candidate))) {
        rows.push({
          label: "Download now",
          key: "d",
          dim: scanning,
          run: () => void startDownload(model.model),
        });
      }
      rows.push({
        label: "Always use this file",
        key: "u",
        dim: scanning,
        run: () => {
          const proc = host.startJob("models", "Saving the path", buildModelsUseArgs(model.model, model.path));
          if (!proc) return;
          void proc.result.then((result) => {
            if (result.cancelled) {
              host.toast("Cancelled", "dim");
              return;
            }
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
      if (!isInAppCache(model)) {
        rows.push({
          label: "Copy into the app cache",
          key: "C",
          dim: scanning,
          run: () => {
            const proc = host.startJob("models", `Copying ${model.model} into the app cache`, buildModelsCopyArgs(model.model, model.path));
            if (!proc) return;
            void proc.result.then((result) => {
              if (result.cancelled) {
                host.toast("Copy cancelled", "dim");
                return;
              }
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
      }
      if (model.saved) {
        rows.push({
          label: "Forget the saved path",
          key: "f",
          dim: scanning,
          run: () => {
            const proc = host.startJob("models", `Forgetting the saved path of ${model.model}`, buildModelsForgetArgs(model.model));
            if (!proc) return;
            void proc.result.then((result) => {
              if (result.cancelled) {
                host.toast("Cancelled", "dim");
                return;
              }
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
      if (isInAppCache(model)) {
        rows.push({
          label: "Delete cached file",
          key: "X",
          dim: scanning,
          danger: true,
          run: () => deleteCachedModel(model),
        });
      }
    } else if (entry?.placeholder) {
      const id = entry.placeholder.id;
      rows.push({
        label: "Download now",
        key: "d",
        dim: scanning,
        run: () => void startDownload(id),
      });
      rows.push({
        label: "Use for runs",
        key: "s",
        dim: false,
        run: () => useForRuns(id),
      });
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
    const { actionsW } = paneWidths();
    const labelW = Math.max(14, actionsW - 8);
    return actionRows().map(row => ({
      cells: [
        { text: truncateEnd(row.label, labelW).padEnd(labelW), tone: row.dim ? "dim" : row.danger ? "err" : "fg" },
      ],
      right: { text: row.key, tone: "dim" },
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

  function toastChildFailure(result: { code: number | null; stdout: string; stderr?: string }, parsed: unknown): void {
    let message = "";
    if (parsed !== null && typeof parsed === "object" && "message" in parsed) {
      message = String(parsed.message ?? "");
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
    if (!message) message = firstLine(result.stderr);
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
    if (result.cancelled) {
      state.scan = { ...state.scan, status: "idle", error: undefined };
      host.toast("Scan cancelled", "dim");
      render();
      host.refreshChrome();
      return;
    }
    const report = parseScanReport(result.stdout);
    if (result.code === 0 && report) {
      scannedAt = Date.now();
      state.scan = { ...state.scan, status: "done", report, error: undefined };
    } else {
      const err = firstLine(result.stderr);
      state.scan = { ...state.scan, status: "error", error: err || "The scan returned unreadable output" };
    }
    listCursor = Math.min(listCursor, Math.max(0, entries().length - 1));
    render();
    host.refreshChrome();
  }

  // --- Rendering -------------------------------------------------------------------------
  function footnoteText(actionsW: number): string {
    const width = Math.max(16, actionsW - 2);
    if (width >= 36) return "Order: saved → cache → HF → download";
    if (width >= 29) return "saved → cache → HF → download";
    return truncateEnd("saved → cache → HF → dl", width);
  }

  function renderStatus(): void {
    const scan = state.scan;
    let text = "";
    if (downloadProgress) {
      text = downloadProgress;
      statusLine.fg = toneColor(p(), "accent");
    } else if (scan.status === "running") {
      text = deepLabel(scan.deep, scan.verified);
      statusLine.fg = toneColor(p(), "dim");
    } else if (scan.status === "error") {
      text = `${SYM.failed} ${scan.error ?? "the scan failed"}`;
      statusLine.fg = toneColor(p(), "err");
    }
    statusLine.content = text;
    statusLine.visible = text.length > 0;
    const { listW } = paneWidths();
    listPane.title = fitBorderTitle(scan.others ? "Other speech models" : "Model files", listW);
    listPane.bottomTitle = fitBorderTitle(listBottomTitle(), listW);
  }

  function deepLabel(deep: boolean, verified: boolean): string {
    if (deep) return `… ${verified ? "Verifying file hashes" : "Deep-scanning home and Windows profiles"}`;
    return `… ${verified ? "Verifying file hashes" : "Scanning known folders"}`;
  }

  function renderDetails(): void {
    const palette = p();
    const { actionsW } = paneWidths();
    const entry = selected();
    actionsPane.title = fitBorderTitle(selectionTitle(), actionsW);
    const lines: Array<{ text: string; tone: Tone; bold?: boolean }> = [];
    if (entry) lines.push({ text: selectionTitle(), tone: "fg", bold: true });
    for (const line of detailLines()) lines.push({ text: line.text, tone: line.tone });
    visibleDetailCount = Math.min(DETAIL_ROWS, lines.length);
    for (let i = 0; i < DETAIL_ROWS; i += 1) {
      const line = detailLines_[i]!;
      const spec = lines[i];
      line.content = spec?.text ?? "";
      line.fg = toneColor(palette, spec?.tone ?? "fg");
      line.attributes = spec?.bold === true ? 1 : 0;
      line.visible = spec !== undefined;
    }
    footnote.content = footnoteText(actionsW);
    footnote.fg = toneColor(palette, "dim");
    actionsCursor = actionsView.setRows(actionRowSpecs(), actionsCursor);
  }

  function render(): void {
    // Explicit pane sizes: the row pool derives from them, and content
    // width must never push the actions pane off-screen.
    const paneHeight = Math.max(6, renderer.height - 2);
    const { listW, actionsW } = paneWidths();
    listPane.height = paneHeight;
    listPane.width = listW;
    actionsPane.height = paneHeight;
    actionsPane.width = actionsW;
    renderStatus();
    const rows = rowSpecs();
    listCursor = listView.setRows(rows, listCursor);
    renderDetails();
    renderer.requestRender();
  }

  const ACTION_KEY_BY_COMMAND: Record<string, string> = {
    "models.download": "d",
    "models.delete": "X",
    "models.useForRuns": "s",
    "models.use": "u",
    "models.copyToCache": "C",
    "models.forget": "f",
    "models.copyPath": "y",
    "models.openFolder": "o",
  };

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
      default: {
        const key = ACTION_KEY_BY_COMMAND[id];
        if (!key) return;
        const row = actionRows().find(candidate => candidate.key === key);
        if (!row) return;
        if (row.dim) host.toast("Wait for the scan to finish", "warn");
        else row.run();
        break;
      }
    }
  }

  function listPaneCommands(): Record<string, () => void> {
    return {
      ...navCommands(listView),
      "models.scan": () => void runScan(false, false, state.scan.others),
      "models.deepScan": () => void runScan(true, false, state.scan.others),
      "models.verify": () => void runScan(state.scan.deep, true, state.scan.others),
      "models.toggleOthers": () => runModelsCommand("models.toggleOthers"),
      "models.download": () => runModelsCommand("models.download"),
      "models.delete": () => runModelsCommand("models.delete"),
      "models.useForRuns": () => runModelsCommand("models.useForRuns"),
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
    return {
      ...navCommands(actionsView),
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
