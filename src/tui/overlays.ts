import {
  BoxRenderable,
  InputRenderable,
  InputRenderableEvents,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
  type Renderable,
} from "@opentui/core";
import { helpSections, normalizeKey } from "./commands.js";
import { fuzzyFilter } from "./pure/fuzzy.js";
import { toneColor, type Palette } from "./theme.js";
import { ListView, makeButton, type RowSpec, type UiCtx } from "./widgets.js";

/**
 * Modal overlays (help, text entry, confirm, viewer, picker, too-small
 * notice). The host swallows every key and click while open, so nothing
 * behind it reacts by accident.
 */

export interface PickerOption {
  label: string;
  description?: string;
  value: string;
}

export type OverlayState =
  | { kind: "help" }
  | { kind: "input"; title: string; initial: string; placeholder?: string; onSubmit: (value: string) => void }
  | { kind: "confirm"; title: string; body: string; yes: string; no: string; onYes: () => void }
  | { kind: "viewer"; title: string; text: string; path?: string }
  | { kind: "toosmall"; width: number; height: number }
  | { kind: "picker"; title: string; options: PickerOption[]; onSelect: (value: string) => void }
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

export class OverlayHost {
  current: OverlayState | null = null;
  private host: BoxRenderable;
  private panel: BoxRenderable;
  private children: Renderable[] = [];
  private list: ListView | null = null;
  private input: InputRenderable | null = null;
  private scroll = 0;
  private textLines: string[] = [];
  private copyHandler: ((text: string, what: string) => void) | null = null;
  private openHandler: ((path: string) => void) | null = null;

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
      padding: 1,
      maxWidth: "90%",
      maxHeight: "90%",
    });
    this.panel.onMouseScroll = (event) => {
      const scroll = event.scroll;
      if (!scroll) return;
      if (this.current?.kind === "help" || this.current?.kind === "viewer") {
        this.scrollBy(scroll.direction === "up" ? -Math.max(1, scroll.delta) : Math.max(1, scroll.delta));
      } else if (this.current?.kind === "picker" && this.list) {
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

  open(overlay: OverlayState): void {
    this.close();
    this.current = overlay;
    this.scroll = 0;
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

  close(): void {
    this.current = null;
    // Detached inputs keep OpenTUI focus and would keep typing/replaying
    // submits; hand focus back to the terminal first.
    this.input?.blur();
    this.input = null;
    this.list = null;
    for (const child of this.children) this.panel.remove(child);
    this.children = [];
    this.panel.title = undefined;
    this.panel.bottomTitle = undefined;
    this.host.visible = false;
  }

  /** True when the overlay consumed the key. */
  handleKey(key: KeyEvent): boolean {
    const current = this.current;
    if (!current) return false;
    const name = normalizeKey(key);

    if (current.kind === "toosmall") return true;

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
        if (name === "up" || name === "k") this.list.moveBy(-1);
        else if (name === "down" || name === "j") this.list.moveBy(1);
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
    if (current.kind === "viewer" && name === "y" && this.copyHandler) {
      this.copyHandler(current.text, "text");
      return true;
    }
    if (current.kind === "viewer" && name === "o" && current.path && this.openHandler) {
      this.openHandler(current.path);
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

  private viewHeight(): number {
    return Math.max(3, Math.floor(this.ctx.renderer.height * 0.6) - 2);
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

  private title(text: string): void {
    this.panel.title = text;
    this.panel.titleColor = toneColor(this.palette(), "accent");
  }

  private buildHelp(): void {
    this.title("Help");
    this.textLines = formatHelpText().split("\n");
    this.rewriteScrolledText();
  }

  private buildViewer(overlay: Extract<OverlayState, { kind: "viewer" }>): void {
    this.title(overlay.title);
    this.textLines = overlay.text.split("\n");
    this.rewriteScrolledText();
  }

  private rewriteScrolledText(): void {
    for (const child of this.children) this.panel.remove(child);
    this.children = [];
    const p = this.palette();
    const height = this.viewHeight();
    const start = Math.min(this.scroll, Math.max(0, this.textLines.length - height));
    const text = new TextRenderable(this.ctx.renderer, {
      content: this.textLines.slice(start, start + height).join("\n") || "(empty)",
      fg: toneColor(p, "fg"),
      height,
    });
    this.add(text);
    if (this.current?.kind === "viewer" || this.current?.kind === "help") {
      this.panel.bottomTitle = `line ${start + 1} of ${Math.max(1, this.textLines.length)}`;
    }
  }

  private buildInput(overlay: Extract<OverlayState, { kind: "input" }>): void {
    this.title(overlay.title);
    const p = this.palette();
    const input = new InputRenderable(this.ctx.renderer, {
      value: overlay.initial,
      placeholder: overlay.placeholder ?? "",
      width: 60,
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
    this.title(overlay.title);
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
      content: `media-transcriber needs at least 80 x 20 cells (now ${overlay.width} x ${overlay.height}). Enlarge the window.`,
      fg: toneColor(p, "warn"),
    });
    this.add(text);
  }

  private paletteMatches: PaletteCandidate[] = [];

  private buildPalette(overlay: Extract<OverlayState, { kind: "palette" }>): void {
    this.title("Command palette");
    const p = this.palette();
    const input = new InputRenderable(this.ctx.renderer, {
      placeholder: "Type a command",
      width: 60,
      textColor: toneColor(p, "fg"),
    });
    const host = new BoxRenderable(this.ctx.renderer, { flexDirection: "column" });
    this.add(input);
    this.add(host);
    this.input = input;
    queueMicrotask(() => input.focus());

    const rebuild = (query: string): void => {
      for (const child of [...host.getChildren()]) host.remove(child);
      const matches = query.trim() === ""
        ? overlay.candidates
        : fuzzyFilter(query.trim(), overlay.candidates, candidate => candidate.title).map(match => match.item);
      this.paletteMatches = matches;
      this.list = new ListView(this.ctx, {
        id: "palette",
        box: host,
        visible: () => Math.min(9, Math.max(1, matches.length)),
        onActivate: (index) => {
          const candidate = matches[index];
          this.close();
          candidate?.run();
          this.ctx.renderer.requestRender();
        },
      });
      this.list.setRows(matches.map(candidate => ({
        cells: [
          { text: candidate.title, tone: "fg" },
          { text: candidate.keys, tone: "dim" },
        ],
      })));
      this.list.setCursor(0);
    };
    rebuild("");
    input.on(InputRenderableEvents.INPUT, (value: string) => rebuild(value));
  }

  private buildPicker(overlay: Extract<OverlayState, { kind: "picker" }>): void {
    this.title(overlay.title);
    const host = new BoxRenderable(this.ctx.renderer, { flexDirection: "column" });
    this.add(host);
    const rows: RowSpec[] = overlay.options.map(option => ({
      cells: [
        { text: option.label, tone: "fg" },
        ...(option.description ? [{ text: option.description, tone: "dim" } as const] : []),
      ],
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
    this.list.setRows(rows);
    this.list.setCursor(0);
  }
}
