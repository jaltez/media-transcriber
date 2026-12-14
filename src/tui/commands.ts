import type { KeyEvent } from "@opentui/core";

/**
 * Single source for keys, the command palette, help, and the status bar
 * hints. Binding lookup prefers the focused pane, then the pane-less context
 * bindings, then the global ones.
 */

export type Context = "global" | "workbench" | "models" | "setup" | "settings";

/** The slice of AppState the availability checks may read. */
export interface AvailabilityState {
  job: { kind: string } | null;
  items: Array<{ status: string }>;
  doctor: { ready: boolean } | null;
  selectedUnavailable?: boolean;
  hasReadyAlternative?: boolean;
}

export interface Command {
  id: string;
  title: string;
  group: "Anywhere" | "Files" | "Queue" | "Options" | "Models" | "Setup" | "Settings";
  /** Palette/hints hide the command when this returns false. */
  available?: (state: AvailabilityState) => boolean;
}

export interface Binding {
  context: Context;
  pane?: string;
  key: string;
  command: string;
}

export const COMMANDS: readonly Command[] = [
  { id: "app.palette", title: "Command palette", group: "Anywhere" },
  { id: "app.help", title: "Help", group: "Anywhere" },
  { id: "app.quit", title: "Quit", group: "Anywhere" },
  { id: "app.nextPane", title: "Next pane", group: "Anywhere" },
  { id: "app.prevPane", title: "Previous pane", group: "Anywhere" },
  { id: "app.escape", title: "Close / back", group: "Anywhere" },
  { id: "screen.transcribe", title: "Go to Transcribe", group: "Anywhere" },
  { id: "screen.enhance", title: "Go to Enhance", group: "Anywhere" },
  { id: "screen.models", title: "Go to Models", group: "Anywhere" },
  { id: "screen.setup", title: "Go to Setup", group: "Anywhere" },
  { id: "screen.settings", title: "Go to Settings", group: "Anywhere" },
  { id: "rail.enter", title: "Focus screen", group: "Anywhere" },
  { id: "list.up", title: "Move up", group: "Anywhere" },
  { id: "list.down", title: "Move down", group: "Anywhere" },
  { id: "list.pageUp", title: "Page up", group: "Anywhere" },
  { id: "list.pageDown", title: "Page down", group: "Anywhere" },
  { id: "list.home", title: "Go to start", group: "Anywhere" },
  { id: "list.end", title: "Go to end", group: "Anywhere" },
  { id: "files.open", title: "Open", group: "Files" },
  { id: "files.parent", title: "Parent folder", group: "Files" },
  { id: "files.toggle", title: "Add or remove", group: "Files" },
  { id: "files.stageAll", title: "Add all files here", group: "Files" },
  { id: "files.showAll", title: "Show all files", group: "Files" },
  { id: "files.search", title: "Search subfolders", group: "Files" },
  { id: "files.reload", title: "Reload folder", group: "Files" },
  { id: "files.goTo", title: "Go to path", group: "Files" },
  { id: "files.paste", title: "Paste paths", group: "Files" },
  { id: "queue.remove", title: "Remove from queue", group: "Queue" },
  { id: "queue.clearFinished", title: "Remove finished", group: "Queue" },
  { id: "queue.clearAll", title: "Clear queue", group: "Queue" },
  { id: "queue.copyPath", title: "Copy path", group: "Queue" },
  { id: "queue.openOutput", title: "Open output", group: "Queue" },
  { id: "queue.view", title: "View result", group: "Queue" },
  { id: "options.previous", title: "Previous value", group: "Options" },
  { id: "options.next", title: "Next value", group: "Options" },
  { id: "options.edit", title: "Edit value", group: "Options" },
  { id: "workbench.fixInSetup", title: "Fix in Setup", group: "Options", available: state => state.doctor !== null && (state.selectedUnavailable ?? !state.doctor.ready) },
  { id: "workbench.useReadyEngine", title: "Switch to ready engine", group: "Options", available: state => state.doctor !== null && state.hasReadyAlternative === true },
  { id: "workbench.logUp", title: "Scroll log up", group: "Options" },
  { id: "workbench.logDown", title: "Scroll log down", group: "Options" },
  { id: "workbench.logToggle", title: "Collapse or expand log", group: "Options" },
  { id: "workbench.shrink", title: "Shrink focused pane", group: "Options" },
  { id: "workbench.widen", title: "Widen focused pane", group: "Options" },
  { id: "run.start", title: "Start", group: "Options", available: state => state.job === null && state.items.some(item => item.status === "pending" || item.status === "failed") },
  { id: "run.rerunAll", title: "Run everything again", group: "Options", available: state => state.job === null && state.items.length > 0 },
  { id: "run.cancel", title: "Stop", group: "Options", available: state => state.job?.kind === "run" },
  { id: "models.scan", title: "Scan for models", group: "Models" },
  { id: "models.deepScan", title: "Deep scan", group: "Models" },
  { id: "models.verify", title: "Verify hashes", group: "Models" },
  { id: "models.download", title: "Download model", group: "Models" },
  { id: "models.delete", title: "Delete cached model", group: "Models" },
  { id: "models.useForRuns", title: "Use for runs", group: "Models" },
  { id: "models.use", title: "Always use this file", group: "Models" },
  { id: "models.copyToCache", title: "Copy into the app cache", group: "Models" },
  { id: "models.forget", title: "Forget the saved path", group: "Models" },
  { id: "models.copyPath", title: "Copy path", group: "Models" },
  { id: "models.openFolder", title: "Open folder", group: "Models" },
  { id: "models.toggleOthers", title: "Other speech models", group: "Models" },
  { id: "job.cancel", title: "Stop the job", group: "Anywhere", available: state => state.job !== null },
  { id: "actions.run", title: "Run action", group: "Anywhere" },
  { id: "setup.open", title: "Install or inspect selected item", group: "Setup" },
  { id: "setup.recheck", title: "Check again", group: "Setup" },
  { id: "setup.install", title: "Install…", group: "Setup", available: state => state.doctor !== null },
  { id: "setup.setDefault", title: "Make default engine", group: "Setup" },
  { id: "setup.copyCommand", title: "Copy a command", group: "Setup" },
  { id: "settings.previous", title: "Previous value", group: "Settings" },
  { id: "settings.next", title: "Next value", group: "Settings" },
  { id: "settings.edit", title: "Edit setting", group: "Settings" },
];
function nav(context: Context, pane: string): Binding[] {
  return [
    { context, pane, key: "up", command: "list.up" },
    { context, pane, key: "k", command: "list.up" },
    { context, pane, key: "down", command: "list.down" },
    { context, pane, key: "j", command: "list.down" },
    { context, pane, key: "pageup", command: "list.pageUp" },
    { context, pane, key: "pagedown", command: "list.pageDown" },
    { context, pane, key: "home", command: "list.home" },
    { context, pane, key: "end", command: "list.end" },
  ];
}

