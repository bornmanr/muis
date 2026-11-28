import { describe, expect, it } from "vitest";
import { resolveShortcut, matchesChord, type KeyLike } from "./shortcuts";

function key(over: Partial<KeyLike>): KeyLike {
  return { key: "", ctrlKey: false, shiftKey: false, altKey: false, ...over };
}

describe("chord overrides", () => {
  it("matches modifiers and key exactly", () => {
    expect(matchesChord(key({ key: "w", ctrlKey: true, shiftKey: true }), "ctrl+shift+w")).toBe(true);
    expect(matchesChord(key({ key: "w", ctrlKey: true }), "ctrl+shift+w")).toBe(false);
    expect(matchesChord(key({ key: "q", ctrlKey: true }), "ctrl+q")).toBe(true);
  });

  it("returns overridden actions before the defaults", () => {
    const overrides = { "close-tab": "ctrl+q", "new-tab": "ctrl+shift+n" };
    expect(resolveShortcut(key({ key: "q", ctrlKey: true }), overrides)).toEqual({ type: "close-tab" });
    expect(resolveShortcut(key({ key: "n", ctrlKey: true, shiftKey: true }), overrides)).toEqual({
      type: "new-tab",
    });
    // No override for this chord -> falls through to the built-in mapping.
    expect(resolveShortcut(key({ key: "q", ctrlKey: true }))).toBeNull();
  });
});

describe("resolveShortcut", () => {
  it("maps tab and window chords", () => {
    expect(resolveShortcut(key({ key: "t", ctrlKey: true }))).toEqual({ type: "new-tab" });
    expect(resolveShortcut(key({ key: "t", ctrlKey: true, shiftKey: true }))).toEqual({ type: "new-tab" });
    expect(resolveShortcut(key({ key: "w", ctrlKey: true, shiftKey: true }))).toEqual({ type: "close-tab" });
    expect(resolveShortcut(key({ key: "F12", ctrlKey: true, shiftKey: true }))).toEqual({ type: "focus-terminal" });
    expect(resolveShortcut(key({ key: ",", ctrlKey: true }))).toEqual({ type: "open-settings" });
    expect(resolveShortcut(key({ key: "p", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "command-palette",
    });
  });

  it("focuses search with ctrl+shift+f (and ctrl+f as a fallback)", () => {
    expect(resolveShortcut(key({ key: "f", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "focus-search",
    });
    expect(resolveShortcut(key({ key: "f", ctrlKey: true }))).toEqual({ type: "focus-search" });
  });

  it("switches tabs with alt+digit using either key or code", () => {
    expect(resolveShortcut(key({ key: "3", altKey: true }))).toEqual({ type: "switch-tab", index: 2 });
    expect(resolveShortcut(key({ key: "¡", code: "Digit3", altKey: true }))).toEqual({
      type: "switch-tab",
      index: 2,
    });
  });

  it("cycles sessions with ctrl+page down/up", () => {
    expect(resolveShortcut(key({ key: "PageDown", ctrlKey: true }))).toEqual({
      type: "cycle-session",
      delta: 1,
    });
    expect(resolveShortcut(key({ key: "PageUp", ctrlKey: true }))).toEqual({
      type: "cycle-session",
      delta: -1,
    });
  });

  it("toggles the browser pane with ctrl+shift+b", () => {
    expect(resolveShortcut(key({ key: "b", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "toggle-preview",
    });
    expect(resolveShortcut(key({ key: "u", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "focus-preview",
    });
    expect(resolveShortcut(key({ key: "b", ctrlKey: true }))).toBeNull();
    // Both chords are overridable like any other chrome action.
    expect(
      resolveShortcut(key({ key: "o", ctrlKey: true, shiftKey: true }), {
        "toggle-preview": "ctrl+shift+o",
      }),
    ).toEqual({ type: "toggle-preview" });
  });

  it("cycles tabs with ctrl+tab and ctrl+shift+tab", () => {
    // Real events carry key "Tab"; accept code "Tab" too.
    expect(resolveShortcut(key({ key: "Tab", ctrlKey: true }))).toEqual({ type: "cycle-tab", delta: 1 });
    expect(resolveShortcut(key({ key: "Tab", code: "Tab", ctrlKey: true }))).toEqual({
      type: "cycle-tab",
      delta: 1,
    });
    expect(resolveShortcut(key({ key: "Tab", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "cycle-tab",
      delta: -1,
    });
  });

  it("toggles the Snor panel with ctrl+shift+a", () => {
    expect(resolveShortcut(key({ key: "a", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "toggle-snor",
    });
    expect(resolveShortcut(key({ key: "a", ctrlKey: true }))).toBeNull();
  });

  it("reports escape and ignores plain keys", () => {
    expect(resolveShortcut(key({ key: "Escape" }))).toEqual({ type: "close-overlay" });
    expect(resolveShortcut(key({ key: "a" }))).toBeNull();
  });

  it("opens the needs-you queue and cycles waiting tabs", () => {
    expect(resolveShortcut(key({ key: "i", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "inbox",
    });
    expect(resolveShortcut(key({ key: "o", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "next-waiting",
    });
  });

  it("zooms the terminal font and the whole window separately", () => {
    expect(resolveShortcut(key({ key: "=", ctrlKey: true, code: "Equal" }))).toEqual({
      type: "zoom-in",
    });
    expect(resolveShortcut(key({ key: "+", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "scale-up",
    });
    expect(resolveShortcut(key({ key: "-", ctrlKey: true, code: "Minus" }))).toEqual({
      type: "zoom-out",
    });
    expect(resolveShortcut(key({ key: "_", ctrlKey: true, shiftKey: true }))).toEqual({
      type: "scale-down",
    });
    expect(resolveShortcut(key({ key: "0", ctrlKey: true, code: "Digit0" }))).toEqual({
      type: "zoom-reset",
    });
  });
});
