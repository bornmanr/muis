import { describe, expect, it } from "vitest";
import {
  SNOR_MAX_ATTACHED_CHARS,
  SNOR_MAX_CONTEXT_CHARS,
  SNOR_MAX_ACTION_TEXT,
  SNOR_MAX_SAVED_TURNS,
  buildSessionsCard,
  describeSnorStep,
  parseSnorPlan,
  snorWaitDecision,
  buildSnorContext,
  estimateSnorTokens,
  formatBytes,
  scrubSecrets,
  parseSnorHistory,
  parseSnorSlash,
  planSnorRequest,
  serializeSnorHistory,
  snorModelName,
  snorPrompt,
  snorStateLabel,
  tailLines,
  type SnorTurn,
} from "./snor";

describe("snor context", () => {
  it("attaches tab, cwd, and the requested scrollback tail", () => {
    const ctx = buildSnorContext({
      tabTitle: "build",
      cwd: "/repo",
      scrollback: ["a", "b", "c"],
      maxLines: 2,
    });
    expect(ctx.chips).toEqual(["tab: build", "cwd: /repo", "2 scrollback lines"]);
    expect(ctx.text).toContain("tab: build");
    expect(ctx.text).toContain("cwd: /repo");
    expect(ctx.text).toContain("b\nc");
    expect(ctx.text).not.toContain("a\nb");
  });

  it("honours maxLines = 0 and an empty tab", () => {
    expect(buildSnorContext({ scrollback: ["x"], maxLines: 0 })).toEqual({
      chips: [],
      text: "",
    });
  });

  it("caps oversized context from the end", () => {
    const ctx = buildSnorContext({
      cwd: "/repo",
      scrollback: Array.from({ length: 500 }, (_, i) => `line ${i} ${"x".repeat(40)}`),
      maxLines: 500,
    });
    expect(ctx.text.length).toBeLessThanOrEqual(SNOR_MAX_CONTEXT_CHARS);
    expect(ctx.text.startsWith("|")).toBe(false);
    expect(ctx.text).toContain("line 499");
  });

  it("composes the prompt and keeps it clean without context", () => {
    expect(snorPrompt("  hi  ", "")).toBe("hi");
    expect(snorPrompt("hi", "ctx")).toBe("hi\n\nctx");
  });

  it("tails lines defensively", () => {
    expect(tailLines([], 5)).toEqual([]);
    expect(tailLines(["a"], -1)).toEqual([]);
    expect(tailLines(["a", "b"], 10)).toEqual(["a", "b"]);
  });
});

describe("snor slash commands", () => {
  it("recognizes the read-only commands and their optional argument", () => {
    expect(parseSnorSlash("/git")).toEqual({ command: "git", arg: "" });
    expect(parseSnorSlash("  /GIT  ")).toEqual({ command: "git", arg: "" });
    expect(parseSnorSlash("/git summarize the diff")).toEqual({
      command: "git",
      arg: "summarize the diff",
    });
    expect(parseSnorSlash("/docs")).toEqual({ command: "docs", arg: "" });
    expect(parseSnorSlash("/file docs/plan.md")).toEqual({
      command: "file",
      arg: "docs/plan.md",
    });
    expect(parseSnorSlash("/todos")).toEqual({ command: "todos", arg: "" });
    expect(parseSnorSlash("/sessions which ones touch docs?")).toEqual({
      command: "sessions",
      arg: "which ones touch docs?",
    });
  });

  it("leaves prompts and unknown commands alone", () => {
    expect(parseSnorSlash("what changed?")).toBeNull();
    expect(parseSnorSlash("/rm -rf /")).toBeNull();
    expect(parseSnorSlash("")).toBeNull();
  });
});

describe("snor secrets", () => {
  it("masks known token shapes and credential lines", () => {
    const text = [
      "key AKIAABCDEFGHIJKLMNOP here",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      "api_key=supersecretvalue",
      "https://user:hunter2@example.com/path",
      "safe: value",
    ].join("\n");
    const out = scrubSecrets(text);
    expect(out).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(out).not.toContain("supersecretvalue");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("safe: value");
    expect(out).toContain("[redacted]");
  });

  it("applies scrubbing to attached context only when enabled", () => {
    const input = {
      cwd: "/repo",
      scrollback: ["password = hunter2"],
      maxLines: 5,
    };
    expect(buildSnorContext(input).text).toContain("hunter2");
    expect(buildSnorContext({ ...input, scrub: true }).text).not.toContain("hunter2");
  });
});

