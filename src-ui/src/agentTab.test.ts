import { describe, expect, it } from "vitest";
import {
  enterSequence,
  opencodeCommand,
  powershellQuote,
  cmdQuote,
  shellFamily,
  shellQuote,
  tabTitleFor,
} from "./agentTab";

describe("shellQuote", () => {
  it("wraps plain text", () => {
    expect(shellQuote("add pagination")).toBe("'add pagination'");
  });

  it("escapes embedded single quotes instead of ending the string", () => {
    expect(shellQuote("it's done")).toBe("'it'\\''s done'");
    expect(shellQuote("'; rm -rf ~")).toBe("''\\''; rm -rf ~'");
    expect(shellQuote("$(whoami) `id`")).toBe("'$(whoami) `id`'");
  });

  it("keeps newlines inside the quotes", () => {
    expect(shellQuote("a\nb")).toBe("'a\nb'");
  });
});

describe("opencodeCommand", () => {
  it("uses the prompt flag and quotes the task", () => {
    expect(opencodeCommand("  add pagination  ")).toBe("opencode --prompt 'add pagination'");
  });

  it("survives quotes and substitutions", () => {
    expect(opencodeCommand("don't `rm` it")).toBe("opencode --prompt 'don'\\''t `rm` it'");
  });

  it("quotes for the shell that will receive the line", () => {
    expect(shellFamily("C:\\Windows\\System32\\cmd.exe")).toBe("cmd");
    expect(shellFamily("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("powershell");
    expect(shellFamily("/usr/bin/fish")).toBe("posix");
    expect(opencodeCommand("it's", "cmd.exe")).toBe(`opencode --prompt "it's"`);
    expect(opencodeCommand("it's", "powershell.exe")).toBe("opencode --prompt 'it''s'");
    expect(powershellQuote("a'b")).toBe("'a''b'");
    expect(cmdQuote('say "hi"')).toBe('"say \\"hi\\""');
  });

  it("submits with CR so PowerShell/PSReadLine accepts the line", () => {
    expect(enterSequence()).toBe("\r");
  });
});

describe("tabTitleFor", () => {
  it("takes the first line and collapses spaces", () => {
    expect(tabTitleFor("  add   pagination\nthen tests")).toBe("add pagination");
  });

  it("truncates long tasks", () => {
    const title = tabTitleFor("x".repeat(80));
    expect(title.length).toBe(40);
    expect(title.endsWith("…")).toBe(true);
  });

  it("falls back when the task is blank", () => {
    expect(tabTitleFor("   ")).toBe("Agent");
  });
});
