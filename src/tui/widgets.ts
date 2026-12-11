import {
  BoxRenderable,
  RGBA,
  StyledText,
  TextRenderable,
  type BoxOptions,
  type CliRenderer,
  type MouseEvent,
  type Renderable,
  type TextChunk,
} from "@opentui/core";
import { SYM, toneColor, type Palette, type Tone } from "./theme.js";
export { fitBorderTitle } from "./pure/queue.js";

/**
 * Stable row widgets: lists whose lines are pooled and rewritten in place
 * (never rebuilt from a mouse handler), clickable buttons, and panes with a
 * focus treatment. Mouse and keyboard drive the same state everywhere.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Cell {
  text: string;
  tone?: Tone;
  bold?: boolean;
}

/** Click zone inside a row, relative to the row's first cell. */
export interface Zone {
  x: number;
  width: number;
  activate: (button: 0 | 2) => void;
}

export interface RowSpec {
  cells: Cell[];
  /** One cell drawn flush right in dim (key hints, badges). */
  right?: Cell;
  zones?: Zone[];
  /** Section headers and info rows: dim bold, no prefix, never the cursor. */
  skip?: boolean;
  activate?: (button: 0 | 2) => void;
  /** Draws this row like a cursor row with a different glyph (nav `▌`). */
  marker?: string;
  markerTone?: Tone;
}

export interface UiCtx {
  renderer: CliRenderer;
  palette: () => Palette;
  register(id: string, r: Renderable): void;
  unregister(id: string): void;
}

export interface ListViewOptions {
  id: string;
  box: BoxRenderable;
  visible: () => number;
  /** Rows of chrome (borders, inputs) already accounted for in visible(). */
  chrome?: number;
  onActivate?: (index: number, button: 0 | 2) => void;
  onFocusRequest?: () => void;
  onCursorChange?: (index: number) => void;
  empty?: () => { text: string; hint?: string; tone?: Tone } | null;
  hover?: boolean;
  prefix?: boolean;
  focused?: () => boolean;
}

function seg(text: string, color: string | undefined, bold?: boolean, background?: string): TextChunk {
  const chunk: TextChunk = { __isChunk: true, text };
  if (color) chunk.fg = RGBA.fromHex(color);
  if (background) chunk.bg = RGBA.fromHex(background);
  if (bold) chunk.attributes = 1; // bold bit
  return chunk;
}

export class ListView {
  private rows: RowSpec[] = [];
  private lines: TextRenderable[] = [];
  private lineDataIndex: number[] = [];
  private hover: number | null = null;
  private cursorValue = 0;
  private windowStartValue = 0;
  private lastPoolSize = -1;
  private emptyText: TextRenderable | null = null;
  private emptyHint: TextRenderable | null = null;
  private inSetRows = false;

  constructor(private ctx: UiCtx, private opts: ListViewOptions) {
    opts.box.onMouseScroll = (event: MouseEvent) => {
      const scroll = event.scroll;
      if (!scroll) return;
      if (scroll.direction === "up") this.moveBy(-Math.max(1, scroll.delta));
      else if (scroll.direction === "down") this.moveBy(Math.max(1, scroll.delta));
    };
    if (opts.onFocusRequest && !opts.box.onMouseDown) {
      opts.box.onMouseDown = () => opts.onFocusRequest!();
    }
    const prevSizeChange = opts.box.onSizeChange;
    opts.box.onSizeChange = () => {
      prevSizeChange?.();
      this.layout();
    };
  }

  get cursor(): number {
    return this.cursorValue;
  }

  get count(): number {
    return this.rows.length;
  }

  get windowStart(): number {
    return this.windowStartValue;
  }

  private nearestSelectable(index: number): number {
    const count = this.rows.length;
    if (count === 0) return 0;
    const clamped = Math.min(Math.max(0, index), count - 1);
    if (!this.rows[clamped]?.skip) return clamped;
    for (let i = clamped + 1; i < count; i += 1) {
      if (!this.rows[i]?.skip) return i;
    }
    for (let i = clamped - 1; i >= 0; i -= 1) {
      if (!this.rows[i]?.skip) return i;
    }
    return clamped;
  }

