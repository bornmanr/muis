import { describe, expect, it } from "vitest";
import { bellAction, configFromJSON, defaultConfig, effectiveFontSize, segmentVisible, themeForWorkspace } from "./config";

describe("AppConfig", () => {
  it("defaults to sessions shown, side tabs, system font", () => {
    expect(defaultConfig()).toEqual({
      showSessions: true,
      fontSize: null,
      theme: null,
      scrollback: 50000,
      keybindings: {},
      copyOnSelect: false,
      middleClickPaste: false,
      fontFamily: null,
      cursorStyle: "block",
      cursorBlink: true,
      bell: "none",
      statusbar: {},
      workspaceThemes: {},
      codexStandalone: false,
      snor: {
        modelPath: null,
        serverPath: null,
        contextSize: 8192,
        gpuLayers: 99,
        temperature: 0.2,
        contextLines: 0,
        scrubSecrets: false,
        panelWidth: 380,
      },
      parkAfterMinutes: 30,
    });
    expect(configFromJSON("")).toEqual(defaultConfig());
  });

  it("parses the opt-in standalone Codex toggle", () => {
    expect(configFromJSON('{"codexStandalone":true}').codexStandalone).toBe(true);
    expect(configFromJSON('{"codexStandalone":"yes"}').codexStandalone).toBe(false);
  });

  it("resolves per-workspace themes with a global fallback", () => {    const cfg = configFromJSON('{"theme":"nord","workspaceThemes":{"dev":"dracula"}}');
    expect(themeForWorkspace(cfg, "dev")).toBe("dracula");
    expect(themeForWorkspace(cfg, "other")).toBe("nord");
    expect(configFromJSON('{"workspaceThemes":{"x":5}}').workspaceThemes).toEqual({});
  });

  it("parses and clamps Snor settings", () => {
    const cfg = configFromJSON(
      JSON.stringify({
        snor: {
          modelPath: "  /models/qwen.gguf ",
          serverPath: "",
          contextSize: 10,
          gpuLayers: -4,
          temperature: 3,
          contextLines: 9000,
          panelWidth: 10,
        },
      }),
    );
    expect(cfg.snor.modelPath).toBe("/models/qwen.gguf");
    expect(cfg.snor.serverPath).toBe(null);
    expect(cfg.snor.contextSize).toBe(512);
    expect(cfg.snor.gpuLayers).toBe(0);
    expect(cfg.snor.temperature).toBe(0.2);
    expect(cfg.snor.contextLines).toBe(5000);
    expect(cfg.snor.panelWidth).toBe(280);
    // A junk section keeps the defaults instead of throwing.
    expect(configFromJSON('{"snor":"nope"}').snor).toEqual(defaultConfig().snor);
  });

  it("reads statusbar visibility (absent = shown)", () => {
    const cfg = configFromJSON('{"statusbar":{"clock":false,"git":true,"x":5}}');
    expect(cfg.statusbar).toEqual({ clock: false, git: true });
    expect(segmentVisible(cfg.statusbar, "clock")).toBe(false);
    expect(segmentVisible(cfg.statusbar, "git")).toBe(true);
    expect(segmentVisible(cfg.statusbar, "cwd")).toBe(true);
  });

  it("reads cursor/font/bell settings and rejects junk", () => {
    const cfg = configFromJSON(
      '{"fontFamily":"JetBrains Mono","cursorStyle":"bar","cursorBlink":false,"bell":"visual"}',
    );
    expect(cfg.fontFamily).toBe("JetBrains Mono");
    expect(cfg.cursorStyle).toBe("bar");
    expect(cfg.cursorBlink).toBe(false);
    expect(cfg.bell).toBe("visual");
    expect(configFromJSON('{"cursorStyle":"nope","bell":"loud"}').cursorStyle).toBe("block");
    expect(configFromJSON('{"bell":"loud"}').bell).toBe("none");
  });

  it("maps bell modes to actions", () => {
    expect(bellAction("both")).toEqual({ visual: true, audible: true });
    expect(bellAction("none")).toEqual({ visual: false, audible: false });
    expect(bellAction("visual")).toEqual({ visual: true, audible: false });
    expect(bellAction("audible")).toEqual({ visual: false, audible: true });
  });

  it("reads the clipboard modes", () => {
    const cfg = configFromJSON('{"copyOnSelect":true,"middleClickPaste":true}');
    expect(cfg.copyOnSelect).toBe(true);
    expect(cfg.middleClickPaste).toBe(true);
    expect(configFromJSON('{"copyOnSelect":"yes"}').copyOnSelect).toBe(false);
  });

  it("keeps string keybindings and drops junk", () => {
    expect(configFromJSON('{"keybindings":{"close-tab":"ctrl+q","x":5}}').keybindings).toEqual({
      "close-tab": "ctrl+q",
    });
    expect(configFromJSON('{"keybindings":"nope"}').keybindings).toEqual({});
  });

  it("clamps the scrollback limit", () => {
    expect(configFromJSON('{"scrollback":100}').scrollback).toBe(1000);
    expect(configFromJSON('{"scrollback":999999}').scrollback).toBe(500000);
    expect(configFromJSON('{"scrollback":20000}').scrollback).toBe(20000);
    expect(configFromJSON('{"scrollback":"lots"}').scrollback).toBe(50000);
  });

  it("loads what it saves", () => {
    const cfg = {
      showSessions: false,
      fontSize: 13,
      theme: "nord",
      scrollback: 20000,
      keybindings: { "close-tab": "ctrl+q" },
      copyOnSelect: true,
      middleClickPaste: true,
      fontFamily: "Fira Code",
      cursorStyle: "bar",
      cursorBlink: false,
      bell: "both",
      statusbar: { clock: false },
      workspaceThemes: { dev: "nord" },
      codexStandalone: true,
      snor: {
        modelPath: "/models/qwen.gguf",
        serverPath: "/usr/bin/llama-server",
        contextSize: 4096,
        gpuLayers: 32,
        temperature: 0.7,
        contextLines: 200,
        scrubSecrets: true,
        panelWidth: 420,
      },
      parkAfterMinutes: 45,
    };
    expect(configFromJSON(JSON.stringify(cfg))).toEqual(cfg);
  });

  it("ignores corrupt values field by field, never entirely", () => {
    const cfg = configFromJSON('{"showSessions":"yes","tabsOnTop":1,"fontSize":999}');
    expect(cfg).toEqual(defaultConfig());
  });

  it("reads a theme name and ignores junk", () => {
    expect(configFromJSON('{"theme":"nord"}').theme).toBe("nord");
    expect(configFromJSON('{"theme":5}').theme).toBeNull();
    expect(configFromJSON("").theme).toBeNull();
  });

  it("rejects non-JSON outright so corruption is visible", () => {
    expect(() => configFromJSON("{nope")).toThrow();
  });

  it("resolves the effective font size", () => {
    expect(effectiveFontSize(defaultConfig())).toBe(12);
    expect(effectiveFontSize({ ...defaultConfig(), fontSize: 14 })).toBe(14);
  });
});
