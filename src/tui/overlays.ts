import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  RGBA,
  StyledText,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type Renderable,
  type TextChunk,
} from "@opentui/core";
import { helpSections, normalizeKey } from "./commands.js";
import { fuzzyFilter } from "./pure/fuzzy.js";
import { toneColor, type Palette, type Tone } from "./theme.js";
import { fitBorderTitle, ListView, makeButton, type RowSpec, type UiCtx } from "./widgets.js";

/**
 * Modal overlays (help, text entry, confirm, viewer, picker, too-small
 * notice). The host swallows every key and click while open, so nothing
 * behind it reacts by accident.
 */

export interface PickerOption {
  label: string;
  description?: string;
  descriptionTone?: Tone;
  value: string;
}

export interface ViewerTab {
  label: string;
  text: string;
  path?: string;
}

export type OverlayState =
  | { kind: "help" }
  | { kind: "input"; title: string; initial: string; placeholder?: string; onSubmit: (value: string) => void }
  | { kind: "confirm"; title: string; body: string; yes: string; no: string; onYes: () => void }
  | { kind: "viewer"; title: string; text: string; path?: string; tabs?: ViewerTab[]; activeTab?: number }
  | { kind: "toosmall"; width: number; height: number }
  | { kind: "picker"; title: string; options: PickerOption[]; selected?: string; onSelect: (value: string) => void }
  | { kind: "palette"; candidates: PaletteCandidate[] };

export interface PaletteCandidate {
  id: string;
  title: string;
  keys: string;
  run(): void;
}

export function formatHelpText(): string {
  const lines: string[] = [];
  for (const section of helpSections()) {
    lines.push(section.title);
    for (const row of section.rows) {
      lines.push(`  ${row.keys.join(", ").padEnd(14)}${row.title}`);
    }
    lines.push("");
  }
  lines.push("esc closes");
  return lines.join("\n");
}
function wrapLine(line: string, width: number): string[] {
  if (width <= 1 || line.length <= width) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > width) {
    const cut = rest.lastIndexOf(" ", width);
    if (cut <= 0) {
      out.push(rest.slice(0, width));
      rest = rest.slice(width);
    } else {
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut + 1);
    }
  }
  out.push(rest);
  return out;
}

function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    out.push(...wrapLine(raw, width));
  }
  return out;
}

export class OverlayHost {
  current: OverlayState | null = null;
  private host: BoxRenderable;
  private panel: BoxRenderable;
  private children: Renderable[] = [];
  private list: ListView | null = null;
  private input: InputRenderable | null = null;
  private scroll = 0;
  private viewerTab = 0;
  private textLines: string[] = [];
  private copyHandler: ((text: string, what: string) => void) | null = null;
  private openHandler: ((path: string) => void) | null = null;
  private quitHandler: (() => void) | null = null;

  constructor(renderer: CliRenderer, private palette: () => Palette, private ctx: UiCtx) {
    this.host = new BoxRenderable(renderer, {
      position: "absolute",
      width: "100%",
      height: "100%",
      zIndex: 10,
      flexDirection: "row",
      justifyContent: "center",
      alignItems: "center",
      visible: false,
    });
    this.host.onMouseDown = () => undefined;
    this.panel = new BoxRenderable(renderer, {
      flexDirection: "column",
      borderStyle: "rounded",
      paddingX: 1,
      paddingY: 0,
      maxWidth: "90%",
      maxHeight: "90%",
    });
    this.panel.onMouseScroll = (event) => {
      const scroll = event.scroll;
      if (!scroll) return;
      if (this.current?.kind === "help" || this.current?.kind === "viewer") {
        this.scrollBy(scroll.direction === "up" ? -Math.max(1, scroll.delta) : Math.max(1, scroll.delta));
      } else if ((this.current?.kind === "picker" || this.current?.kind === "palette") && this.list) {
        this.list.moveBy(scroll.direction === "up" ? -Math.max(1, scroll.delta) : Math.max(1, scroll.delta));
      }
    };
    this.host.add(this.panel);
    renderer.root.add(this.host);
  }

  /** Wire clipboard/system open for the viewer overlay's y and o keys. */
  wireActions(copy: (text: string, what: string) => void, open: (path: string) => void): void {
    this.copyHandler = copy;
    this.openHandler = open;
  }

