import { describe, expect, it } from "vitest";
import {
  agentCommandKind,
  agentKindOf,
  bindReportedAgent,
  codexResume,
  codexResumeLast,
  dirsCompatible,
  isOpencodeCommand,
  isOpencodeTitle,
  isRestorableAgent,
  isAgentResumeCommand,
  isUuidSessionId,
  latchPatch,
  normalizeDir,
  opencodeTitleFromLabel,
  pickCodexSession,
  pickNewCodexSession,
  pickSessionByTitle,
  planCodexRestore,
  projectIdForTab,
  resolveCodexSession,
  resolveRestoreSession,
  restoreQueue,
  sameDir,
  shouldClearAgentOnCommandEnd,
  validSessionId,
  validSessionIdFor,
  wantsAgentFallback,
  type AgentSessionInfo,
  applyAgentReport,
  isInjectedResume,
  tabForReport,
} from "./agentSessions";
import type { Tab, Workspace } from "./sessions";

const tab = (over: Partial<Tab> = {}): Tab => ({
  id: "t1",
  title: "Terminal 1",
  cwd: "/home/user/project",
  ...over,
});

const session = (over: Partial<AgentSessionInfo> = {}): AgentSessionInfo => ({
  id: "ses_abc123",
  title: "Fix the clock",
  directory: "/home/user/project",
  ...over,
});

describe("agent session ids and directories", () => {
  it("accepts only ses_ plus alphanumerics", () => {
    expect(validSessionId("ses_abc123")).toBe(true);
    expect(validSessionId("ses_")).toBe(false);
    expect(validSessionId("abc123")).toBe(false);
    expect(validSessionId("ses_ab-c")).toBe(false);
    expect(validSessionId("ses_ab\nrm")).toBe(false);
    expect(validSessionId(null)).toBe(false);
  });

  it("normalizes and compares directories by prefix", () => {
    expect(normalizeDir("/a/b///")).toBe("/a/b");
    expect(normalizeDir("")).toBe("");
    expect(dirsCompatible("/a/b", "/a/b/")).toBe(true);
    expect(dirsCompatible("/a/b/c", "/a/b")).toBe(true);
    expect(dirsCompatible("/a/b", "/a/bc")).toBe(false);
    expect(dirsCompatible("", "/a/b")).toBe(false);
  });
});

describe("latchPatch", () => {
  it("latches a valid id and its directory", () => {
    expect(latchPatch(tab(), "ses_abc123", "/home/user/project")).toEqual({
      agentKind: "opencode",
      agentSession: "ses_abc123",
      agentSessionDir: "/home/user/project",
    });
  });

  it("accepts a directory-less report from the TUI route", () => {
    expect(latchPatch(tab(), "ses_abc123", null)).toEqual({
      agentKind: "opencode",
      agentSession: "ses_abc123",
    });
  });

  it("latches a codex uuid from the notify payload", () => {
    const id = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";
    expect(latchPatch(tab(), id, "/home/user/project", "codex")).toEqual({
      agentKind: "codex",
      agentSession: id,
      agentSessionDir: "/home/user/project",
    });
    expect(latchPatch(tab(), id, null)).toEqual({
      agentKind: "codex",
      agentSession: id,
    });
  });

  it("rejects invalid ids and a different project", () => {
    expect(latchPatch(tab(), "nope", null)).toBeNull();
    expect(latchPatch(tab(), "ses_abc123", "/other/project")).toBeNull();
    expect(latchPatch(tab(), "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa", "/other/project")).toBeNull();
  });

  it("does nothing when the same session and directory are already set", () => {
    const t = tab({ agentSession: "ses_abc123", agentSessionDir: "/home/user/project" });
    expect(latchPatch(t, "ses_abc123", "/home/user/project")).toBeNull();
    expect(latchPatch(t, "ses_abc123", null)).toBeNull();
    // A newly learned directory is still worth saving.
    expect(latchPatch(tab({ agentSession: "ses_abc123" }), "ses_abc123", "/home/user/project"))
      .toEqual({
        agentKind: "opencode",
        agentSession: "ses_abc123",
        agentSessionDir: "/home/user/project",
      });
  });
});