describe("snor history", () => {
  it("saves prompts and answers but never terminal context", () => {
    const turns: SnorTurn[] = [
      { role: "user", text: "why?", context: "secret scrollback" },
      { role: "assistant", text: "because" },
    ];
    const json = serializeSnorHistory([["w1", turns]]);
    expect(json).not.toContain("secret scrollback");
    expect(json).not.toContain("context");
    expect(parseSnorHistory(json)).toEqual({
      conversations: {
        w1: [
          { role: "user", text: "why?" },
          { role: "assistant", text: "because" },
        ],
      },
    });
  });

  it("drops empty assistant placeholders, empty conversations, and junk", () => {
    const json = serializeSnorHistory([
      ["a", [{ role: "user", text: "hi" }, { role: "assistant", text: "  " }]],
      ["b", [{ role: "assistant", text: "" }]],
    ]);
    expect(parseSnorHistory(json).conversations).toEqual({ a: [{ role: "user", text: "hi" }] });
    expect(parseSnorHistory("not json")).toEqual({ conversations: {} });
    expect(parseSnorHistory("")).toEqual({ conversations: {} });
    expect(parseSnorHistory('{"conversations":[]}')).toEqual({ conversations: {} });
    expect(
      parseSnorHistory(
        '{"conversations":{"w":[{"role":"system","text":"x"},{"role":"user","text":5},{"role":"assistant","text":"ok"}]}}',
      ).conversations,
    ).toEqual({ w: [{ role: "assistant", text: "ok" }] });
    expect(parseSnorHistory('{"conversations":{"w":"nope"}}')).toEqual({ conversations: {} });
  });

  it("caps long conversations to the newest turns", () => {
    const turns: SnorTurn[] = Array.from({ length: SNOR_MAX_SAVED_TURNS + 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `t${i}`,
    }));
    const saved = parseSnorHistory(serializeSnorHistory([["w", turns]])).conversations.w;
    expect(saved).toHaveLength(SNOR_MAX_SAVED_TURNS);
    expect(saved[saved.length - 1].text).toBe(`t${turns.length - 1}`);
  });
});

describe("snor request budget", () => {
  const turns = (): SnorTurn[] => [
    { role: "user", text: "first", context: "first context" },
    { role: "assistant", text: "first answer" },
    { role: "user", text: "second", context: "second context" },
  ];

  it("attaches context to the newest turn only", () => {
    const plan = planSnorRequest({ turns: turns(), system: "system" });
    expect(plan.messages).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second\n\nsecond context" },
    ]);
    expect(plan.dropped).toBe(0);
    expect(plan.clipped).toBe(0);
  });

  it("skips empty assistant placeholders", () => {
    const plan = planSnorRequest({
      turns: [...turns(), { role: "assistant", text: "" }],
      system: "",
    });
    expect(plan.messages[plan.messages.length - 1]).toEqual({
      role: "user",
      content: "second\n\nsecond context",
    });
    expect(plan.messages).toHaveLength(3);
  });

  it("caps a single attached context", () => {
    const plan = planSnorRequest({
      turns: [{ role: "user", text: "read this", context: "x".repeat(40000) }],
      system: "",
    });
    expect(plan.clipped).toBe(40000 - SNOR_MAX_ATTACHED_CHARS);
    expect(plan.messages[0].content).toHaveLength(
      "read this".length + 2 + SNOR_MAX_ATTACHED_CHARS,
    );
  });

  it("drops the oldest turns once history no longer fits", () => {
    const plan = planSnorRequest({
      turns: [
        { role: "user", text: "a".repeat(4000), context: "old context" },
        { role: "assistant", text: "b".repeat(4000) },
        { role: "user", text: "newest" },
      ],
      system: "system",
      ctxSize: 2048,
    });
    // Budget is 2048 - 1024 answer - 256 margin - 2 system tokens.
    expect(plan.messages).toEqual([{ role: "user", content: "newest" }]);
    expect(plan.dropped).toBe(2);
  });

  it("always sends the newest turn and clips it instead of failing", () => {
    const plan = planSnorRequest({
      turns: [{ role: "user", text: "prompt", context: "y".repeat(8000) }],
      system: "",
      ctxSize: 200,
    });
    expect(plan.messages).toHaveLength(1);
    expect(plan.messages[0].content).toContain("prompt");
    expect(plan.messages[0].content.length).toBeLessThan(200 * 4);
    expect(plan.clipped).toBeGreaterThan(0);
  });

  it("estimates tokens from text length", () => {
    expect(estimateSnorTokens("")).toBe(0);
    expect(estimateSnorTokens("abcd")).toBe(1);
    expect(estimateSnorTokens("abcde")).toBe(2);
  });
});

