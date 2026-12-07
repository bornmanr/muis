// muis-plugin v12
// muis opencode server plugin: notify muis when a turn finishes or when
// opencode pauses for input, so the tab gets the waiting mark + toast, and
// report the exact session id as a fallback when the TUI plugin is
// unavailable.
//
// It also reports the other direction: an admitted prompt, a replied
// permission, or a replied/cancelled form mean opencode picked the work back
// up, so muis clears the tab's waiting mark. The mark therefore survives merely
// looking at the tab and only goes when the user replies or the tab closes.
//
// The `muis_open_url` tool lets the agent show a preview in muis's browser
// pane, docked next to the terminal it is driving.
//
// Each event also becomes a lifecycle report (`muis-agent report`), which is
// what drives the tab's real state: `working` while a turn runs, `blocked`
// when opencode is waiting on a permission or a form, `done` when the turn
// ends, `idle` when the user cancels it. The state follows the execution
// lifecycle, not only user prompts: a queued or auto-continued turn also
// reports `working`, so the tab cannot keep claiming the previous turn is
// done. Only a reply carries `--resumed`, which is what clears a needs-you
// mark; background executions must not. Notifications still drive toasts; the
// state report is what lets the chrome say *why* a tab is waiting instead of
// only that it finished.
//
// Every report carries the opencode session id. The server plugin runs in
// the shared `opencode serve` process, so `MUIS_TAB_ID` there belongs to
// whichever tab started that server; only the session id identifies the tab
// that is actually waiting. muis routes by session first, then by tab.
//
// Installed by muis at ~/.config/opencode/plugins/muis.js. opencode 2.x only
// loads a plugin from that directory when the module default-exports a
// definition with an `id` and a `setup` function, so the V1
// `export const MuisPlugin = async ({ $ }) => hooks` shape no longer loads.
// There is no Bun `$` in the V2 plugin context, so helpers are spawned
// directly; nothing waits on them.
//
// opencode 2.3 removed the `session.idle` event from normal turns: a turn
// now ends with `session.execution.succeeded|failed|interrupted`. A question
// or permission request pauses the turn without ending it, so it never
// produces a completion event at all; `form.created` and `permission.asked`
// are the only signals that the tab is waiting for the user.
//
// It calls the `muis-notify` and `muis-agent` binaries, which muis ships and
// routes back to the tab via MUIS_TAB_ID (injected into every pty). No-op
// when muis is not running. The "muis-plugin" marker lets muis safely update
// its own file.

import { spawn } from "node:child_process";

/** Events this plugin keeps state for or turns into notifications. */
/** Events that mean the user answered and the agent is working again. */
const REPLY_EVENTS = ["permission.replied", "form.replied", "form.cancelled"];

/**
 * How often an active execution re-reports `working`. muis expires an
 * unreported working state after 90s so a crashed agent cannot look busy
 * forever; a real turn must outlive that clock, including a long silent
 * model step with no output to feed the terminal.
 */
export const WORKING_BEAT_MS = 40_000;

export const SESSION_EVENTS = [
  "session.created",
  "session.renamed",
  "session.deleted",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "form.created",
  "form.replied",
  "form.cancelled",
  "permission.asked",
  "permission.replied",
  "todo.updated",
];

/**
 * Whether a helper needs to go through the Windows shell. Node joins the
 * command and its arguments without quoting when a shell is used, so a URL
 * carrying `&` would be split by cmd.exe. Only `.cmd`/`.bat` shims need that
 * path: the packaged helpers are executables, and a bare name like
 * `muis-agent` is resolved by CreateProcess, which appends `.exe`.
 */