describe("agent command recognition", () => {
  it("recognizes opencode directly and through wrappers", () => {
    expect(isOpencodeCommand("opencode")).toBe(true);
    expect(isOpencodeCommand("/usr/local/bin/opencode")).toBe(true);
    expect(isOpencodeCommand("sudo -E opencode --session ses_x")).toBe(true);
    expect(isOpencodeCommand("FOO=1 exec opencode")).toBe(true);
    expect(isOpencodeCommand("env FOO=bar opencode")).toBe(true);
  });

  it("keeps a session through the idle fallback and clears on a real end", () => {
    expect(shouldClearAgentOnCommandEnd(true, "opencode --session ses_x")).toBe(true);
    expect(shouldClearAgentOnCommandEnd(false, "opencode --session ses_x")).toBe(false);
    expect(shouldClearAgentOnCommandEnd(true, "ls")).toBe(false);
  });

  it("does not match opencode in arguments or filenames", () => {
    expect(isOpencodeCommand("cat opencode.log")).toBe(false);
    expect(isOpencodeCommand("echo opencode")).toBe(false);
    expect(isOpencodeCommand("")).toBe(false);
    expect(isOpencodeCommand(null)).toBe(false);
  });
});

describe("opencode title parsing", () => {
  it("strips the route prefix and truncation ellipsis", () => {
    expect(isOpencodeTitle("OC | Fix the clock")).toBe(true);
    expect(isOpencodeTitle("~/project")).toBe(false);
    expect(opencodeTitleFromLabel("OC | Fix the clock")).toBe("Fix the clock");
    expect(opencodeTitleFromLabel("OC | A very long title that was trun…")).toBe(
      "A very long title that was trun",
    );
  });

  it("picks an exact title in the tab's directory before a prefix", () => {
    const sessions = [
      session({ id: "ses_prefix", title: "Fix the clock again" }),
      session({ id: "ses_exact", title: "Fix the clock" }),
      session({ id: "ses_other", title: "Fix the clock", directory: "/elsewhere" }),
      session({ id: "ses_prefix2", title: "Fix the clockwork" }),
      session({ id: "ses_older", title: "An older chat" }),
    ];
    expect(pickSessionByTitle(sessions, "OC | Fix the clock", "/home/user/project")).toBe(
      "ses_exact",
    );
    expect(pickSessionByTitle(sessions, "OC | An older ch", "/home/user/project")).toBe(
      "ses_older",
    );
    expect(pickSessionByTitle(sessions, "OC | Nope", "/home/user/project")).toBeNull();
  });
});

describe("resolveRestoreSession", () => {
  const sessions = [
    session({ id: "ses_exact", title: "Fix the clock" }),
    session({ id: "ses_older", title: "An older chat" }),
  ];

  it("prefers the exact stored id", () => {
    expect(resolveRestoreSession(tab({ agentSession: "ses_older" }), sessions)).toBe("ses_older");
  });

  it("falls back to the title when the stored id is gone", () => {
    expect(
      resolveRestoreSession(
        tab({ agentSession: "ses_deleted", agentTitle: "Fix the clock" }),
        sessions,
      ),
    ).toBe("ses_exact");
  });

  it("never launches a deleted session that also has no title match", () => {
    expect(resolveRestoreSession(tab({ agentSession: "ses_deleted" }), sessions)).toBeNull();
  });

  it("does not launch a session from another directory", () => {
    expect(
      resolveRestoreSession(
        tab({ cwd: "/elsewhere", agentSession: "ses_exact" }),
        sessions,
      ),
    ).toBeNull();
  });

  it("does nothing for a plain shell tab", () => {
    expect(resolveRestoreSession(tab(), sessions)).toBeNull();
  });
});

