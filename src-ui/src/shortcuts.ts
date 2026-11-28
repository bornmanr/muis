/**
 * Keyboard shortcut resolution. Pure: given a key event shape, return
 * the action the chrome should take (or null). Keeps the binding table
 * in one place and testable.
 */

export type ShortcutAction =
  | { type: "new-tab" }
  | { type: "close-tab" }
  | { type: "focus-search" }
  | { type: "focus-terminal" }
  | { type: "open-settings" }
  | { type: "command-palette" }
  | { type: "toggle-snor" }
  | { type: "switch-tab"; index: number }
  | { type: "cycle-tab"; delta: number }
  | { type: "cycle-session"; delta: number }
  | { type: "toggle-preview" }
  | { type: "focus-preview" }
  | { type: "inbox" }
  | { type: "next-waiting" }
  | { type: "zoom-in" }
  | { type: "zoom-out" }
  | { type: "zoom-reset" }
  | { type: "scale-up" }
  | { type: "scale-down" }
  | { type: "close-overlay" };

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey?: boolean;
}

/** Actions that carry no parameters, so a chord override maps cleanly. */
const SIMPLE_ACTIONS = new Set([
  "new-tab",
  "close-tab",
  "focus-search",
  "focus-terminal",
  "open-settings",
  "command-palette",
  "toggle-snor",
  "toggle-preview",
  "focus-preview",
  "inbox",
  "next-waiting",
  "zoom-in",
  "zoom-out",
  "zoom-reset",
  "scale-up",
  "scale-down",
  "close-overlay",
]);

const MODS = new Set(["ctrl", "control", "shift", "alt", "meta", "cmd", "super"]);

/** Whether a keyboard event matches a chord like "ctrl+shift+w". */
export function matchesChord(e: KeyLike, chord: string): boolean {
  const parts = chord.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  const key = [...parts].reverse().find((p) => !MODS.has(p));
  if (!key) return false;
  const want = (names: string[]): boolean => parts.some((p) => names.includes(p));
  if (!!e.ctrlKey !== want(["ctrl", "control"])) return false;
  if (!!e.shiftKey !== want(["shift"])) return false;
  if (!!e.altKey !== want(["alt"])) return false;
  if (!!e.metaKey !== want(["meta", "cmd", "super"])) return false;
  const k = (e.key ?? "").toLowerCase();
  const code = (e.code ?? "").toLowerCase();
  return k === key || code === key || code === `key${key}`;
}

export function resolveShortcut(e: KeyLike, overrides?: Record<string, string>): ShortcutAction | null {
  if (overrides) {
    for (const [action, chord] of Object.entries(overrides)) {
      if (SIMPLE_ACTIONS.has(action) && matchesChord(e, chord)) {
        return { type: action } as ShortcutAction;
      }
    }
  }
  const key = e.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;
  const plainCtrl = e.ctrlKey && !e.shiftKey && !e.altKey;
  const ctrlShift = e.ctrlKey && e.shiftKey && !e.altKey;

  if (plainCtrl && lower === "t") return { type: "new-tab" };
  if (ctrlShift && lower === "t") return { type: "new-tab" };
  if (ctrlShift && lower === "w") return { type: "close-tab" };
  // ctrl+shift+f is the reliable binding (ctrl+f is consumed by the
  // focused terminal / browser find before the chrome sees it).
  if (ctrlShift && lower === "f") return { type: "focus-search" };
  if (plainCtrl && lower === "f") return { type: "focus-search" };
  if (ctrlShift && key === "F12") return { type: "focus-terminal" };
  if (plainCtrl && key === ",") return { type: "open-settings" };
  if (ctrlShift && lower === "p") return { type: "command-palette" };
  if (ctrlShift && lower === "a") return { type: "toggle-snor" };
  // Browser pane: ctrl+shift+b toggles it, ctrl+shift+u jumps to its address.
  if (ctrlShift && lower === "b") return { type: "toggle-preview" };
  if (ctrlShift && lower === "u") return { type: "focus-preview" };
  // Agents: ctrl+shift+i opens the needs-you queue, ctrl+shift+o jumps to the
  // next waiting tab without opening it.
  if (ctrlShift && lower === "i") return { type: "inbox" };
  if (ctrlShift && lower === "o") return { type: "next-waiting" };
  // Zoom: the terminal font first (ctrl+=/-/0), then the whole window
  // (ctrl+shift+=/-) for reading a TUI from across the room.
  if (e.ctrlKey && !e.altKey && (key === "=" || key === "+" || e.code === "Equal" || e.code === "NumpadAdd")) {
    return { type: e.shiftKey ? "scale-up" : "zoom-in" };
  }
  if (e.ctrlKey && !e.altKey && (key === "-" || key === "_" || e.code === "Minus" || e.code === "NumpadSubtract")) {
    return { type: e.shiftKey ? "scale-down" : "zoom-out" };
  }
  if (e.ctrlKey && !e.altKey && !e.shiftKey && (key === "0" || e.code === "Digit0" || e.code === "Numpad0")) {
    return { type: "zoom-reset" };
  }

  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    const m = /^(?:Digit)?([1-9])$/.exec(e.code ?? "");
    const digit = m ? Number(m[1]) : /^[1-9]$/.test(key) ? Number(key) : 0;
    if (digit > 0) return { type: "switch-tab", index: digit - 1 };
  }

  // Tabs: ctrl+tab forwards, ctrl+shift+tab back.
  if (e.ctrlKey && (key === "Tab" || e.code === "Tab")) {
    return { type: "cycle-tab", delta: e.shiftKey ? -1 : 1 };
  }
  // Sessions: ctrl+page down/up moves between workspaces.
  if (e.ctrlKey && key === "PageDown") return { type: "cycle-session", delta: 1 };
  if (e.ctrlKey && key === "PageUp") return { type: "cycle-session", delta: -1 };

  if (key === "Escape") return { type: "close-overlay" };
  return null;
}