  /** Wire quit action for unclosable overlays (e.g. too-small terminal notice). */
  wireQuit(onQuit: () => void): void {
    this.quitHandler = onQuit;
  }

  open(overlay: OverlayState): void {
    this.close();
    this.current = overlay;
    this.scroll = 0;
    this.viewerTab = 0;
    this.host.visible = true;
    const p = this.palette();
    this.panel.borderColor = toneColor(p, "accent");
    this.panel.backgroundColor = toneColor(p, "overlayBg");
    switch (overlay.kind) {
      case "help": this.buildHelp(); break;
      case "input": this.buildInput(overlay); break;
      case "confirm": this.buildConfirm(overlay); break;
      case "viewer": this.buildViewer(overlay); break;
      case "toosmall": this.buildTooSmall(overlay); break;
      case "picker": this.buildPicker(overlay); break;
      case "palette": this.buildPalette(overlay); break;
    }
    this.ctx.renderer.requestRender();
  }

  relayout(): void {
    if (!this.current) return;
    if (this.current.kind === "help") {
      this.title("Help", this.viewWidth() + 4);
      this.textLines = wrapText(formatHelpText(), this.viewWidth());
      this.rewriteScrolledText();
    } else if (this.current.kind === "viewer") {
      this.title(this.current.title, this.viewWidth() + 4);
      this.textLines = wrapText(this.activeViewerText(), this.viewWidth());
      this.rewriteScrolledText();
    } else if (this.current.kind === "picker") {
      const panelWidth = this.modalWidth();
      this.panel.width = panelWidth;
      this.title(this.current.title, panelWidth);
      this.panel.bottomTitle = fitBorderTitle("↑↓ move · enter select · esc close", panelWidth);
      this.list?.fit();
    } else if (this.current.kind === "palette") {
      const panelWidth = this.modalWidth();
      this.panel.width = panelWidth;
      this.title("Command palette", panelWidth);
      this.panel.bottomTitle = fitBorderTitle("↑↓ move · enter run · esc close", panelWidth);
      if (this.input) this.input.width = Math.max(10, panelWidth - 4);
      this.list?.fit();
    } else if (this.current.kind === "input") {
      const panelWidth = this.modalWidth();
      this.panel.width = panelWidth;
      this.title(this.current.title, panelWidth);
      if (this.input) this.input.width = Math.max(10, panelWidth - 4);
    }
  }

  close(): void {
    this.current = null;
    // Detached inputs keep OpenTUI focus and would keep typing/replaying
    // submits; hand focus back to the terminal first.
    this.input?.blur();
    this.input = null;
    this.list?.dispose();
    this.list = null;
    for (const child of this.children) {
      if (child.parent === this.panel) this.panel.remove(child);
    }
    this.children = [];
    this.panel.width = "auto";
    this.panel.title = undefined;
    this.panel.bottomTitle = undefined;
    this.host.visible = false;
  }