describe("worktree sessions", () => {
  const main = "/home/user/project";
  const worktree = "/home/user/.worktrees/project-feature";
  const projectId = "proj_1";

  it("resumes a stored id whose session moved into a worktree", () => {
    const sessions = [
      session({ id: "ses_main", projectId }),
      session({ id: "ses_wt", directory: worktree, projectId }),
    ];
    expect(
      resolveRestoreSession(tab({ agentSession: "ses_wt", agentSessionDir: main }), sessions),
    ).toBe("ses_wt");
  });

  it("uses the single project id when every session moved to a worktree", () => {
    const sessions = [session({ id: "ses_wt", directory: worktree, projectId })];
    expect(resolveRestoreSession(tab({ agentSession: "ses_wt" }), sessions)).toBe("ses_wt");
  });

  it("still rejects an id from another project", () => {
    const sessions = [
      session({ id: "ses_main", projectId }),
      session({ id: "ses_foreign", directory: "/other/repo", projectId: "proj_2" }),
    ];
    expect(resolveRestoreSession(tab({ agentSession: "ses_foreign" }), sessions)).toBeNull();
  });

  it("matches a title in a worktree of the same project", () => {
    const sessions = [session({ id: "ses_wt", directory: worktree, projectId })];
    expect(pickSessionByTitle(sessions, "OC | Fix the clock", main)).toBe("ses_wt");
  });

  it("infers the tab project from a directory match, then a single id", () => {
    expect(
      projectIdForTab([session({ id: "ses_wt", directory: worktree, projectId })], main),
    ).toBe(projectId);
    expect(
      projectIdForTab(
        [
          session({ id: "ses_main", projectId: "proj_1" }),
          session({ id: "ses_other", directory: "/x", projectId: "proj_2" }),
        ],
        main,
      ),
    ).toBe("proj_1");
    expect(projectIdForTab([session({ id: "ses_a" })], main)).toBeNull();
  });
});