export const BINDINGS: readonly Binding[] = [
  // global
  { context: "global", key: "ctrl+k", command: "app.palette" },
  { context: "global", key: "f1", command: "app.help" },
  { context: "global", key: "?", command: "app.help" },
  { context: "global", key: "1", command: "screen.transcribe" },
  { context: "global", key: "2", command: "screen.enhance" },
  { context: "global", key: "3", command: "screen.models" },
  { context: "global", key: "4", command: "screen.setup" },
  { context: "global", key: "5", command: "screen.settings" },
  { context: "global", key: "q", command: "app.quit" },
  { context: "global", key: "ctrl+c", command: "app.quit" },
  { context: "global", key: "c", command: "job.cancel" },
  { context: "global", key: "tab", command: "app.nextPane" },
  { context: "global", key: "shift+tab", command: "app.prevPane" },
  // global: rail
  { context: "global", pane: "rail", key: "up", command: "list.up" },
  { context: "global", pane: "rail", key: "k", command: "list.up" },
  { context: "global", pane: "rail", key: "down", command: "list.down" },
  { context: "global", pane: "rail", key: "j", command: "list.down" },
  { context: "global", pane: "rail", key: "home", command: "list.home" },
  { context: "global", pane: "rail", key: "end", command: "list.end" },
  { context: "global", pane: "rail", key: "return", command: "rail.enter" },
  { context: "global", pane: "rail", key: "space", command: "rail.enter" },
  { context: "global", pane: "rail", key: "right", command: "rail.enter" },
  { context: "global", pane: "rail", key: "l", command: "rail.enter" },
  // workbench: files
  ...nav("workbench", "files"),
  { context: "workbench", pane: "files", key: "return", command: "files.open" },
  { context: "workbench", pane: "files", key: "l", command: "files.open" },
  { context: "workbench", pane: "files", key: "right", command: "files.open" },
  { context: "workbench", pane: "files", key: "h", command: "files.parent" },
  { context: "workbench", pane: "files", key: "left", command: "files.parent" },
  { context: "workbench", pane: "files", key: "backspace", command: "files.parent" },
  { context: "workbench", pane: "files", key: "space", command: "files.toggle" },
  { context: "workbench", pane: "files", key: "a", command: "files.stageAll" },
  { context: "workbench", pane: "files", key: "t", command: "files.showAll" },
  { context: "workbench", pane: "files", key: "/", command: "files.search" },
  { context: "workbench", pane: "files", key: "g", command: "files.reload" },
  { context: "workbench", pane: "files", key: "d", command: "files.goTo" },
  { context: "workbench", pane: "files", key: "p", command: "files.paste" },
  // workbench: queue
  ...nav("workbench", "queue"),
  { context: "workbench", pane: "queue", key: "space", command: "queue.remove" },
  { context: "workbench", pane: "queue", key: "x", command: "queue.remove" },
  { context: "workbench", pane: "queue", key: "return", command: "queue.remove" },
  { context: "workbench", pane: "queue", key: "a", command: "queue.clearFinished" },
  { context: "workbench", pane: "queue", key: "X", command: "queue.clearAll" },
  { context: "workbench", pane: "queue", key: "y", command: "queue.copyPath" },
  { context: "workbench", pane: "queue", key: "o", command: "queue.openOutput" },
  { context: "workbench", pane: "queue", key: "v", command: "queue.view" },
  // workbench: options
  ...nav("workbench", "options"),
  { context: "workbench", pane: "options", key: "left", command: "options.previous" },
  { context: "workbench", pane: "options", key: "right", command: "options.next" },
  { context: "workbench", pane: "options", key: "return", command: "options.edit" },
  // workbench: no pane
  { context: "workbench", key: "r", command: "run.start" },
  { context: "workbench", key: "R", command: "run.rerunAll" },
  { context: "workbench", key: "c", command: "run.cancel" },
  { context: "workbench", key: "F", command: "workbench.fixInSetup" },
  { context: "workbench", key: "S", command: "workbench.useReadyEngine" },
  { context: "workbench", key: "L", command: "workbench.logToggle" },
  { context: "workbench", key: "o", command: "queue.openOutput" },
  { context: "workbench", key: "v", command: "queue.view" },
  { context: "workbench", key: "escape", command: "app.escape" },
  // workbench: log
  ...nav("workbench", "log"),
  // workbench: pane sizing ([ / ] on the focused pane)
  { context: "workbench", pane: "files", key: "[", command: "workbench.shrink" },
  { context: "workbench", pane: "files", key: "]", command: "workbench.widen" },
  { context: "workbench", pane: "queue", key: "[", command: "workbench.shrink" },
  { context: "workbench", pane: "queue", key: "]", command: "workbench.widen" },
  { context: "workbench", pane: "options", key: "[", command: "workbench.shrink" },
  { context: "workbench", pane: "options", key: "]", command: "workbench.widen" },
  // models
  ...nav("models", "list"),
  { context: "models", pane: "list", key: "backspace", command: "models.delete" },
  ...nav("models", "actions"),
  { context: "models", pane: "actions", key: "return", command: "actions.run" },
  { context: "models", key: "r", command: "models.scan" },
  { context: "models", key: "D", command: "models.deepScan" },
  { context: "models", key: "v", command: "models.verify" },
  { context: "models", key: "d", command: "models.download" },
  { context: "models", key: "X", command: "models.delete" },
  { context: "models", key: "s", command: "models.useForRuns" },
  { context: "models", key: "u", command: "models.use" },
  { context: "models", key: "C", command: "models.copyToCache" },
  { context: "models", key: "f", command: "models.forget" },
  { context: "models", key: "y", command: "models.copyPath" },
  { context: "models", key: "o", command: "models.openFolder" },
  { context: "models", key: "x", command: "models.toggleOthers" },
  { context: "models", key: "c", command: "job.cancel" },
  { context: "models", key: "escape", command: "app.escape" },
  // setup
  ...nav("setup", "list"),
  { context: "setup", pane: "list", key: "return", command: "setup.open" },
  ...nav("setup", "actions"),
  { context: "setup", pane: "actions", key: "return", command: "actions.run" },
  { context: "setup", key: "r", command: "setup.recheck" },
  { context: "setup", key: "i", command: "setup.install" },
  { context: "setup", key: "d", command: "setup.setDefault" },
  { context: "setup", key: "y", command: "setup.copyCommand" },
  { context: "setup", key: "c", command: "job.cancel" },
  { context: "setup", key: "escape", command: "app.escape" },
  // settings
  ...nav("settings", "list"),
  { context: "settings", pane: "list", key: "left", command: "settings.previous" },
  { context: "settings", pane: "list", key: "right", command: "settings.next" },
  { context: "settings", pane: "list", key: "return", command: "settings.edit" },
  { context: "settings", key: "c", command: "job.cancel" },
  { context: "settings", key: "escape", command: "app.escape" },
];