describe("snor labels", () => {
  it("shows the model file name only", () => {
    expect(snorModelName("/models/qwen.gguf")).toBe("qwen.gguf");
    expect(snorModelName("C:\\models\\qwen.gguf")).toBe("qwen.gguf");
    expect(snorModelName("")).toBe("not configured");
    expect(snorModelName(null)).toBe("not configured");
  });

  it("maps engine states to short labels", () => {
    expect(snorStateLabel("ready")).toBe("ready");
    expect(snorStateLabel("streaming")).toBe("answering…");
    expect(snorStateLabel("weird")).toBe("weird");
    expect(snorStateLabel(undefined)).toBe("stopped");
  });

  it("formats catalog sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KiB");
    expect(formatBytes(1117320736)).toBe("1.04 GiB");
    expect(formatBytes(5027783488)).toBe("4.68 GiB");
  });
});

describe("snor sessions card", () => {
  it("lists every session, its tabs and the agent state", () => {
    const card = buildSessionsCard({
      sessions: [
        {
          name: "muis",
          dir: "/home/x/Projects/muis",
          active: true,
          tabs: [
            { id: "t2", title: "Terminal 2", cwd: "/home/x/Projects/muis", state: "working", active: true },
            { id: "t3", title: "fish", cwd: "/home/x" },
          ],
        },
        {
          name: "veldmuis",
          dir: "/home/x/Projects/veldmuis",
          tabs: [{ id: "t5", title: "agent", cwd: "/home/x/Projects/veldmuis", state: "blocked" }],
        },
      ],
    });
    expect(card.chips).toEqual(["2 sessions", "3 tabs"]);
    expect(card.text).toContain("muis sessions (2), 3 tabs total:");
    expect(card.text).toContain("- muis (2 tabs, current) — /home/x/Projects/muis");
    expect(card.text).toContain("  * t2 Terminal 2 — /home/x/Projects/muis — working");
    expect(card.text).toContain("  - t3 fish — /home/x");
    expect(card.text).toContain("- veldmuis (1 tab) — /home/x/Projects/veldmuis");
    expect(card.text).toContain("  - t5 agent — /home/x/Projects/veldmuis — blocked");
  });

  it("says so when there is nothing to summarise", () => {
    expect(buildSessionsCard({ sessions: [] })).toEqual({
      chips: ["0 sessions", "0 tabs"],
      text: "muis sessions: none.",
    });
  });

  it("caps sessions and tabs instead of flooding the context", () => {
    const card = buildSessionsCard({
      sessions: Array.from({ length: 10 }, (_, i) => ({
        name: `ws${i}`,
        tabs: Array.from({ length: 8 }, (_, j) => ({ title: `t${j}` })),
      })),
      maxSessions: 2,
      maxTabsPerSession: 3,
    });
    expect(card.text).toContain("… 8 more sessions");
    expect(card.text.split("… 5 more tabs").length - 1).toBe(2);
  });
});