describe("codex sessions", () => {
  const id = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";
  const older = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fb";
  const sessions = [
    session({ id, title: "", directory: "/home/user/project" }),
    session({ id: older, title: "", directory: "/home/user/project" }),
    session({ id: "01a120a6-e4a2-7440-ac83-f3bbbc58f4fc", title: "", directory: "/other" }),
  ];

  it("accepts only UUIDs for codex and keeps opencode ids separate", () => {
    expect(isUuidSessionId(id)).toBe(true);
    expect(isUuidSessionId("ses_abc")).toBe(false);
    expect(validSessionIdFor("codex", id)).toBe(true);
    expect(validSessionIdFor("codex", "ses_abc")).toBe(false);
    expect(validSessionIdFor("opencode", "ses_abc")).toBe(true);
    expect(validSessionIdFor("opencode", id)).toBe(false);
  });

  it("resumes a latched id exactly and does not hand it to opencode", () => {
    const t = tab({ agentKind: "codex" as const, agentSession: id });
    expect(resolveCodexSession(t, sessions)).toBe(id);
    expect(resolveRestoreSession(t, sessions)).toBeNull();
  });

  it("falls back to the newest unclaimed session in the tab directory", () => {
    const t = tab({ agentKind: "codex" as const });
    expect(pickCodexSession(sessions, t.cwd)).toBe(id);
    expect(pickCodexSession(sessions, t.cwd, new Set([id]))).toBe(older);
    expect(resolveCodexSession(t, sessions, new Set([id]))).toBe(older);
  });

  it("never picks a session from another directory", () => {
    expect(pickCodexSession(sessions, "/elsewhere")).toBeNull();
  });

  it("builds the exact resume command", () => {
    expect(codexResume(id)).toBe(`codex --no-daemon resume ${id}`);
    expect(codexResumeLast()).toBe("codex --no-daemon resume --last");
    // The standalone form still reads as a codex launch for the tab binding.
    expect(agentCommandKind(codexResume(id))).toBe("codex");
    expect(agentCommandKind(codexResumeLast())).toBe("codex");
    // A resume line keeps the session; a fresh launch starts a new chat.
    expect(isAgentResumeCommand("codex", codexResume(id))).toBe(true);
    expect(isAgentResumeCommand("codex", codexResumeLast())).toBe(true);
    expect(isAgentResumeCommand("codex", "codex")).toBe(false);
    expect(isAgentResumeCommand("opencode", "opencode --session ses_x")).toBe(true);
    expect(isAgentResumeCommand("opencode", "opencode")).toBe(false);
  });

  it("binds a fresh codex launch to the rollout it just created", () => {
    const launchedAt = 1_000_000;
    const list: AgentSessionInfo[] = [
      { id, title: "new", directory: "/repo", modified: launchedAt + 800 },
      {
        id: "01a120a6-e4a2-7440-ac83-f3bbbc58f4fb",
        title: "old",
        directory: "/repo",
        modified: launchedAt - 60_000,
      },
      {
        id: "01a120a6-e4a2-7440-ac83-f3bbbc58f4fc",
        title: "other dir",
        directory: "/elsewhere",
        modified: launchedAt + 900,
      },
    ];
    expect(pickNewCodexSession(list, "/repo", launchedAt)).toBe(id);
    // An already claimed rollout is not stolen by a sibling tab.
    expect(
      pickNewCodexSession(list, "/repo", launchedAt, new Set([id])),
    ).toBeNull();
    // Nothing written since the launch: leave the tab alone.
    expect(pickNewCodexSession(list.slice(1), "/repo", launchedAt)).toBeNull();
  });

  it("recognizes codex and claude command lines, including Windows shims", () => {
    expect(agentCommandKind("codex")).toBe("codex");
    expect(agentCommandKind("codex resume 01a1")).toBe("codex");
    expect(agentCommandKind("C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd")).toBe("codex");
    expect(agentCommandKind('"C:\\Program Files\\nodejs\\codex.cmd" resume 01a1')).toBe("codex");
    expect(agentCommandKind("claude --continue")).toBe("claude");
    expect(agentCommandKind("opencode --session ses_x")).toBe("opencode");
    expect(agentCommandKind("cat codex.log")).toBeNull();
    expect(shouldClearAgentOnCommandEnd(true, "codex resume 01a1")).toBe(true);
  });

  it("recognizes package runners and nested shells", () => {
    expect(agentCommandKind("npx --yes @openai/codex resume 01a1")).toBe("codex");
    expect(agentCommandKind("npm exec -- codex")).toBe("codex");
    expect(agentCommandKind("pnpm dlx claude")).toBe("claude");
    expect(agentCommandKind('cmd.exe /c "codex resume 01a1"')).toBe("codex");
    expect(agentCommandKind('powershell -Command "opencode --session ses_x"')).toBe("opencode");
    expect(agentCommandKind("npm run test")).toBeNull();
  });

  it("plans a restore without letting one tab steal another's saved chat", () => {
    const saved = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";
    const unclaimed = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fb";
    const list = [
      session({ id: saved, title: "Saved", directory: "/home/user/project" }),
      session({ id: unclaimed, title: "Newer", directory: "/home/user/project" }),
    ];
    // The saved id wins even though a newer chat exists.
    expect(planCodexRestore(tab({ agentKind: "codex", agentSession: saved }), list, new Set([saved])))
      .toEqual({ status: "exact", id: saved });
    // Id-less tab: one reserved chat leaves exactly one candidate.
    expect(planCodexRestore(tab({ agentKind: "codex" }), list, new Set([saved])))
      .toEqual({ status: "inferred", id: unclaimed });
    // Two unclaimed chats for one folder is ambiguous, not "pick the newest".
    expect(planCodexRestore(tab({ agentKind: "codex" }), list))
      .toMatchObject({ status: "ambiguous" });
  });

  it("distinguishes deleted chats and an unavailable listing", () => {
    const saved = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";
    expect(planCodexRestore(tab({ agentKind: "codex", agentSession: saved }), []))
      .toEqual({ status: "deleted", id: saved });
    expect(planCodexRestore(tab({ agentKind: "codex", agentSession: saved }), null))
      .toEqual({ status: "exact", id: saved });
    expect(planCodexRestore(tab({ agentKind: "codex" }), null))
      .toEqual({ status: "unavailable" });
  });

  it("accepts a direct hook report after the shell moved directories", () => {
    expect(latchPatch(tab(), "ses_abc123", "/elsewhere", "opencode")).toBeNull();
    expect(latchPatch(tab(), "ses_abc123", "/elsewhere", "opencode", true)).toEqual({
      agentKind: "opencode",
      agentSession: "ses_abc123",
      agentSessionDir: "/elsewhere",
    });
  });

  it("infers the kind from an old stored id", () => {
    expect(agentKindOf(tab({ agentSession: "ses_x" }))).toBe("opencode");
    expect(agentKindOf(tab({ agentSession: id }))).toBe("codex");
    expect(agentKindOf(tab())).toBeNull();
  });

  it("compares Windows paths case-insensitively and slash-agnostically", () => {
    expect(dirsCompatible("C:\\Users\\Me\\Project", "c:/users/me/project/")).toBe(true);
    expect(dirsCompatible("C:\\Users\\Me\\Project\\sub", "c:/users/me/project")).toBe(true);
    expect(dirsCompatible("\\\\server\\share\\a", "//SERVER/share/a")).toBe(true);
    expect(dirsCompatible("/home/Me", "/home/me")).toBe(false);
    expect(normalizeDir("c:\\Users\\Me")).toBe("C:/Users/Me");
    expect(sameDir("C:\\Users\\Me", "c:/users/me/")).toBe(true);
    expect(sameDir("/a/b", "/a/b/c")).toBe(false);
  });
});