  setRows(rows: RowSpec[], desiredCursor?: number): number {
    this.rows = rows;
    const prevCursor = this.cursorValue;
    let clamped = false;
    if (rows.length === 0) {
      clamped = this.cursorValue !== 0;
      this.cursorValue = 0;
      this.windowStartValue = 0;
    } else if (desiredCursor !== undefined) {
      this.cursorValue = this.nearestSelectable(desiredCursor);
    } else if (this.cursorValue >= rows.length || this.rows[this.cursorValue]?.skip) {
      const next = this.nearestSelectable(Math.min(this.cursorValue, rows.length - 1));
      clamped = next !== prevCursor;
      this.cursorValue = next;
    }
    const visible = this.poolSize();
    if (visible <= 0 || rows.length === 0) {
      this.windowStartValue = 0;
    } else {
      if (this.cursorValue < this.windowStartValue) this.windowStartValue = this.cursorValue;
      if (this.cursorValue >= this.windowStartValue + visible) {
        this.windowStartValue = this.cursorValue - visible + 1;
      }
      this.windowStartValue = Math.min(
        Math.max(0, this.windowStartValue),
        Math.max(0, rows.length - visible),
      );
    }
    this.layout();
    if (desiredCursor === undefined && clamped && !this.inSetRows) {
      this.inSetRows = true;
      try {
        this.opts.onCursorChange?.(this.cursorValue);
      } finally {
        this.inSetRows = false;
      }
    }
    return this.cursorValue;
  }

  setCursor(index: number): number {
    const count = this.rows.length;
    const next = this.nearestSelectable(index);
    const changed = next !== this.cursorValue;
    this.cursorValue = next;
    const visible = this.poolSize();
    if (visible <= 0) {
      this.windowStartValue = 0;
    } else {
      if (this.cursorValue < this.windowStartValue) this.windowStartValue = this.cursorValue;
      if (this.cursorValue >= this.windowStartValue + visible) {
        this.windowStartValue = this.cursorValue - visible + 1;
      }
      this.windowStartValue = Math.min(
        Math.max(0, this.windowStartValue),
        Math.max(0, count - visible),
      );
    }
    if (changed) this.opts.onCursorChange?.(this.cursorValue);
    this.layout();
    return this.cursorValue;
  }

  private firstSelectable(): number {
    return this.rows.findIndex(row => !row.skip);
  }

