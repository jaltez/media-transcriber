import { BoxRenderable, TextRenderable } from "@opentui/core";
import { dirname } from "node:path";
import { getBackend, listBackends, registerBuiltinBackends } from "../../backends/registry.js";
import {
  customizedSettingKeys,
  DEFAULT_SETTINGS,
  settingsPath,
  TRANSCRIBE_ENHANCERS,
  type Settings,
} from "../../config/settings.js";
import type { BackendId } from "../../types/index.js";
import { packageVersion } from "../../version.js";
import {
  buildUpdateCheckArgs,
  buildUpdateInstallArgs,
  parseUpdateReport,
} from "../pure/reports.js";
import { truncateStart, truncateEnd } from "../pure/args.js";
import { expandHome } from "../pure/paste-paths.js";
import { SYM, toneColor, type Tone } from "../theme.js";
import { fitBorderTitle, ListView, makePane, navCommands, type RowSpec } from "../widgets.js";
import type { Screen, ScreenHost } from "../app.js";
/**
 * The Settings screen: the saved defaults the CLI starts from, the theme,
 * and update handling. Every change writes through host.updateSettings and
 * saves to the shared settings file.
 */

interface SettingRow {
  header?: string;
  label: string;
  key?: string;
  kind: "cycle" | "toggle" | "text" | "action" | "skip";
  values?: () => readonly string[];
  placeholder?: string;
  /** Display value; empty means use placeholder. */
  display(): string;
  raw(): string;
  apply(value: string): void;
  cycle(direction: 1 | -1): void;
  visible(): boolean;
  help(): string;
}

const HELP = {
  engine: "Speech-to-text engine used when you run 'media-transcriber transcribe' without -b. Missing engines are installed in Setup.",
  model: "Model the engine loads. The default is the engine's own pick.",
  language: "A hint for engines that take one (transcribe.cpp). 'auto' lets the model detect it.",
  style: "Cohere Transcribe only. 'clean' drops fillers and repetitions; 'verbatim' keeps them.",
  formats: "What is written next to each input: text, subtitles, or both.",
  output: "Folder for the results. Empty saves each result next to its input.",
  device: "'auto' uses an NVIDIA GPU when one works, otherwise the CPU.",
  enhanceFirst: "Clean up the audio before transcribing. 'unise' uploads audio to a remote service and asks for consent on every run.",
  profileTranscribe: "'asr' keeps speech clear for transcription; 'master' also normalizes loudness for listening.",
  splitAfter: "Inputs longer than this are split before transcription. Empty keeps the engine's own limit; transcribe.cpp takes 24 hours.",
  engineEnhance: "Engine used by 'media-transcriber enhance'.",
  profileEnhance: "'master' normalizes loudness for listening; 'asr' prepares audio for transcription.",
  report: "Also write <name>_enhancement.json next to each enhanced file.",
  declick: "Remove clicks and pops before denoising.",
  humNotch: "Detect mains hum (50 or 60 Hz and its harmonics) and filter it.",
  howlNotch: "Also filter sustained feedback howls. Off by default: it can affect music.",
  dfnAtten: "DeepFilterNet strength limit in dB (0 to 40) that protects speech in mixed content. Empty keeps the engine default.",
  theme: "'auto' follows the terminal's light or dark report and falls back to dark.",
  version: "Installed version, and whether npm has a newer one.",
  settingsFile: "Plain JSON; edit it by hand if you prefer. 'media-transcriber config' lists every key.",
};

function wrap(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) current = word;
    else if (current.length + 1 + word.length <= width) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function firstLine(text?: string): string {
  if (!text) return "";
  return text.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? "";
}

function updateCommandForContext(context?: string): string {
  if (context === "git") return "git pull && npm install && npm run build";
  if (context === "npx") return "npx media-transcriber@latest";
  return "npm install -g media-transcriber@latest";
}

