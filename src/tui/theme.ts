import { RGBA } from "@opentui/core";
import type { QueueItemStatus } from "./pure/queue.js";

export type ScreenId = "transcribe" | "enhance" | "models" | "setup" | "settings";

export type Tone = "fg" | "dim" | "accent" | "ok" | "warn" | "err" | "border" | "cursorBg" | "hoverBg" | "buttonFg" | "overlayBg";

export interface Palette {
  fg: string;
  dim: string;
  accent: string;
  ok: string;
  warn: string;
  err: string;
  border: string;
  cursorBg: string;
  hoverBg: string;
  buttonFg: string;
  overlayBg: string;
}

/** Colors follow the terminal (light or dark); `auto` falls back to dark. */
export const PALETTES: Record<"dark" | "light", Palette> = {
  dark: {
    fg: "#c8cdd3",
    dim: "#6f7882",
    accent: "#56b6c2",
    ok: "#98c379",
    warn: "#e5c07b",
    err: "#e06c75",
    border: "#4b5263",
    cursorBg: "#2c313a",
    hoverBg: "#23272e",
    buttonFg: "#10151a",
    overlayBg: "#1b1f24",
  },
  light: {
    fg: "#24292f",
    dim: "#5f6a76",
    accent: "#0b7285",
    ok: "#2b8a3e",
    warn: "#9c6b00",
    err: "#c92a2a",
    border: "#aab4bf",
    cursorBg: "#d7dee6",
    hoverBg: "#e6ebf0",
    buttonFg: "#ffffff",
    overlayBg: "#f6f8fa",
  },
};

export function resolveTheme(setting: "auto" | "dark" | "light", terminal: "dark" | "light" | null): "dark" | "light" {
  if (setting === "auto") return terminal ?? "dark";
  return setting;
}

export function toneColor(palette: Palette, tone: Tone): RGBA {
  return RGBA.fromHex(palette[tone]);
}

/** Symbols: all common monospace glyphs, no emoji. */
export const SYM = {
  navActive: "▌",
  cursor: "❯",
  folder: "▸",
  ok: "✓",
  failed: "✗",
  running: "▶",
  warning: "▲",
  pending: "○",
  unsupported: "·",
  addable: "+",
  cyclePrev: "◀",
  cycleNext: "▶",
  stop: "■",
  on: "●",
  off: "○",
  ellipsis: "…",
  meterFull: "█",
  meterEmpty: "░",
  separator: " · ",
} as const;

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** Status glyph + tone for queue rows. */
export function glyphFor(status: QueueItemStatus): { glyph: string; tone: Tone } {
  switch (status) {
    case "running":
      return { glyph: SYM.running, tone: "accent" };
    case "done":
      return { glyph: SYM.ok, tone: "ok" };
    case "failed":
      return { glyph: SYM.failed, tone: "err" };
    default:
      return { glyph: SYM.pending, tone: "dim" };
  }
}

export interface NavEntry {
  id: ScreenId;
  icon: string;
  label: string;
  key: string;
}

export const NAV: ReadonlyArray<NavEntry> = [
  { id: "transcribe", icon: "✎", label: "Transcribe", key: "1" },
  { id: "enhance", icon: "♪", label: "Enhance", key: "2" },
  { id: "models", icon: "▤", label: "Models", key: "3" },
  { id: "setup", icon: "✚", label: "Setup", key: "4" },
  { id: "settings", icon: "◈", label: "Settings", key: "5" },
];