  /** True when the overlay consumed the key. */
  handleKey(key: KeyEvent): boolean {
    const current = this.current;
    if (!current) return false;
    const name = normalizeKey(key);

    if (current.kind === "toosmall") {
      if (name === "q" || name === "ctrl+c") {
        this.quitHandler?.();
      }
      return true;
    }

    if (name === "ctrl+c") {
      this.close();
      this.ctx.renderer.requestRender();
      return true;
    }

    if (current.kind === "input") {
      if (name === "escape") {
        this.close();
        this.ctx.renderer.requestRender();
      }
      return true;
    }

    if (current.kind === "confirm") {
      if (name === "y" || name === "return") {
        this.close();
        current.onYes();
      } else if (name === "n" || name === "escape") {
        this.close();
      }
      this.ctx.renderer.requestRender();
      return true;
    }

    if (current.kind === "palette") {
      if (name === "escape") {
        this.close();
        this.ctx.renderer.requestRender();
        return true;
      }
      if (name === "return") {
        const index = this.list?.cursor ?? 0;
        const candidate = this.paletteMatches[index];
        this.close();
        candidate?.run();
        this.ctx.renderer.requestRender();
        return true;
      }
      if (this.list) {
        if (name === "up" || name === "ctrl+p") this.list.moveBy(-1);
        else if (name === "down" || name === "ctrl+n") this.list.moveBy(1);
        else if (name === "pageup") this.list.page(-1);
        else if (name === "pagedown") this.list.page(1);
      }
      return true;
    }

    if (current.kind === "picker") {
      if (name === "escape") {
        this.close();
        this.ctx.renderer.requestRender();
        return true;
      }
      if (name === "return") {
        const index = this.list?.cursor ?? 0;
        const option = current.options[index];
        this.close();
        if (option) current.onSelect(option.value);
        this.ctx.renderer.requestRender();
        return true;
      }
      if (this.list) {
        if (name === "up" || name === "k") this.list.moveBy(-1);
        else if (name === "down" || name === "j") this.list.moveBy(1);
        else if (name === "pageup") this.list.page(-1);
        else if (name === "pagedown") this.list.page(1);
        else if (name === "home") this.list.home();
        else if (name === "end") this.list.end();
        else return true;
      }
      return true;
    }

    // help + viewer share scroll and close keys
    if (name === "escape" || name === "q" || (current.kind === "help" && (name === "f1" || name === "?"))) {
      this.close();
      this.ctx.renderer.requestRender();
      return true;
    }
    if (current.kind === "viewer" && (current.tabs?.length ?? 0) > 1) {
      if (name === "tab" || name === "right") {
        this.switchViewerTab(1);
        return true;
      }
      if (name === "shift+tab" || name === "left") {
        this.switchViewerTab(-1);
        return true;
      }
    }
    if (current.kind === "viewer" && name === "y" && this.copyHandler) {
      this.copyHandler(this.activeViewerText(), "text");
      return true;
    }
    if (current.kind === "viewer" && name === "o" && this.openHandler) {
      const path = this.activeViewerPath();
      if (path) this.openHandler(path);
      return true;
    }
    if (name === "up" || name === "k") this.scrollBy(-1);
    else if (name === "down" || name === "j") this.scrollBy(1);
    else if (name === "pageup") this.scrollBy(-this.viewHeight());
    else if (name === "pagedown") this.scrollBy(this.viewHeight());
    else if (name === "home") this.scrollTo(0);
    else if (name === "end") this.scrollTo(Number.MAX_SAFE_INTEGER);
    return true;
  }

  private hasViewerTabs(): boolean {
    return this.current?.kind === "viewer" && (this.current.tabs?.length ?? 0) > 1;
  }

  private activeViewerText(): string {
    if (this.current?.kind !== "viewer") return "";
    const tab = this.current.tabs?.[this.viewerTab];
    return tab ? tab.text : this.current.text;
  }

  private activeViewerPath(): string | undefined {
    if (this.current?.kind !== "viewer") return undefined;
    const tab = this.current.tabs?.[this.viewerTab];
    return tab ? tab.path : this.current.path;
  }

  private switchViewerTab(delta: 1 | -1): void {
    if (this.current?.kind !== "viewer" || !this.current.tabs || this.current.tabs.length <= 1) return;
    const len = this.current.tabs.length;
    this.viewerTab = (this.viewerTab + delta + len) % len;
    this.scroll = 0;
    this.textLines = wrapText(this.activeViewerText(), this.viewWidth());
    this.rewriteScrolledText();
    this.ctx.renderer.requestRender();
  }

  private viewWidth(): number {
    return Math.max(20, Math.floor(this.ctx.renderer.width * 0.9) - 6);
  }

  private viewHeight(): number {
    const base = Math.max(3, Math.floor(this.ctx.renderer.height * 0.6) - 2);
    return this.hasViewerTabs() ? Math.max(3, base - 2) : base;
  }

  private scrollBy(delta: number): void {
    const max = Math.max(0, this.textLines.length - this.viewHeight());
    this.scroll = Math.min(Math.max(0, this.scroll + delta), max);
    this.rewriteScrolledText();
    this.ctx.renderer.requestRender();
  }

  private scrollTo(index: number): void {
    const max = Math.max(0, this.textLines.length - this.viewHeight());
    this.scroll = Math.min(Math.max(0, index), max);
    this.rewriteScrolledText();
    this.ctx.renderer.requestRender();
  }

  private add(child: Renderable): void {
    this.children.push(child);
    this.panel.add(child);
  }

  private modalWidth(): number {
    return Math.min(64, Math.max(36, this.ctx.renderer.width - 10));
  }

  private title(text: string, panelWidth?: number): void {
    this.panel.title = fitBorderTitle(text, panelWidth ?? this.modalWidth());
    this.panel.titleColor = toneColor(this.palette(), "accent");
  }