  private lastSelectable(): number {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if (!this.rows[i]?.skip) return i;
    }
    return Math.max(0, this.rows.length - 1);
  }

  moveBy(delta: number): void {
    if (this.rows.length === 0) return;
    let next = this.cursorValue;
    let steps = Math.abs(delta);
    const dir = delta >= 0 ? 1 : -1;
    while (steps > 0) {
      next += dir;
      if (next < 0 || next >= this.rows.length) break;
      if (this.rows[next]?.skip) continue;
      steps -= 1;
    }
    if (next < 0) next = Math.max(0, this.firstSelectable());
    if (next >= this.rows.length) next = this.lastSelectable();
    this.setCursor(next);
  }

  page(direction: 1 | -1): void {
    this.moveBy(direction * Math.max(1, this.poolSize()));
  }

  home(): void {
    this.setCursor(this.firstSelectable() < 0 ? 0 : this.firstSelectable());
  }

  end(): void {
    this.setCursor(this.lastSelectable());
  }

  /** Move the window without moving the cursor. */
  scrollTo(index: number): void {
    const visible = this.poolSize();
    if (visible <= 0) return;
    this.windowStartValue = Math.min(Math.max(0, index), Math.max(0, this.rows.length - visible));
    this.layout();
  }

  refreshAll(): void {
    this.layout();
  }

  fit(): void {
    this.layout();
  }

  dispose(): void {
    for (const old of this.lineDataIndex) this.ctx.unregister(this.lineId(old));
    this.lineDataIndex = [];
    while (this.lines.length > 0) {
      const line = this.lines.pop()!;
      line.onMouseDown = undefined;
      line.onMouseOver = undefined;
      line.onMouseOut = undefined;
      if (line.parent === this.opts.box) this.opts.box.remove(line);
    }
    this.lastPoolSize = -1;
    this.hover = null;
    this.clearEmpty();
  }
  rectOf(index: number): Rect | undefined {
    const i = index - this.windowStartValue;
    const line = this.lines[i];
    if (!line || i < 0 || this.lineDataIndex[i] !== index) return undefined;
    return { x: line.screenX, y: line.screenY, width: line.width, height: line.height };
  }

  private poolSize(): number {
    const byVisible = Math.max(0, this.opts.visible());
    const measured = Math.floor(this.boxHeight());
    // Before the first layout the box measures 0; trust visible() until then.
    const byBox = measured > 0 ? Math.max(1, measured - (this.opts.chrome ?? 0)) : byVisible;
    return Math.max(0, Math.min(this.rows.length, byVisible, byBox));
  }

  private boxHeight(): number {
    return this.opts.box.height;
  }

  private lineId(dataIndex: number): string {
    return `${this.opts.id}:${dataIndex}`;
  }

  /** Reconcile the pool with the new size; repaint every line in place. */
  layout(): void {
    for (const old of this.lineDataIndex) this.ctx.unregister(this.lineId(old));

    const size = this.poolSize();
    if (size !== this.lastPoolSize) {
      while (this.lines.length > size) {
        const line = this.lines.pop()!;
        line.onMouseDown = undefined;
        line.onMouseOver = undefined;
        line.onMouseOut = undefined;
        if (line.parent === this.opts.box) this.opts.box.remove(line);
      }
      while (this.lines.length < size) {
        this.createLine(this.lines.length);
      }
      this.lastPoolSize = size;
    }

    this.lineDataIndex = this.lines.map((_, i) => this.windowStartValue + i);
    if (this.hover !== null && !this.lineDataIndex.includes(this.hover)) {
      this.hover = null;
    }
    if (size === 0) this.renderEmpty();
    else this.clearEmpty();
    this.lines.forEach((_, i) => this.drawLine(i));
    this.lines.forEach((_, i) => this.ctx.register(this.lineId(this.lineDataIndex[i]!), this.lines[i]!));
  }

  private createLine(i: number): void {
    const line = new TextRenderable(this.ctx.renderer, {
      height: 1,
      width: "100%",
      overflow: "hidden",
    });
    line.onMouseDown = (event: MouseEvent) => this.onLineMouseDown(i, line, event);
    line.onMouseOver = () => this.onLineHover(i, true);
    line.onMouseOut = () => this.onLineHover(i, false);
    this.lines.push(line);
    this.opts.box.add(line);
  }

  private onLineMouseDown(i: number, line: TextRenderable, event: MouseEvent): void {
    if (i < 0 || i >= this.lineDataIndex.length) return;
    const dataIndex = this.lineDataIndex[i]!;
    const row = this.rows[dataIndex];
    if (!row || row.skip) return;
    if (event.button === 2) {
      if (row.activate) row.activate(2);
      else this.opts.onActivate?.(dataIndex, 2);
      return;
    }
    if (event.button !== 0) return;
    this.setCursor(dataIndex);
    const prefixWidth = this.opts.prefix === false ? 0 : 2;
    const localX = event.x - line.screenX - prefixWidth;
    const zone = row.zones?.find(z => localX >= z.x && localX < z.x + z.width);
    if (zone) {
      zone.activate(0);
    } else if (this.opts.onActivate) {
      this.opts.onActivate(dataIndex, 0);
    } else {
      row.activate?.(0);
    }
  }

  private onLineHover(i: number, over: boolean): void {
    if (this.opts.hover === false) return;
    if (i < 0 || i >= this.lines.length) return;
    const dataIndex = this.lineDataIndex[i]!;
    if (this.rows[dataIndex]?.skip) return;
    if (over) {
      this.hover = dataIndex;
      this.ctx.renderer.setMousePointer("pointer");
    } else {
      if (this.hover === dataIndex) this.hover = null;
      this.ctx.renderer.setMousePointer("default");
    }
    this.drawLine(i);
    this.ctx.renderer.requestRender();
  }

  private drawLine(i: number): void {
    if (i < 0 || i >= this.lines.length) return;
    const line = this.lines[i]!;
    const dataIndex = this.lineDataIndex[i]!;
    const row = this.rows[dataIndex];
    if (!row) {
      line.content = "";
      return;
    }
    const p = this.ctx.palette();
    const isFocused = this.opts.focused ? this.opts.focused() : true;
    const isCursor = !row.skip && dataIndex === this.cursorValue;
    const isHover = !row.skip && this.opts.hover !== false && this.hover === dataIndex && !(isCursor && isFocused);
    const background = isCursor && isFocused ? p.cursorBg : isHover ? p.hoverBg : undefined;
    const measuredWidth = Math.floor(this.opts.box.width);
    const hasMeasuredWidth = measuredWidth > 0;
    const borderInset = this.opts.box.border ? 2 : 0;
    const width = hasMeasuredWidth ? Math.max(4, measuredWidth - borderInset) : 0;
    const rightText = row.right?.text ?? "";
    const hasRight = rightText.length > 0;
    const rightReserve = hasRight ? rightText.length + 1 : 0;
    const maxLeft = hasMeasuredWidth ? Math.max(0, width - rightReserve) : Number.MAX_SAFE_INTEGER;

    const chunks: TextChunk[] = [];
    let leftWidth = 0;
    if (!row.skip && this.opts.prefix !== false) {
      const glyph = row.marker ?? (isCursor ? SYM.cursor : " ");
      const glyphTone: Tone = row.markerTone ?? (isFocused ? "accent" : "dim");
      chunks.push(seg(glyph, p[glyphTone], isFocused, background));
      chunks.push(seg(" ", undefined, false, background));
      leftWidth += 2;
    }

    for (let cellIndex = 0; cellIndex < row.cells.length; cellIndex += 1) {
      const cell = row.cells[cellIndex]!;
      const sepWidth = cellIndex > 0 ? 1 : 0;
      const remaining = maxLeft - leftWidth - sepWidth;
      if (remaining <= 0) break;
      if (sepWidth > 0) {
        chunks.push(seg(" ", undefined, false, background));
        leftWidth += 1;
      }
      let text = cell.text;
      if (text.length > remaining) {
        text = remaining === 1
          ? (text.trimStart().slice(0, 1) || text.slice(0, 1))
          : text.slice(0, remaining - 1) + SYM.ellipsis;
      }
      chunks.push(seg(text, cell.tone ? p[cell.tone] : undefined, cell.bold, background));
      leftWidth += text.length;
    }

    if (hasRight && row.right) {
      const right = rightText;
      if (!hasMeasuredWidth) {
        chunks.push(seg(" ", undefined, false, background));
        chunks.push(seg(right, p[row.right.tone ?? "dim"], row.right.bold, background));
        leftWidth += 1 + right.length;
      } else if (leftWidth + right.length <= width) {
        const pad = Math.max(0, width - leftWidth - right.length);
        if (pad > 0) {
          chunks.push(seg(" ".repeat(pad), undefined, false, background));
          leftWidth += pad;
        }
        chunks.push(seg(right, p[row.right.tone ?? "dim"], row.right.bold, background));
        leftWidth += right.length;
      } else if (width > leftWidth) {
        const fit = width - leftWidth;
        const text = fit === 1 ? right.slice(0, 1) : right.slice(0, fit - 1) + SYM.ellipsis;
        chunks.push(seg(text, p[row.right.tone ?? "dim"], row.right.bold, background));
        leftWidth += text.length;
      }
    }
    if (hasMeasuredWidth && leftWidth < width) {
      chunks.push(seg(" ".repeat(width - leftWidth), undefined, false, background));
    }

    line.content = new StyledText(chunks);
    line.fg = toneColor(p, row.skip ? "dim" : "fg");
  }

  private renderEmpty(): void {
    const empty = this.opts.empty?.();
    this.clearEmpty();
    if (!empty) return;
    const p = this.ctx.palette();
    this.emptyText = new TextRenderable(this.ctx.renderer, {
      content: empty.text,
      fg: toneColor(p, empty.tone ?? "dim"),
    });
    this.opts.box.add(this.emptyText);
    if (empty.hint) {
      this.emptyHint = new TextRenderable(this.ctx.renderer, {
        content: empty.hint,
        fg: toneColor(p, "dim"),
      });
      this.opts.box.add(this.emptyHint);
    }
  }

  private clearEmpty(): void {
    if (this.emptyText) {
      if (this.emptyText.parent === this.opts.box) this.opts.box.remove(this.emptyText);
      this.emptyText = null;
    }
    if (this.emptyHint) {
      if (this.emptyHint.parent === this.opts.box) this.opts.box.remove(this.emptyHint);
      this.emptyHint = null;
    }
  }
}