export function normalizeKey(key: KeyEvent): string {
  if (key.ctrl === true && key.name && key.name.length === 1) {
    return `ctrl+${key.name.toLowerCase()}`;
  }
  if (key.name === "tab") return key.shift === true ? "shift+tab" : "tab";
  if (key.name === "enter") return "return";
  const named = [
    "return", "escape", "up", "down", "left", "right", "backspace",
    "pageup", "pagedown", "home", "end", "space", "f1",
  ];
  const name = key.name ?? "";
  if (named.includes(name)) return name;
  if (name === "slash") return key.shift === true ? "?" : "/";
  if (name.length === 1) return key.shift === true ? name.toUpperCase() : name;
  return name;
}

export function lookup(context: Context, pane: string | undefined, key: string): Command | undefined {
  const id =
    (pane !== undefined
      ? BINDINGS.find(b => b.key === key && b.context === context && b.pane === pane)?.command
      : undefined)
    ?? (pane !== undefined
      ? BINDINGS.find(b => b.key === key && b.context === "global" && b.pane === pane)?.command
      : undefined)
    ?? BINDINGS.find(b => b.key === key && b.context === context && b.pane === undefined)?.command
    ?? BINDINGS.find(b => b.key === key && b.context === "global" && b.pane === undefined)?.command;
  if (!id) return undefined;
  return COMMANDS.find(command => command.id === id);
}