  private buildHelp(): void {
    this.title("Help", this.viewWidth() + 4);
    this.textLines = wrapText(formatHelpText(), this.viewWidth());
    this.rewriteScrolledText();
  }

  private buildViewer(overlay: Extract<OverlayState, { kind: "viewer" }>): void {
    this.title(overlay.title, this.viewWidth() + 4);
    const tabCount = overlay.tabs?.length ?? 0;
    this.viewerTab = tabCount > 0 ? Math.min(Math.max(0, overlay.activeTab ?? 0), tabCount - 1) : 0;
    this.textLines = wrapText(this.activeViewerText(), this.viewWidth());
    this.rewriteScrolledText();
  }

  private rewriteScrolledText(): void {
    for (const child of this.children) {
      if (child.parent === this.panel) this.panel.remove(child);
    }
    this.children = [];
    const p = this.palette();
    const width = this.viewWidth();
    const height = this.viewHeight();
    const total = Math.max(1, this.textLines.length);
    const start = Math.min(this.scroll, Math.max(0, this.textLines.length - height));
    this.scroll = start;
    const end = Math.min(total, start + height);

    if (this.current?.kind === "viewer" && this.current.tabs && this.current.tabs.length > 1) {
      const chunks: TextChunk[] = [];
      this.current.tabs.forEach((tab, index) => {
        if (index > 0) chunks.push({ __isChunk: true, text: "  " });
        const active = index === this.viewerTab;
        chunks.push({
          __isChunk: true,
          text: active ? `[${tab.label}]` : ` ${tab.label} `,
          fg: RGBA.fromHex(active ? p.accent : p.dim),
          ...(active ? { attributes: 1 } : {}),
        });
      });
      const tabStrip = new TextRenderable(this.ctx.renderer, {
        content: new StyledText(chunks),
        height: 1,
        marginBottom: 1,
      });
      this.add(tabStrip);
    }

    const text = new TextRenderable(this.ctx.renderer, {
      content: this.textLines.slice(start, start + height).join("\n") || "(empty)",
      fg: toneColor(p, "fg"),
      width,
      height,
      overflow: "hidden",
      wrapMode: "none",
    });
    this.add(text);
    const panelWidth = width + 4;
    const rangeLabel = `lines ${start + 1}-${end} of ${total}`;
    if (this.current?.kind === "viewer") {
      const hints: string[] = [];
      if (this.hasViewerTabs()) hints.push("tab/←→ switch");
      hints.push("y copy");
      if (this.activeViewerPath()) hints.push("o open");
      const full = `${rangeLabel} · ${hints.join(" · ")}`;
      this.panel.bottomTitle = fitBorderTitle(full.length <= width ? full : rangeLabel, panelWidth);
    } else if (this.current?.kind === "help") {
      this.panel.bottomTitle = fitBorderTitle(rangeLabel, panelWidth);
    }
  }

  private buildInput(overlay: Extract<OverlayState, { kind: "input" }>): void {
    const panelWidth = this.modalWidth();
    this.panel.width = panelWidth;
    this.title(overlay.title, panelWidth);
    const p = this.palette();
    const input = new InputRenderable(this.ctx.renderer, {
      value: overlay.initial,
      placeholder: overlay.placeholder ?? "",
      width: Math.max(10, panelWidth - 4),
      textColor: toneColor(p, "fg"),
    });
    input.on(InputRenderableEvents.ENTER, (value: string) => {
      this.close();
      overlay.onSubmit(value.trim());
      this.ctx.renderer.requestRender();
    });
    this.input = input;
    this.add(input);
    queueMicrotask(() => input.focus());
  }