export type ButtonLook = "primary" | "danger" | "plain";

export interface Button extends TextRenderable {
  /** Reread label() and look(); call after any state change. */
  update(): void;
}

export function makeButton(
  ctx: UiCtx,
  opts: { id: string; label: () => string; look: () => ButtonLook; onPress: () => void },
): Button {
  const button = new TextRenderable(ctx.renderer, { content: ` ${opts.label()} ` }) as Button;
  const update = (): void => {
    const p = ctx.palette();
    button.content = ` ${opts.label()} `;
    const look = opts.look();
    if (look === "primary") {
      button.bg = toneColor(p, "accent");
      button.fg = toneColor(p, "buttonFg");
    } else if (look === "danger") {
      button.bg = toneColor(p, "err");
      button.fg = toneColor(p, "buttonFg");
    } else {
      button.bg = undefined;
      button.fg = toneColor(p, "dim");
    }
    ctx.renderer.requestRender();
  };
  button.update = update;
  button.onMouseDown = () => opts.onPress();
  button.onMouseOver = () => {
    ctx.renderer.setMousePointer("pointer");
    ctx.renderer.requestRender();
  };
  button.onMouseOut = () => {
    ctx.renderer.setMousePointer("default");
    ctx.renderer.requestRender();
  };
  update();
  return button;
}