export function createSettingsScreen(host: ScreenHost): Screen {
  const { state, ctx } = host;
  const renderer = ctx.renderer;
  const p = () => ctx.palette();

  registerBuiltinBackends();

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
    title: () => fitBorderTitle("Settings", paneWidths().listW),
    bottomTitle: () => fitBorderTitle(listBottomTitle(rowSpecs()), paneWidths().listW),
    onMouseDown: () => host.focus("list"),
    flexDirection: "column",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 24,
  });
  const listHost = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1 });
  listPane.add(listHost);

  const actionsPane = makePane(ctx, {
    id: "help",
    title: () => fitBorderTitle(focusedLabel(), paneWidths().actionsW),
    onMouseDown: () => host.focus("list"),
    flexDirection: "column",
    width: 44,
    flexShrink: 0,
    minWidth: 30,
  });
  const helpHost = new BoxRenderable(renderer, { flexDirection: "column", flexShrink: 0 });
  const HELP_ROWS = 9;
  const helpLines: TextRenderable[] = [];
  for (let i = 0; i < HELP_ROWS; i += 1) {
    const line = new TextRenderable(renderer, {
      content: "",
      height: 1,
      overflow: "hidden",
      wrapMode: "none",
      visible: false,
    });
    helpLines.push(line);
    helpHost.add(line);
  }
  const updateStatus = new TextRenderable(renderer, {
    content: "",
    height: 1,
    flexShrink: 0,
    overflow: "hidden",
    wrapMode: "none",
    visible: false,
  });
  actionsPane.add(helpHost);
  actionsPane.add(updateStatus);
  let cursor = 0;

  function warnInvalid(label: string): void {
    host.toast(`Not a valid value for ${label}`, "warn");
  }

  function writeSettings(mutate: (draft: Settings) => void): void {
    host.updateSettings(mutate);
  }

  function cycleOf(values: readonly string[], current: string): string {
    const index = values.indexOf(current);
    return values[(index + 1) % values.length] ?? values[0]!;
  }

  function cycleReverse(values: readonly string[], current: string): string {
    const index = values.indexOf(current);
    return values[(index - 1 + values.length) % values.length] ?? values[0]!;
  }

  function cycleRow(
    label: string,
    key: string | undefined,
    values: () => readonly string[],
    display: () => string,
    raw: () => string,
    apply: (value: string) => void,
    help: () => string,
    header?: string,
  ): SettingRow {
    const row: SettingRow = {
      label,
      key,
      kind: "cycle",
      values,
      visible: () => true,
      display,
      raw,
      apply,
      cycle: (direction) => {
        const current = values();
        row.apply(direction === 1 ? cycleOf(current, row.raw()) : cycleReverse(current, row.raw()));
      },
      help,
      ...(header ? { header } : {}),
    };
    return row;
  }

  function toggleSettingRow(
    label: string,
    key: string,
    get: () => boolean,
    set: (value: boolean) => void,
    help: () => string,
    header?: string,
  ): SettingRow {
    return {
      label,
      key,
      kind: "toggle",
      visible: () => true,
      display: () => (get() ? `${SYM.on} on` : `${SYM.off} off`),
      raw: () => (get() ? "on" : "off"),
      apply: (value) => set(value === "on"),
      cycle: () => set(!get()),
      help,
      ...(header ? { header } : {}),
    };
  }

  function textSettingRow(
    label: string,
    key: string,
    placeholder: string,
    display: () => string,
    raw: () => string,
    apply: (value: string) => void,
    help: () => string,
  ): SettingRow {
    return {
      label,
      key,
      kind: "text",
      placeholder,
      visible: () => true,
      display,
      raw,
      apply,
      cycle: () => undefined,
      help,
    };
  }

  function actionRow(label: string, run: () => void, visible: () => boolean, help: () => string, header?: string): SettingRow {
    return {
      label,
      kind: "action",
      visible,
      display: () => label,
      raw: () => "",
      apply: () => run(),
      cycle: () => undefined,
      help,
      ...(header ? { header } : {}),
    };
  }

  function rows(): SettingRow[] {
    const s = state.settings;
    const backends = (): readonly string[] => listBackends();
    return [
      cycleRow("Engine", "transcribe.backend", backends, () => s.transcribe.backend, () => s.transcribe.backend, value => writeSettings(draft => {
        draft.transcribe.backend = value as BackendId;
        const supported = getBackend(value)?.supportedModels() ?? [];
        if (!supported.includes(draft.transcribe.model)) draft.transcribe.model = "";
      }), () => HELP.engine, "Transcription"),
      cycleRow("Model", "transcribe.model", () => ["", ...(getBackend(s.transcribe.backend)?.supportedModels() ?? [])], () => (s.transcribe.model === "" ? "(engine default)" : s.transcribe.model), () => s.transcribe.model, value => writeSettings(draft => { draft.transcribe.model = value; }), () => HELP.model),
      textSettingRow("Language", "transcribe.language", "auto", () => (s.transcribe.language === "" ? "auto" : s.transcribe.language), () => s.transcribe.language, value => {
        if (value !== "" && !/^[a-z]{2,3}(-[a-z]{2,4})?$/i.test(value)) {
          warnInvalid("Language");
          return;
        }
        writeSettings(draft => { draft.transcribe.language = value.toLowerCase(); });
      }, () => HELP.language),
      cycleRow("Style", "transcribe.style", () => ["clean", "verbatim"], () => s.transcribe.style, () => s.transcribe.style, value => writeSettings(draft => { draft.transcribe.style = value as "clean" | "verbatim"; }), () => HELP.style),
      cycleRow("Formats", "transcribe.formats", () => ["txt,srt", "txt", "srt"], () => s.transcribe.formats.join(","), () => s.transcribe.formats.join(","), value => writeSettings(draft => {
        const parts = value.split(",").map(part => part.trim()).filter((part): part is "txt" | "srt" => part === "txt" || part === "srt");
        if (parts.length > 0) draft.transcribe.formats = parts;
      }), () => HELP.formats),
      textSettingRow("Output", "transcribe.outputDir", "(next to each file)", () => (s.transcribe.outputDir === "" ? "(next to each file)" : s.transcribe.outputDir), () => s.transcribe.outputDir, value => writeSettings(draft => { draft.transcribe.outputDir = value ? expandHome(value) : ""; }), () => HELP.output),
      cycleRow("Device", "transcribe.device", () => ["auto", "cuda", "cpu"], () => s.transcribe.device, () => s.transcribe.device, value => writeSettings(draft => { draft.transcribe.device = value as Settings["transcribe"]["device"]; }), () => HELP.device),
      cycleRow(
        "Enhance first",
        "transcribe.enhancer",
        () => TRANSCRIBE_ENHANCERS,
        () => (s.transcribe.enhancer === "none" ? "off" : s.transcribe.enhancer),
        () => s.transcribe.enhancer,
        value => writeSettings(draft => { draft.transcribe.enhancer = value as Settings["transcribe"]["enhancer"]; }),
        () => HELP.enhanceFirst,
      ),
      cycleRow("Profile", "transcribe.enhanceProfile", () => ["asr", "master"], () => s.transcribe.enhanceProfile, () => s.transcribe.enhanceProfile, value => writeSettings(draft => { draft.transcribe.enhanceProfile = value as "asr" | "master"; }), () => HELP.profileTranscribe),
      textSettingRow("Split after", "transcribe.splitThreshold", "(engine limit)", () => (s.transcribe.splitThreshold === undefined ? "(engine limit)" : String(s.transcribe.splitThreshold)), () => (s.transcribe.splitThreshold === undefined ? "" : String(s.transcribe.splitThreshold)), value => {
        if (value === "") {
          writeSettings(draft => { delete draft.transcribe.splitThreshold; });
          return;
        }
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          warnInvalid("Split after");
          return;
        }
        writeSettings(draft => { draft.transcribe.splitThreshold = parsed; });
      }, () => HELP.splitAfter),
      cycleRow("Engine", "enhance.engine", () => ["basic", "deepfilternet", "unise"], () => s.enhance.engine, () => s.enhance.engine, value => writeSettings(draft => { draft.enhance.engine = value as Settings["enhance"]["engine"]; }), () => HELP.engineEnhance, "Enhancement"),
      cycleRow("Profile", "enhance.profile", () => ["asr", "master"], () => s.enhance.profile, () => s.enhance.profile, value => writeSettings(draft => { draft.enhance.profile = value as "asr" | "master"; }), () => HELP.profileEnhance),
      textSettingRow("Output", "enhance.outputDir", "(next to each file)", () => (s.enhance.outputDir === "" ? "(next to each file)" : s.enhance.outputDir), () => s.enhance.outputDir, value => writeSettings(draft => { draft.enhance.outputDir = value ? expandHome(value) : ""; }), () => HELP.output),
      toggleSettingRow("Report", "enhance.report", () => s.enhance.report, value => writeSettings(draft => { draft.enhance.report = value; }), () => HELP.report),
      toggleSettingRow("Declick", "enhanceOptions.declick", () => s.enhanceOptions.declick, value => writeSettings(draft => { draft.enhanceOptions.declick = value; }), () => HELP.declick, "Enhancement tuning"),
      toggleSettingRow("Hum notch", "enhanceOptions.humNotch", () => s.enhanceOptions.humNotch, value => writeSettings(draft => { draft.enhanceOptions.humNotch = value; }), () => HELP.humNotch),
      toggleSettingRow("Howl notch", "enhanceOptions.howlNotch", () => s.enhanceOptions.howlNotch, value => writeSettings(draft => { draft.enhanceOptions.howlNotch = value; }), () => HELP.howlNotch),
      textSettingRow("DFN attenuation", "enhanceOptions.dfnAtten", "(engine default)", () => (s.enhanceOptions.dfnAtten === undefined ? "(engine default)" : String(s.enhanceOptions.dfnAtten)), () => (s.enhanceOptions.dfnAtten === undefined ? "" : String(s.enhanceOptions.dfnAtten)), value => {
        if (value === "") {
          writeSettings(draft => { delete draft.enhanceOptions.dfnAtten; });
          return;
        }
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 40) {
          warnInvalid("DFN attenuation");
          return;
        }
        writeSettings(draft => { draft.enhanceOptions.dfnAtten = parsed; });
      }, () => HELP.dfnAtten),
      cycleRow("Theme", "tui.theme", () => ["auto", "dark", "light"], () => s.tui.theme, () => s.tui.theme, value => writeSettings(draft => { draft.tui.theme = value as Settings["tui"]["theme"]; }), () => HELP.theme, "Interface"),
      { label: "Version", kind: "skip", visible: () => true, display: () => packageVersion, raw: () => packageVersion, apply: () => undefined, cycle: () => undefined, help: () => HELP.version, header: "About" },
      actionRow("Check for updates", () => checkForUpdates(), () => state.update.status !== "checking", () => HELP.version),
      actionRow("Install update", () => installUpdate(), () => state.update.status === "available" && state.update.report?.context === "npm-global", () => HELP.version),
      actionRow(
        "Copy update command",
        () => host.copyText(updateCommandForContext(state.update.report?.context), "update command"),
        () => state.update.status === "available" && state.update.report?.context !== "npm-global",
        () => HELP.version,
      ),
      { label: "Settings file", kind: "skip", visible: () => true, display: () => { const { listW } = paneWidths(); return truncateStart(settingsPath(), Math.max(12, listW - (listW < 42 ? 19 : 21))); }, raw: () => settingsPath(), apply: () => undefined, cycle: () => undefined, help: () => HELP.settingsFile },
      actionRow("Open settings folder", () => host.openPath(dirname(settingsPath())), () => true, () => HELP.settingsFile),
      actionRow("Reset all settings", () => resetAll(), () => true, () => HELP.settingsFile),
    ];
  }

  function visibleRows(): SettingRow[] {
    return rows().filter(row => row.visible());
  }

  interface SettingsSpec extends RowSpec {
    setting?: SettingRow;
  }

  function focusedRow(): SettingRow | undefined {
    const specs = rowSpecs();
    return specs[Math.min(cursor, Math.max(0, specs.length - 1))]?.setting;
  }

  function focusedLabel(): string {
    return focusedRow()?.label ?? "Settings";
  }

  function resetAll(): void {
    host.openOverlay({
      kind: "confirm",
      title: "Reset all settings?",
      body: "Saved defaults go back to the built-in ones. Saved model paths and the cache stay.",
      yes: "Reset",
      no: "Cancel",
      onYes: () => {
        const lastFolder = state.settings.tui.lastFolder;
        host.updateSettings(draft => {
          const fresh = structuredClone(DEFAULT_SETTINGS);
          fresh.tui.lastFolder = lastFolder;
          Object.assign(draft, fresh);
        });
        host.toast("Settings reset", "ok");
        render();
      },
    });
  }

  function checkForUpdates(): void {
    const proc = host.startJob("update", "Checking npm for a new version", buildUpdateCheckArgs());
    if (!proc) return;
    state.update = { status: "checking", report: null };
    render();
    void proc.result.then((result) => {
      if (result.cancelled) {
        state.update = { status: "idle", report: null };
        host.toast("Update check cancelled", "dim");
        render();
        host.refreshChrome();
        return;
      }
      const report = parseUpdateReport(result.stdout);
      if (!report) {
        state.update = { status: "error", report: null };
        host.toast(firstLine(result.stderr) || "Could not reach the npm registry", "err");
      } else {
        switch (report.status) {
          case "up-to-date":
            state.update = { status: "installed", report };
            host.toast(`Up to date (v${report.current})`, "ok");
            break;
          case "newer":
            state.update = { status: "installed", report };
            host.toast(`This version (v${report.current}) is newer than npm`, "dim");
            break;
          case "available":
            state.update = { status: "available", report };
            host.toast(`Update available: v${report.latest}`, "warn");
            break;
          case "manual":
            state.update = { status: "installed", report };
            host.toast(firstLine(report.message) || "Manual update required", "warn");
            break;
          case "error":
            state.update = { status: "error", report };
            host.toast(firstLine(report.message) || "Could not reach the npm registry", "err");
            break;
          default:
            state.update = { status: "installed", report };
            host.toast(`Up to date (v${report.current})`, "ok");
            break;
        }
      }
      render();
      host.refreshChrome();
    });
  }

  function installUpdate(): void {
    host.openOverlay({
      kind: "confirm",
      title: "Install the update?",
      body: "Runs npm install -g media-transcriber@latest. Restart the app afterwards.",
      yes: "Install",
      no: "Cancel",
      onYes: () => {
        const proc = host.startJob("update", "Installing the update", buildUpdateInstallArgs(), line => host.pushLog(line));
        if (!proc) return;
        void proc.result.then((result) => {
          if (result.cancelled) {
            host.toast("Update cancelled", "dim");
            render();
            return;
          }
          if (result.code === 0) {
            const report = state.update.report;
            state.update = {
              status: "installed",
              report: report ? { ...report, current: report.latest || report.current, status: "up-to-date" } : null,
            };
            host.toast("Updated. Restart media-transcriber to use the new version", "ok");
            host.refreshChrome();
          } else {
            state.update = { status: "error", report: state.update.report };
            const err = firstLine(result.stderr);
            host.toast(err ? `npm install failed: ${err}` : "npm install failed", "err");
          }
          render();
        });
      },
    });
  }

  // --- Rows → specs ------------------------------------------------------------------------
  function listBottomTitle(specs: readonly SettingsSpec[]): string {
    let selectableCount = 0;
    let selectableIndex = 0;
    for (let i = 0; i < specs.length; i += 1) {
      if (specs[i]?.skip) continue;
      selectableCount += 1;
      if (i <= cursor) selectableIndex = selectableCount;
    }
    if (selectableCount === 0) return "";
    return `${Math.max(1, selectableIndex)}/${selectableCount}`;
  }

  function rowSpecs(): SettingsSpec[] {
    const specs: SettingsSpec[] = [];
    const custom = new Set(customizedSettingKeys(state.settings));
    const { listW } = paneWidths();
    const labelW = listW < 42 ? 14 : 16;
    const inner = Math.max(20, listW - 2);
    let lastHeader = "";
    for (const row of visibleRows()) {
      if (row.header && row.header !== lastHeader) {
        lastHeader = row.header;
        specs.push({ skip: true, cells: [{ text: row.header, tone: "dim", bold: true }] });
      }
      const isCustom = Boolean(row.key && custom.has(row.key));
      const right = isCustom ? { text: "custom", tone: "accent" as const } : undefined;
      const labelText = truncateEnd(row.label, labelW).padEnd(labelW);
      if (row.kind === "skip") {
        specs.push({ setting: row, cells: [{ text: labelText, tone: "dim" }, { text: row.display(), tone: "dim" }] });
        continue;
      }
      if (row.kind === "action") {
        specs.push({ setting: row, cells: [{ text: row.label, tone: "fg" }], activate: () => row.apply("") });
        continue;
      }
      if (row.kind === "toggle") {
        specs.push({
          setting: row,
          cells: [
            { text: labelText, tone: "fg" },
            { text: row.display(), tone: row.raw() === "on" ? "ok" : "dim" },
          ],
          right,
          activate: () => row.cycle(1),
        });
        continue;
      }
      if (row.kind === "text") {
        specs.push({
          setting: row,
          cells: [
            { text: labelText, tone: "fg" },
            { text: row.display(), tone: row.raw() === "" ? "dim" : "fg" },
          ],
          right,
          activate: () => openInput(row),
        });
        continue;
      }
      // cycle
      const rightReserve = isCustom ? 7 : 0;
      const valueWidth = Math.max(6, Math.min(18, inner - 2 - labelW - 6 - rightReserve));
      specs.push({
        setting: row,
        cells: [
          { text: labelText, tone: "fg" },
          { text: SYM.cyclePrev, tone: "dim" },
          { text: truncateEnd(row.display(), valueWidth).padEnd(valueWidth), tone: "fg" },
          { text: SYM.cycleNext, tone: "dim" },
        ],
        right,
        zones: [
          { x: labelW, width: 3, activate: () => row.cycle(-1) },
          { x: labelW + 3 + valueWidth, width: 3, activate: () => row.cycle(1) },
        ],
        activate: () => openPicker(row),
      });
    }
    return specs;
  }

  function pickerOptionMeta(key: string | undefined, value: string): { description?: string; descriptionTone?: Tone } {
    const report = state.doctor.report;
    if (!report) return {};
    if (key === "transcribe.backend") {
      const backend = report.backends.find(candidate => candidate.name === value);
      if (!backend) return {};
      return backend.available
        ? { description: `${SYM.ok} ready`, descriptionTone: "ok" }
        : { description: `${SYM.failed} not installed`, descriptionTone: "err" };
    }
    if (key === "enhance.engine" || (key === "transcribe.enhancer" && value !== "none")) {
      const enhancer = report.enhancers.find(candidate => candidate.name === value);
      if (!enhancer) return {};
      if (enhancer.available) return { description: `${SYM.ok} ready`, descriptionTone: "ok" };
      if (enhancer.requiresUpload) return { description: `${SYM.pending} remote`, descriptionTone: "dim" };
      return { description: `${SYM.failed} not installed`, descriptionTone: "err" };
    }
    return {};
  }

  function openPicker(row: SettingRow): void {
    const values = row.values?.() ?? [];
    host.openOverlay({
      kind: "picker",
      title: row.label,
      selected: row.raw(),
      options: values.map(value => ({
        label: value === ""
          ? "(engine default)"
          : row.label === "Enhance first" && value === "none"
            ? "off"
            : value,
        value,
        ...pickerOptionMeta(row.key, value),
      })),
      onSelect: value => row.apply(value),
    });
  }
  function openInput(row: SettingRow): void {
    host.openOverlay({
      kind: "input",
      title: row.label,
      initial: row.raw(),
      placeholder: row.placeholder,
      onSubmit: value => row.apply(value),
    });
  }

  // --- Rendering ------------------------------------------------------------------------------
  function renderHelp(row = focusedRow()): void {
    const palette = p();
    const { actionsW } = paneWidths();
    const width = Math.max(12, actionsW - 2);
    const specs: Array<{ text: string; tone: Tone }> = [];
    if (row) {
      for (const line of wrap(row.help(), width).slice(0, 6)) {
        specs.push({ text: line, tone: "fg" });
      }
      if (row.key) {
        for (const line of wrap(`CLI: media-transcriber config set ${row.key} <value>`, width)) {
          specs.push({ text: line, tone: "dim" });
        }
      }
    }
    for (let i = 0; i < HELP_ROWS; i += 1) {
      const line = helpLines[i]!;
      const spec = specs[i];
      line.content = spec?.text ?? "";
      line.fg = toneColor(palette, spec?.tone ?? "fg");
      line.visible = spec !== undefined;
    }
  }
  function renderUpdateStatus(): void {
    const palette = p();
    const { actionsW } = paneWidths();
    const maxW = Math.max(12, actionsW - 2);
    const report = state.update.report;
    let spec: { text: string; tone: Tone };
    switch (state.update.status) {
      case "checking":
        spec = { text: "… Checking npm for a new version", tone: "dim" };
        break;
      case "available":
        spec = { text: `${SYM.warning} Update available: v${report?.latest ?? ""}`, tone: "warn" };
        break;
      case "error":
        spec = { text: `${SYM.failed} ${truncateEnd(firstLine(report?.message) || "Could not reach the npm registry", maxW - 2)}`, tone: "err" };
        break;
      case "installed":
        spec = report?.status === "manual"
          ? { text: truncateEnd(firstLine(report.message), maxW), tone: "warn" }
          : report?.status === "newer"
            ? { text: `${SYM.ok} v${report.current} (newer than npm)`, tone: "dim" }
            : { text: report ? `${SYM.ok} Up to date (v${report.current})` : "", tone: "ok" };
        break;
      default:
        spec = { text: "", tone: "dim" };
    }
    updateStatus.content = spec.text;
    updateStatus.fg = toneColor(palette, spec.tone);
    updateStatus.visible = spec.text.length > 0;
  }

  function render(): void {
    const paneHeight = Math.max(6, renderer.height - 2);
    const { listW, actionsW } = paneWidths();
    listPane.height = paneHeight;
    listPane.width = listW;
    actionsPane.height = paneHeight;
    actionsPane.width = actionsW;
    listHost.height = Math.max(1, paneHeight - 2);
    // cursor indexes the rendered specs (headers included), not visibleRows.
    const specs = rowSpecs();
    cursor = listView.setRows(specs, cursor);
    listPane.title = fitBorderTitle("Settings", listW);
    listPane.bottomTitle = fitBorderTitle(listBottomTitle(specs), listW);
    const focused = specs[cursor]?.setting;
    renderHelp(focused);
    renderUpdateStatus();
    actionsPane.title = fitBorderTitle(focused?.label ?? "Settings", actionsW);
    renderer.requestRender();
  }

  const listView = new ListView(ctx, {
    id: "settings-list",
    box: listHost,
    visible: () => Math.max(3, renderer.height - 4),
    onActivate: (index) => activateRow(index),
    onFocusRequest: () => host.focus("list"),
    onCursorChange: (index) => {
      cursor = index;
      render();
    },
  });

  function activateRow(index: number): void {
    const specs = rowSpecs();
    const row = specs[Math.min(index, Math.max(0, specs.length - 1))]?.setting;
    if (!row) return;
    if (row.kind === "action") row.apply("");
    else if (row.kind === "toggle") row.cycle(1);
    else if (row.kind === "text") openInput(row);
    else if (row.kind === "cycle") openPicker(row);
    render();
  }

  listPane.onSizeChange = () => {
    listView.fit();
  };

  function listPaneCommands(): Record<string, () => void> {
    return {
      ...navCommands(listView),
      "settings.previous": () => focusedRow()?.cycle(-1),
      "settings.next": () => focusedRow()?.cycle(1),
      "settings.edit": () => {
        const row = focusedRow();
        if (!row) return;
        if (row.kind === "toggle") row.cycle(1);
        else if (row.kind === "text") openInput(row);
        else if (row.kind === "cycle") openPicker(row);
        else if (row.kind === "action") row.apply("");
      },
    };
  }

  const screen: Screen = {
    id: "settings",
    panes: ["list"],
    mount(hostBox: BoxRenderable): void {
      ctx.register("list", listPane);
      hostBox.add(root);
      if (listPane.parent !== root) root.add(listPane);
      if (actionsPane.parent !== root) root.add(actionsPane);
    },
    destroy(): void {
      listView.dispose();
      ctx.unregister("list");
      if (listPane.parent === root) root.remove(listPane);
      if (actionsPane.parent === root) root.remove(actionsPane);
    },
    render: () => {
      render();
    },
    onEnter(): void {
      render();
    },
    commands(): Record<string, () => void> {
      return listPaneCommands();
    },
    badge(): { text: string; tone: Tone } | null {
      return state.update.status === "available" ? { text: SYM.warning, tone: "warn" } : null;
    },
  };

  return screen;
}