type HintRow = [key: string, title: string];

const HINTS: Record<string, HintRow[]> = {
  "workbench:files": [
    ["space", "Add"], ["enter", "Open"], ["/", "Search"], ["tab", "Panes"],
    ["↑↓", "Move"], ["a", "Add all"], ["t", "All files"], ["d", "Go to"], ["p", "Paste"],
  ],
  "workbench:queue": [
    ["space", "Remove"], ["X", "Clear"], ["v", "View"], ["o", "Open output"], ["y", "Copy path"], ["↑↓", "Move"],
  ],
  "workbench:options": [
    ["←→", "Change"], ["enter", "Edit"], ["r", "Start"], ["R", "Rerun all"], ["[ ]", "Size"], ["↑↓", "Move"],
  ],
  "workbench:log": [["↑↓", "Scroll"], ["L", "Fold"], ["home/end", "Ends"]],
  "models:list": [
    ["d", "Download"], ["s", "Use"], ["r", "Scan"], ["D", "Deep"],
    ["v", "Verify"], ["C", "Cache"], ["X", "Delete"], ["x", "Others"], ["↑↓", "Move"],
  ],
  "models:actions": [["↑↓", "Move"], ["enter", "Run"], ["tab", "Back"]],
  "setup:actions": [["↑↓", "Move"], ["enter", "Run"], ["tab", "Back"]],
  "setup:list": [
    ["enter", "Install or check"], ["r", "Check again"], ["d", "Make default"], ["y", "Copy command"], ["↑↓", "Move"],
  ],
  "settings:list": [["←→", "Change"], ["enter", "Edit"], ["↑↓", "Move"]],
};

export function hintsFor(
  context: Context,
  pane: string | undefined,
  availability?: AvailabilityState,
): Array<{ key: string; title: string }> {
  if (pane === "rail") {
    const railHints: Array<{ key: string; title: string }> = [
      { key: "↑↓", title: "Switch" },
      { key: "enter", title: "Focus" },
      { key: "1-5", title: "Jump" },
      { key: "q", title: "Quit" },
    ];
    if (availability?.job) railHints.unshift({ key: "c", title: "Stop" });
    railHints.unshift({ key: "ctrl+k", title: "commands" });
    return railHints;
  }
  const rows = pane !== undefined ? HINTS[`${context}:${pane}`] : undefined;
  const result = (rows ?? []).map(([key, title]) => ({ key, title }));
  if (
    availability
    && context === "workbench"
    && (pane === "files" || pane === "queue")
    && availability.job === null
    && availability.items.some(item => item.status === "pending" || item.status === "failed")
  ) {
    result.unshift({ key: "r", title: "Start" });
  }
  if (availability?.job) {
    result.unshift({ key: "c", title: "Stop" });
  }
  if (!result.some(hint => hint.key === "tab")) {
    result.splice(Math.min(3, result.length), 0, { key: "tab", title: "Panes" });
  }
  result.unshift({ key: "ctrl+k", title: "commands" });
  return result;
}

export function helpSections(): Array<{ title: string; rows: Array<{ keys: string[]; title: string }> }> {
  const groups = new Map<string, Map<string, string[]>>();
  for (const binding of BINDINGS) {
    const command = COMMANDS.find(candidate => candidate.id === binding.command);
    if (!command) continue;
    let rows = groups.get(command.group);
    if (!rows) {
      rows = new Map();
      groups.set(command.group, rows);
    }
    const keys = rows.get(command.id) ?? [];
    if (!keys.includes(binding.key)) keys.push(binding.key);
    rows.set(command.id, keys);
  }
  return [...groups.entries()].map(([title, rows]) => ({
    title,
    rows: [...rows.entries()].map(([id, keys]) => ({
      keys,
      title: COMMANDS.find(command => command.id === id)?.title ?? id,
    })),
  }));
}