describe("snor actions", () => {
  it("pulls one action out of the reply and keeps the rest", () => {
    const parsed = parseSnorPlan(
      'Tab t3 is blocked. I would resend the prompt.\n\n```json\n{"do":"send","tab":"t3","text":"continue"}\n```',
    );
    expect(parsed.steps).toEqual([{ do: "send", tab: "t3", text: "continue" }]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.text).toBe("Tab t3 is blocked. I would resend the prompt.");
  });

  it("leaves ordinary code fences and plain JSON alone", () => {
    const reply = 'Run this:\n\n```sh\ncargo test\n```\n\n{"do":"send"}';
    expect(parseSnorPlan(reply)).toEqual({ text: reply, steps: [] });
    const unrelated = '```json\n{"name":"x"}\n```';
    expect(parseSnorPlan(unrelated)).toEqual({ text: unrelated, steps: [] });
  });

  it("reports a block it cannot trust instead of running it", () => {
    const unknown = parseSnorPlan('```json\n{"do":"rm","tab":"t3"}\n```');
    expect(unknown.steps).toEqual([]);
    expect(unknown.error).toMatch(/unknown action/);
    expect(unknown.text).toBe("");

    const long = parseSnorPlan(
      '```json\n' + JSON.stringify({ do: "send", tab: "t3", text: "x".repeat(SNOR_MAX_ACTION_TEXT + 1) }) + '\n```',
    );
    expect(long.steps).toEqual([]);
    expect(long.error).toMatch(/longer than/);
  });

  it("validates each verb", () => {
    expect(parseSnorPlan('```json\n{"do":"tab","session":"muis","cwd":"/repo"}\n```').steps).toEqual([
      { do: "tab", session: "muis", cwd: "/repo" },
    ]);
    expect(parseSnorPlan('```json\n{"do":"focus","tab":"t3"}\n```').steps).toEqual([
      { do: "focus", tab: "t3" },
    ]);
    expect(parseSnorPlan('```json\n{"do":"send","tab":" ","text":"x"}\n```').error).toMatch(/tab is required/);
    expect(parseSnorPlan('```json\n{"do":"tab"}\n```').error).toMatch(/session is required/);
  });

  it("accepts a plan of steps and enforces the budget", () => {
    const plan = parseSnorPlan(
      'Asking, waiting, then reading.\n```json\n{"steps":[' +
        '{"do":"send","tab":"t3","text":"status?"},' +
        '{"do":"wait","tab":"t3","timeout":30},' +
        '{"do":"read","tab":"t3","lines":40}]}\n```',
    );
    expect(plan.error).toBeUndefined();
    expect(plan.steps).toHaveLength(3);
    expect(plan.steps[1]).toEqual({ do: "wait", tab: "t3", timeout: 30 });
    expect(plan.steps[2]).toEqual({ do: "read", tab: "t3", lines: 40 });
    expect(plan.text).toBe("Asking, waiting, then reading.");

    const tooMany = parseSnorPlan(
      '```json\n{"steps":[' + Array(7).fill('{"do":"focus","tab":"t3"}').join(",") + ']}\n```',
    );
    expect(tooMany.steps).toEqual([]);
    expect(tooMany.error).toMatch(/limit is 6/);
  });

  it("describes a step for the approval card", () => {
    expect(describeSnorStep({ do: "send", tab: "t3", text: "x" })).toBe("send a line to tab t3");
    expect(describeSnorStep({ do: "read", tab: "t3", lines: 40 })).toBe("read the last 40 lines of tab t3");
    expect(describeSnorStep({ do: "wait", tab: "t3", timeout: 30 })).toBe("wait up to 30s for tab t3");
    expect(describeSnorStep({ do: "tab", session: "muis", cwd: "/repo" })).toBe(
      "open a tab in session muis at /repo",
    );
    expect(describeSnorStep({ do: "focus", tab: "t2" })).toBe("focus tab t2");
  });
});

describe("snor wait decision", () => {
  const base = { baseline: 1000, lastAt: 1000, quietFor: 0, remaining: 30_000, timeout: 45 };

  it("keeps waiting while the agent is working", () => {
    expect(snorWaitDecision({ ...base, state: "working", lastAt: 2000 })).toEqual({ done: false });
    expect(snorWaitDecision({ ...base, state: "working", remaining: 0 })).toEqual({
      done: true,
      note: "still working after 45s",
    });
  });

  it("finishes as soon as the agent leaves working", () => {
    expect(snorWaitDecision({ ...base, state: "blocked" })).toEqual({
      done: true,
      note: "agent is blocked",
    });
    expect(snorWaitDecision({ ...base, state: "idle" })).toEqual({
      done: true,
      note: "agent is idle",
    });
  });

  it("needs new output before calling it quiet", () => {
    // Output older than the baseline is not an answer.
    expect(snorWaitDecision({ ...base, lastAt: 900, quietFor: 0 })).toEqual({ done: false });
    expect(snorWaitDecision({ ...base, lastAt: 2500, quietFor: 1600 })).toEqual({
      done: true,
      note: "output went quiet",
    });
  });

  it("reports the timeout honestly", () => {
    expect(snorWaitDecision({ ...base, remaining: 0 })).toEqual({
      done: true,
      note: "no new output within 45s",
    });
    expect(snorWaitDecision({ ...base, lastAt: 2000, remaining: 0 })).toEqual({
      done: true,
      note: "still busy after 45s",
    });
  });
});