  private buildConfirm(overlay: Extract<OverlayState, { kind: "confirm" }>): void {
    const maxPanel = Math.max(20, Math.floor(this.ctx.renderer.width * 0.9));
    const buttonsWidth = overlay.yes.length + overlay.no.length + 12;
    const panelWidth = Math.min(maxPanel, Math.max(36, overlay.body.length + 4, buttonsWidth + 4, overlay.title.length + 4));
    this.panel.width = panelWidth;
    this.title(overlay.title, panelWidth);
    const p = this.palette();
    const body = new TextRenderable(this.ctx.renderer, {
      content: overlay.body,
      fg: toneColor(p, "fg"),
    });
    this.add(body);

    const row = new BoxRenderable(this.ctx.renderer, { flexDirection: "row" });
    const yes = makeButton(this.ctx, {
      id: "overlay:confirm:yes",
      label: () => ` y ${overlay.yes} `,
      look: () => "primary",
      onPress: () => {
        this.close();
        overlay.onYes();
        this.ctx.renderer.requestRender();
      },
    });
    const no = makeButton(this.ctx, {
      id: "overlay:confirm:no",
      label: () => ` n ${overlay.no} `,
      look: () => "plain",
      onPress: () => {
        this.close();
        this.ctx.renderer.requestRender();
      },
    });
    row.add(yes);
    row.add(no);
    this.add(row);
  }

  private buildTooSmall(overlay: Extract<OverlayState, { kind: "toosmall" }>): void {
    const p = this.palette();
    this.panel.title = undefined;
    const text = new TextRenderable(this.ctx.renderer, {
      content: `media-transcriber needs at least 80 x 20 cells (now ${overlay.width} x ${overlay.height}). Enlarge the window, or press q to quit.`,
      fg: toneColor(p, "warn"),
    });
    this.add(text);
  }

  private paletteMatches: PaletteCandidate[] = [];

  private buildPalette(overlay: Extract<OverlayState, { kind: "palette" }>): void {
    const panelWidth = this.modalWidth();
    this.panel.width = panelWidth;
    this.title("Command palette", panelWidth);
    this.panel.bottomTitle = fitBorderTitle("↑↓ move · enter run · esc close", panelWidth);
    const p = this.palette();
    const input = new InputRenderable(this.ctx.renderer, {
      placeholder: "Type a command",
      width: Math.max(10, panelWidth - 4),
      textColor: toneColor(p, "fg"),
    });
    const host = new BoxRenderable(this.ctx.renderer, { flexDirection: "column", width: "100%" });
    this.add(input);
    this.add(host);
    this.input = input;
    queueMicrotask(() => input.focus());

    this.list = new ListView(this.ctx, {
      id: "palette",
      box: host,
      visible: () => Math.min(9, Math.max(1, this.paletteMatches.length)),
      empty: () => ({ text: "No matching commands", tone: "dim" }),
      onActivate: (index) => {
        const candidate = this.paletteMatches[index];
        this.close();
        candidate?.run();
        this.ctx.renderer.requestRender();
      },
    });

    const rebuild = (query: string): void => {
      const matches = query.trim() === ""
        ? overlay.candidates
        : fuzzyFilter(query.trim(), overlay.candidates, candidate => candidate.title).map(match => match.item);
      this.paletteMatches = matches;
      this.list?.setRows(
        matches.map(candidate => ({
          cells: [{ text: candidate.title, tone: "fg" }],
          ...(candidate.keys ? { right: { text: candidate.keys, tone: "dim" } } : {}),
        })),
        0,
      );
    };
    rebuild("");
    input.on(InputRenderableEvents.INPUT, (value: string) => rebuild(value));
  }

  private buildPicker(overlay: Extract<OverlayState, { kind: "picker" }>): void {
    const panelWidth = this.modalWidth();
    this.panel.width = panelWidth;
    this.title(overlay.title, panelWidth);
    this.panel.bottomTitle = fitBorderTitle("↑↓ move · enter select · esc close", panelWidth);
    const host = new BoxRenderable(this.ctx.renderer, { flexDirection: "column", width: "100%" });
    this.add(host);
    const rows: RowSpec[] = overlay.options.map(option => ({
      cells: [{ text: option.label, tone: "fg" }],
      ...(option.description
        ? { right: { text: option.description, tone: option.descriptionTone ?? "dim" } }
        : {}),
    }));
    this.list = new ListView(this.ctx, {
      id: "picker",
      box: host,
      visible: () => Math.min(12, Math.max(1, overlay.options.length)),
      onActivate: (index) => {
        const option = overlay.options[index];
        this.close();
        if (option) overlay.onSelect(option.value);
        this.ctx.renderer.requestRender();
      },
    });
    const initialIndex = overlay.selected !== undefined
      ? Math.max(0, overlay.options.findIndex(option => option.value === overlay.selected))
      : 0;
    this.list.setRows(rows, initialIndex);
  }
}