describe("restoreQueue", () => {
  const ws = (id: string, active: number, tabs: Tab[]): Workspace => ({
    id,
    name: id,
    dir: "/p",
    tabs,
    active,
  });

  it("queues only tabs with agent metadata", () => {
    const workspaces = [
      ws("a", 0, [
        tab({ id: "plain" }),
        tab({ id: "exact", agentSession: "ses_x" }),
        tab({ id: "title", agentTitle: "Fix the clock" }),
      ]),
    ];
    expect(restoreQueue(workspaces, 0).map((e) => e.tabId)).toEqual(["exact", "title"]);
    expect(isRestorableAgent(tab())).toBe(false);
    expect(isRestorableAgent(tab({ agentSession: "ses_x" }))).toBe(true);
  });

  it("orders the visible tab, the current workspace, then the rest", () => {
    const workspaces = [
      ws("a", 1, [
        tab({ id: "a0" }),
        tab({ id: "a1", agentSession: "ses_a1" }),
        tab({ id: "a2", agentSession: "ses_a2" }),
      ]),
      ws("b", 0, [tab({ id: "b0", agentSession: "ses_b0" })]),
    ];
    expect(restoreQueue(workspaces, 0).map((e) => e.tabId)).toEqual(["a1", "a2", "b0"]);
  });

  it("never resurrects a closed tab", () => {
    const closed = tab({ id: "gone", agentSession: "ses_gone" });
    const workspaces = [ws("a", 0, [tab({ id: "kept", agentSession: "ses_kept" })])];
    // The closed tab simply is not in the store anymore.
    expect(workspaces[0].tabs).not.toContain(closed);
    expect(restoreQueue(workspaces, 0).map((e) => e.tabId)).toEqual(["kept"]);
  });
});

describe("applyAgentReport", () => {
  const workspaces = (): Workspace[] => [{
    id: "w1",
    name: "home",
    dir: "/p",
    active: 0,
    tabs: [tab({
      agentSession: "ses_old",
      agentSessionDir: "/home/user/project",
      agentTitle: "Old",
    })],
  }];

  it("latches a new exact session and keeps the title for fallback", () => {
    const ws = workspaces();
    expect(applyAgentReport(ws, "t1", "ses_new", "/home/user/project")).toBe("latched");
    expect(ws[0].tabs[0].agentSession).toBe("ses_new");
    expect(ws[0].tabs[0].agentKind).toBe("opencode");
    expect(ws[0].tabs[0].agentSessionDir).toBe("/home/user/project");
    expect(ws[0].tabs[0].agentTitle).toBe("Old");
  });

  it("latches a codex thread without the old opencode metadata", () => {
    const ws = workspaces();
    const id = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";
    expect(applyAgentReport(ws, "t1", id, "/home/user/project", "codex")).toBe("latched");
    expect(ws[0].tabs[0].agentKind).toBe("codex");
    expect(ws[0].tabs[0].agentSession).toBe(id);
  });

  it("clears session and title when opencode goes home", () => {
    const ws = workspaces();
    expect(applyAgentReport(ws, "t1", null, null)).toBe("cleared");
    expect(ws[0].tabs[0].agentSession).toBeUndefined();
    expect(ws[0].tabs[0].agentSessionDir).toBeUndefined();
    expect(ws[0].tabs[0].agentTitle).toBeUndefined();
    expect(ws[0].tabs[0].agentKind).toBeUndefined();
    // Clearing twice changes nothing.
    expect(applyAgentReport(ws, "t1", null, null)).toBe("ignored");
  });

  it("ignores unknown tabs, invalid ids, and other directories", () => {
    const ws = workspaces();
    expect(applyAgentReport(ws, "missing", "ses_x", null)).toBe("ignored");
    expect(applyAgentReport(ws, "t1", "bad", null)).toBe("ignored");
    expect(applyAgentReport(ws, "t1", "ses_x", "/elsewhere")).toBe("ignored");
    expect(ws[0].tabs[0].agentSession).toBe("ses_old");
  });
});