export function needsShell(command, platform = process.platform) {
  return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

/** Quote one argument for cmd.exe; only used on the shell path. */
export function quoteForCmd(arg) {
  if (!/[ \t&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/** Spawn a muis helper with the right shell decision for its command. */
function spawnHelper(command, args, options) {
  const shell = needsShell(command);
  return spawn(command, shell ? args.map(quoteForCmd) : args, {
    windowsHide: true,
    shell,
    ...options,
  });
}

/** Fire one helper and never block opencode. */
function send(command, args) {
  try {
    const child = spawnHelper(command, args, { stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // muis not running, or the helper is missing: nothing to do.
  }
}

/**
 * Where the agent helper lives: a packaged sidecar (`MUIS_AGENT_BIN`), the
 * single-exe build (`MUIS_BIN` plus its mode flag), or PATH.
 */
export function agentCommand(env = process.env) {
  const agentBin = env.MUIS_AGENT_BIN;
  if (agentBin) return { command: agentBin, args: [] };
  const bin = env.MUIS_BIN;
  return bin
    ? { command: bin, args: ["--muis-agent"] }
    : { command: "muis-agent", args: [] };
}

/** Report a session id to muis (`muis-agent`, or the single-exe build). */
function reportAgent(args) {
  const { command, args: prefix } = agentCommand();
  send(command, [...prefix, ...args]);
}

/** Report a lifecycle state to muis (`muis-agent report`). */
function reportAgentState(args) {
  const { command, args: prefix } = agentCommand();
  send(command, [...prefix, ...args]);
}

/** Best-effort model id from an opencode event, for the tab's tooltip. */
export function modelOf(data) {
  const raw = data?.modelID ?? data?.model?.id ?? data?.model;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "";
}

/**
 * Run one helper and wait for it. Only the tool path waits: a tool that
 * claims the pane opened while muis is closed teaches the model something
 * false, so it needs the exit status.
 */
export function runHelper(command, args) {
  return new Promise((resolve) => {
    let stderr = "";
    let child;
    try {
      child = spawnHelper(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (error) {
      resolve({ ok: false, code: null, reason: String(error?.message ?? error) });
      return;
    }
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 400) stderr += String(chunk);
    });
    child.on("error", (error) =>
      resolve({ ok: false, code: null, reason: String(error?.message ?? error) }),
    );
    child.on("close", (code) => resolve({ ok: code === 0, code, reason: helperReason(stderr) }));
  });
}

/** The useful line of a helper's stderr: its own error, not the usage tail. */
function helperReason(stderr) {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const own = lines.find((line) => line.startsWith("muis-agent:"));
  return (own ?? lines[0] ?? "").slice(0, 200);
}

/**
 * Raise a desktop toast in muis. A packaged muis ships the `muis-notify`
 * sidecar, but a single-binary build exports `MUIS_BIN` and hosts the same
 * command behind its `--muis-notify` mode flag.
 */
function notify(args) {
  const bin = process.env.MUIS_BIN;
  send(bin || "muis-notify", bin ? ["--muis-notify", ...args] : args);
}

/** Project name from a directory, for the notification title. */
function projectOf(directory) {
  return typeof directory === "string" && directory
    ? directory.replace(/\/+$/, "").split("/").pop()
    : "";
}

/** True for absolute http(s) URLs; the pane and the CLI accept only these. */
export function previewUrl(raw) {
  if (typeof raw !== "string") return "";
  const url = raw.trim();
  if (!/^https?:\/\/\S+$/i.test(url)) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.hostname ? url : "";
  } catch {
    return "";
  }
}

/**
 * Ask muis to show a URL in its browser pane (`muis-agent open`). Resolves
 * to null when the helper accepted it, or to a message the model can act on.
 * Delivery is the limit of what we can check: the shell answers no ack, so a
 * muis too old to know `open-url` looks like success here.
 */
async function openUrl(url, session) {
  const args = ["open", url];
  if (typeof session === "string" && session.startsWith("ses_")) {
    args.push("--session", session);
  }
  const { command, args: prefix } = agentCommand();
  const result = await runHelper(command, [...prefix, ...args]);
  if (result.ok) return null;
  const reason = result.reason || "";
  if (/could not reach muis/i.test(reason)) return `Could not open ${url}: muis is not running.`;
  if (result.code === null) {
    return `Could not open ${url}: cannot run ${command}${reason ? ` (${reason})` : ""}.`;
  }
  return `Could not open ${url}: muis-agent exited ${result.code}${reason ? ` (${reason})` : ""}.`;
}

/**
 * Tool definition for the browser pane. The helper is injected so the
 * behavior is testable outside opencode; `execute` returns a short note the
 * model can read back.
 */
export function createPreviewTool({ openUrl: request = openUrl } = {}) {
  return {
    name: "muis_open_url",
    description:
      "Show a URL in muis's browser pane next to the terminal. Use it to preview a dev server or a local HTML page you changed.",
    input: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Absolute http(s) URL, e.g. http://localhost:5173/.",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async execute(args, context) {
      const url = previewUrl(args?.url);
      if (!url) return `muis_open_url needs an http(s) URL, got: ${String(args?.url ?? "")}`;
      try {
        const failure = await request(url, context?.sessionID);
        return failure || `Opened ${url} in the muis browser pane.`;
      } catch (error) {
        return `Could not open ${url}: ${String(error?.message ?? error)}`;
      }
    },
  };
}

/** The permission or action name carried by a `permission.asked` event. */
export function permissionOf(data) {
  const raw = data?.permission ?? data?.action;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Session bookkeeping and the helper calls it triggers. Both helpers are
 * injected so the behavior is testable outside opencode.
 */
export function createMuisPlugin({ reportAgent, notify, reportState = reportAgentState }) {
  // Session id -> { title, directory, parentID }, learned from
  // session.created/renamed (turn events only carry the id), so the
  // notification can name the project and the session.
  const sessions = new Map();
  let lastSession = "";
  // Last lifecycle state sent per session, so a session that emits the same
  // event twice does not re-fire a report.
  const lastState = new Map();
  // Last model seen per session. Execution events carry only the id, so the
  // label from the last event that knew the model is kept for the tooltip.
  const lastModel = new Map();
  // Sessions with a running execution, and the timer that re-reports
  // `working` while it runs. The beat is what makes a long turn stay honest:
  // the UI's 90s expiry is a crash backstop, not a turn length limit.
  const beats = new Map();

  // Server-side navigation is invisible to plugins, so the prompt hook only
  // catches turns. The TUI plugin is the exact source for /resume.
  const report = (id) => {
    if (!id || typeof id !== "string" || !id.startsWith("ses_") || id === lastSession) return;
    const info = sessions.get(id);
    if (info?.parentID) return; // subagent session, not the tab's chat
    lastSession = id;
    const args = ["session", id];
    if (info?.directory) args.push("--dir", info.directory);
    reportAgent(args);
  };

  /** Todo progress is state, not a notification; report it every time. */
  const reportTodos = (id, done, total) => {
    if (!id || typeof id !== "string" || !id.startsWith("ses_")) return;
    const info = sessions.get(id);
    if (info?.parentID) return;
    const args = ["session", id, "--todo-done", String(done), "--todo-total", String(total)];
    if (info?.directory) args.push("--dir", info.directory);
    reportAgent(args);
  };

  /** Where (project/tab) and what (session title) a notification is about. */
  const describe = (id, event) => {
    const s = sessions.get(id) ?? {};
    const project = projectOf(s.directory || event?.location?.directory);
    return {
      title: project || "opencode",
      summary: typeof s.title === "string" ? s.title.trim() : "",
    };
  };

  /**
   * Report the session's lifecycle state. Subagents are skipped: their state
   * must not override the tab's own chat. Repeats are dropped per session,
   * except a `resumed` report (the user picked the work back up) or a
   * heartbeat (the turn is still running), which must always be delivered.
   */
  const state = (value, id, data, resumed = false, heartbeat = false) => {
    if (typeof id !== "string" || !id.startsWith("ses_")) return;
    if (sessions.get(id)?.parentID) return;
    if (!resumed && !heartbeat && lastState.get(id) === value) return;
    lastState.set(id, value);
    const args = ["report", value, "--agent", "opencode"];
    const model = modelOf(data) || lastModel.get(id) || "";
    if (model) {
      lastModel.set(id, model);
      args.push("--model", model);
    }
    if (resumed) args.push("--resumed");
    args.push("--session", id);
    reportState(args);
  };

  const stopBeat = (id) => {
    const timer = beats.get(id);
    if (timer !== undefined) clearInterval(timer);
    beats.delete(id);
  };

  /** Keep `working` fresh for as long as the session is executing. */
  const startBeat = (id) => {
    stopBeat(id);
    const timer = setInterval(
      () => state("working", id, {}, false, true),
      WORKING_BEAT_MS,
    );
    timer.unref?.();
    beats.set(id, timer);
  };

  return {
    /** Stop every timer so a reloaded plugin leaves nothing running. */
    dispose() {
      for (const id of [...beats.keys()]) stopBeat(id);
    },

    /** One event from the opencode event stream. */
    event(event) {
      const type = event?.type;
      if (!SESSION_EVENTS.includes(type)) return;
      const data = event.data ?? {};

      // A deleted session must not keep a heartbeat alive: after this there
      // is no tab to keep working, and the timer would outlive the chat.
      if (type === "session.deleted") {
        const id = data.sessionID;
        if (typeof id !== "string") return;
        stopBeat(id);
        sessions.delete(id);
        lastState.delete(id);
        lastModel.delete(id);
        return;
      }

      if (type === "permission.asked") {
        const id = data.sessionID;
        if (typeof id !== "string") return;
        // The turn is paused, not progressing: no heartbeat may overwrite
        // the blocked state while the user decides.
        stopBeat(id);
        state("blocked", id, data);
        const where = describe(id, event);
        const what = permissionOf(data);
        const body = `${where.summary || "opencode"} needs permission`;
        notify([
          "--title",
          where.title,
          "--body",
          what ? `${body}: ${what}` : body,
          "--session",
          id,
        ]);
        return;
      }

      if (type === "form.created") {
        const form = data.form ?? {};
        const id = form.sessionID;
        if (typeof id !== "string") return;
        stopBeat(id);
        state("blocked", id, data);
        const where = describe(id, event);
        const what = typeof form.title === "string" ? form.title.trim() : "";
        const body = `${where.summary || "opencode"} is waiting for your input`;
        notify([
          "--title",
          where.title,
          "--body",
          what ? `${body}: ${what}` : body,
          "--session",
          id,
        ]);
        return;
      }

      // The user settled the ask: replied to it, or cancelled/dismissed the
      // form. Either way the tab is no longer waiting, and the paused
      // execution carries on.
      if (REPLY_EVENTS.includes(type)) {
        const id = data.sessionID;
        if (typeof id === "string") {
          state("working", id, data, true);
          startBeat(id);
          notify(["--running", "--session", id]);
        }
        return;
      }

      const id = data.sessionID;
      if (typeof id !== "string") return;

      // A new execution is a turn running again. This is the authoritative
      // "working" signal: prompts can start one without the prompt hook
      // (queued follow-ups, auto-continue), and a long turn must not keep
      // showing the previous turn's state. It is not a user resume, so muis
      // keeps any needs-you mark until an actual reply clears it.
      if (type === "session.execution.started") {
        state("working", id, data);
        startBeat(id);
        return;
      }

      // A step is also proof of life: it restarts the beat after a plugin
      // reload dropped the execution start, and refreshes the model label.
      if (type === "session.step.started") {
        state("working", id, data);
        startBeat(id);
        return;
      }

      // A cancelled turn ends without completion. Settle the state; the user
      // who interrupted it does not need a toast.
      if (type === "session.execution.interrupted") {
        stopBeat(id);
        state("idle", id, data);
        return;
      }

      if (type === "todo.updated") {
        const todos = Array.isArray(data.todos) ? data.todos : [];
        const done = todos.filter((todo) => todo?.status === "completed").length;
        reportTodos(id, done, todos.length);
        return;
      }

      if (type === "session.created") {
        const directory = data.location?.directory ?? event.location?.directory ?? "";
        sessions.set(id, {
          title: typeof data.title === "string" ? data.title : "",
          directory: typeof directory === "string" ? directory : "",
          parentID: typeof data.parentID === "string" ? data.parentID : "",
        });
        if (!data.parentID) report(id);
        return;
      }

      if (type === "session.renamed") {
        const known = sessions.get(id);
        if (known && typeof data.title === "string") known.title = data.title;
        return;
      }

      // A turn ended. opencode 2.3 reports execution events; older builds
      // still send session.idle. A failed turn gets its own wording so the
      // notification does not claim work succeeded.
      stopBeat(id);
      state("done", id, data);
      const where = describe(id, event);
      const failed = type === "session.execution.failed";
      const body = failed
        ? `${where.summary || "opencode"} failed`
        : where.summary
          ? `${where.summary} has finished`
          : "opencode has finished";
      notify(["--title", where.title, "--body", body, "--session", id]);
    },

    /**
     * Prompt admission hook: report the session about to receive a turn. The
     * turn is running again, so the tab stops waiting — this also covers
     * older opencode builds without `session.execution.started`.
     */
    prompt(sessionID) {
      report(sessionID);
      state("working", sessionID, {}, true);
      notify(["--running", "--session", sessionID]);
    },
  };
}

/** Feed events from the subscription into the plugin until it unloads. */
async function consume(events, plugin) {
  try {
    for await (const event of events) plugin.event(event);
  } catch {
    // The subscription ends when the plugin unloads.
  }
}

export default {
  id: "muis",
  async setup(ctx) {
    const plugin = createMuisPlugin({ reportAgent, notify });
    await ctx.session.hook("prompt", (event) => plugin.prompt(event?.sessionID));
    // Expose the browser pane to the model. Builds without the tool domain
    // still get notifications; the pane is also reachable via
    // `muis-agent open`.
    try {
      await ctx.tool?.transform((tools) => tools.add(createPreviewTool({ openUrl })));
    } catch {
      // No tool surface in this opencode build.
    }
    const controller = new AbortController();
    void consume(ctx.event.subscribe({ types: SESSION_EVENTS, signal: controller.signal }), plugin);
    return () => {
      controller.abort();
      plugin.dispose();
    };
  },
};