export interface PaneOptions {
  id: string;
  title: () => string;
  bottomTitle?: () => string;
  onMouseDown?: () => void;
}

function safeEvalTitle(fn?: () => string): string | undefined {
  if (!fn) return undefined;
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function makePane(ctx: UiCtx, opts: PaneOptions & Omit<BoxOptions, "title" | "bottomTitle">): BoxRenderable {
  const p = ctx.palette();
  const { id, title, bottomTitle, onMouseDown, ...box } = opts;
  void id;
  const initialTitle = safeEvalTitle(title);
  const initialBottomTitle = safeEvalTitle(bottomTitle);
  const pane = new BoxRenderable(ctx.renderer, {
    ...box,
    ...(initialTitle !== undefined ? { title: initialTitle } : {}),
    ...(initialBottomTitle !== undefined ? { bottomTitle: initialBottomTitle } : {}),
    borderStyle: "single",
    borderColor: toneColor(p, "border"),
    titleColor: toneColor(p, "dim"),
  });
  pane.onMouseDown = () => onMouseDown?.();
  return pane;
}

export function setPaneFocus(box: BoxRenderable, focused: boolean, p: Palette): void {
  box.borderColor = toneColor(p, focused ? "accent" : "border");
  box.titleColor = toneColor(p, focused ? "accent" : "dim");
}

export function navCommands(view: ListView, afterMove?: (cursor: number) => void): Record<string, () => void> {
  const run = (fn: () => void): (() => void) => () => {
    fn();
    afterMove?.(view.cursor);
  };
  return {
    "list.up": run(() => view.moveBy(-1)),
    "list.down": run(() => view.moveBy(1)),
    "list.pageUp": run(() => view.page(-1)),
    "list.pageDown": run(() => view.page(1)),
    "list.home": run(() => view.home()),
    "list.end": run(() => view.end()),
  };
}