describe("tabForReport", () => {
  const workspaces = (): Workspace[] => [
    {
      id: "w1",
      name: "server",
      dir: "/srv",
      active: 0,
      tabs: [tab({ id: "t-server", agentSession: undefined })],
    },
    {
      id: "w2",
      name: "work",
      dir: "/p",
      active: 0,
      tabs: [
        tab({ id: "t10", agentSession: "ses_a" }),
        tab({ id: "t11", agentSession: "ses_b" }),
      ],
    },
  ];

  it("uses the session when the tab id points at a stale server tab", () => {
    // The plugin inherits the shared server's MUIS_TAB_ID (t-server), but the
    // notification is about ses_b.
    expect(tabForReport(workspaces(), "t-server", "ses_b")?.id).toBe("t11");
  });

  it("falls back to the tab id when no tab shows that session", () => {
    expect(tabForReport(workspaces(), "t10", "ses_gone")?.id).toBe("t10");
  });

  it("falls back to the tab id when there is no session at all", () => {
    expect(tabForReport(workspaces(), "t10", null)?.id).toBe("t10");
  });

  it("keeps the tab id when it already shows that session", () => {
    expect(tabForReport(workspaces(), "t11", "ses_b")?.id).toBe("t11");
  });

  it("returns undefined when neither route matches", () => {
    expect(tabForReport(workspaces(), "t-missing", "ses_missing")).toBeUndefined();
  });
});

describe("isInjectedResume", () => {
  it("matches the resume line muis typed, ignoring surrounding space", () => {
    const injected = "opencode --session ses_abc";
    expect(isInjectedResume(injected, "opencode --session ses_abc")).toBe(true);
    expect(isInjectedResume(injected, " opencode --session ses_abc ")).toBe(true);
  });

  it("never matches a real command or a missing record", () => {
    const injected = "opencode --session ses_abc";
    expect(isInjectedResume(injected, "opencode")).toBe(false);
    expect(isInjectedResume(injected, "opencode --session ses_other")).toBe(false);
    expect(isInjectedResume(undefined, "opencode --session ses_abc")).toBe(false);
    expect(isInjectedResume(injected, null)).toBe(false);
  });
});

describe("bindReportedAgent", () => {
  const codexId = "01a120a6-e4a2-7440-ac83-f3bbbc58f4fa";

  it("tags the tab from the agent's own terminal report", () => {
    const t = tab();
    expect(bindReportedAgent(t, "codex")).toBe(true);
    expect(t.agentKind).toBe("codex");
    expect(t.agentSession).toBeUndefined();
  });

  it("drops a session that belongs to the agent being replaced", () => {
    const t = tab({
      agentKind: "opencode",
      agentSession: "ses_abc",
      agentSessionDir: "/home/user/project",
      agentTitle: "Fix the clock",
    });
    expect(bindReportedAgent(t, "codex")).toBe(true);
    expect(t.agentKind).toBe("codex");
    expect(t.agentSession).toBeUndefined();
    expect(t.agentSessionDir).toBeUndefined();
    expect(t.agentTitle).toBeUndefined();
  });

  it("reports no change for the same agent or an unknown label", () => {
    const t = tab({ agentKind: "codex", agentSession: codexId });
    expect(bindReportedAgent(t, "codex")).toBe(false);
    expect(bindReportedAgent(t, "aider")).toBe(false);
    expect(bindReportedAgent(t, null)).toBe(false);
    expect(t.agentKind).toBe("codex");
    expect(t.agentSession).toBe(codexId);
  });
});

describe("wantsAgentFallback", () => {
  it("shows the agent name when the command or the live report names it", () => {
    expect(wantsAgentFallback("codex", "codex resume --last", false, null)).toBe(true);
    // fish on Veldmuis emits OSC 133 without the command text.
    expect(wantsAgentFallback("codex", null, false, null)).toBe(true);
    expect(wantsAgentFallback("claude", null, false, "")).toBe(true);
  });

  it("yields to a manual name, a conversation title or another agent", () => {
    expect(wantsAgentFallback("codex", "codex", true, null)).toBe(false);
    expect(wantsAgentFallback("codex", "codex", false, "Fix the clock")).toBe(false);
    expect(wantsAgentFallback("codex", "opencode", false, null)).toBe(false);
    expect(wantsAgentFallback("opencode", null, false, null)).toBe(false);
    expect(wantsAgentFallback(null, null, false, null)).toBe(false);
  });
});
