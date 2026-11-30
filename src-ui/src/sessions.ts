/**
 * Session store. In-memory workspaces and tabs, with visible-tab and
 * current-workspace clamping.
 */

export interface Tab {
  id: string;
  title: string;
  cwd: string;
  /** User pinned the title; shell OSC 0/2 must not overwrite it. */
  manual?: boolean;
  /** Exact agent session reported by the TUI/server plugin or a hook. */
  agentSession?: string;
  /** Which agent owns `agentSession`; absent on old opencode-only files. */
  agentKind?: "opencode" | "codex" | "claude";
  /** Directory that session belongs to, to reject cross-project ids. */
  agentSessionDir?: string;
  /** Last session title opencode put in the terminal title ("OC | ..."). */
  agentTitle?: string;
  /** Pinned tabs sort to the front of the strip and ignore middle-click close. */
  pinned?: boolean;
  /** Per-tab accent (#rrggbb) for the tab dot, overriding the name hash. */
  color?: string;
}

/** Bump only for an incompatible layout; older files still load. */
export const SESSION_FILE_VERSION = 1;

export interface Workspace {
  id: string;
  name: string;
  dir: string;
  tabs: Tab[];
  active: number;
  /** Last http(s) page shown in the browser pane for this session. */
  url?: string;
}

/**
 * Auto-numbered titles ("Terminal 1", ...) are placeholders the shell
 * may replace via OSC 0/2. Anything else is the user's own name and the
 * shell must not overwrite it.
 */
export function isDefaultTitle(title: string): boolean {
  return /^Terminal \d+$/.test(title);
}

/**
 * cwd for a tab spawned from the active tab: follow that tab's live
 * shell-reported cwd (OSC 7), falling back to the workspace dir when
 * there is no active tab to inherit from.
 */
export function newTabCwd(ws: Workspace): string {
  return ws.tabs[ws.active]?.cwd || ws.dir;
}

export class SessionStore {  workspaces: Workspace[] = [];
  current = 0;
  private nextId = 1;

  ensureDefault(name: string, dir: string): void {
    if (this.workspaces.length === 0) {
      this.current = this.addWorkspace(name, dir);
      this.newTab("Terminal 1", dir);
    }
  }

  private mint(prefix: string): string {
    return `${prefix}${this.nextId++}`;
  }

  addWorkspace(name: string, dir: string): number {
    this.workspaces.push({ id: this.mint("w"), name, dir, tabs: [], active: 0 });
    return this.workspaces.length - 1;
  }

  removeWorkspace(index: number): boolean {
    if (index >= this.workspaces.length) return false;
    this.workspaces.splice(index, 1);
    if (this.workspaces.length === 0) this.current = 0;
    else if (this.current >= this.workspaces.length) this.current = this.workspaces.length - 1;
    else if (index < this.current) this.current--;
    return true;
  }

  switch(index: number): boolean {
    if (index >= this.workspaces.length) return false;
    this.current = index;
    return true;
  }

  /**
   * Reorder sessions by moving `from` to final index `to`. The same
   * workspace stays current after the move. Reorder only — never detachable.
   */
  moveWorkspace(from: number, to: number): boolean {
    if (from === to) return false;
    if (!this.inRange(from, this.workspaces.length) || !this.inRange(to, this.workspaces.length)) {
      return false;
    }
    const [w] = this.workspaces.splice(from, 1);
    this.workspaces.splice(to, 0, w);
    if (this.current === from) this.current = to;
    else if (from < this.current && to >= this.current) this.current--;
    else if (from > this.current && to <= this.current) this.current++;
    return true;
  }

  /**
   * Reorder the tabs of one workspace. The dragged active tab stays active.
   */
  moveTab(wsIndex: number, from: number, to: number): boolean {
    const ws = this.workspaces[wsIndex];
    if (!ws) return false;
    if (from === to) return false;
    if (!this.inRange(from, ws.tabs.length) || !this.inRange(to, ws.tabs.length)) return false;
    const [t] = ws.tabs.splice(from, 1);
    ws.tabs.splice(to, 0, t);
    if (ws.active === from) ws.active = to;
    else if (from < ws.active && to >= ws.active) ws.active--;
    else if (from > ws.active && to <= ws.active) ws.active++;
    return true;
  }

  /**
   * Move a tab out of one workspace and append it to another. The moved
   * tab becomes active in the target and the target becomes current. An
   * emptied source workspace is removed.
   */
  moveTabToWorkspace(fromWs: number, tabIndex: number, toWs: number): boolean {
    if (fromWs === toWs) return false;
    const src = this.workspaces[fromWs];
    const dst = this.workspaces[toWs];
    if (!src || !dst) return false;
    if (!this.inRange(tabIndex, src.tabs.length)) return false;
    const [t] = src.tabs.splice(tabIndex, 1);
    dst.tabs.push(t);
    dst.active = dst.tabs.length - 1;
    if (src.tabs.length === 0) {
      this.removeWorkspace(fromWs);
    } else if (tabIndex < src.active) {
      src.active--;
    } else if (src.active >= src.tabs.length) {
      src.active = src.tabs.length - 1;
    }
    this.current = this.workspaces.indexOf(dst);
    return true;
  }

  private inRange(i: number, len: number): boolean {
    return Number.isInteger(i) && i >= 0 && i < len;
  }

  currentWorkspace(): Workspace | undefined {
    return this.workspaces[this.current];
  }

  newTab(title: string, cwd: string): string | undefined {
    const ws = this.currentWorkspace();
    if (!ws) return undefined;
    return this.newTabIn(ws, title, cwd);
  }

  /**
   * Add a tab to a specific workspace. Snor opens tabs in sessions the user
   * is not looking at, so this takes the workspace instead of assuming the
   * current one and only moves the selection when asked.
   */
  newTabIn(ws: Workspace, title: string, cwd: string, focus = true): string {
    const id = this.mint("t");
    ws.tabs.push({ id, title, cwd, manual: false });
    if (focus) ws.active = ws.tabs.length - 1;
    return id;
  }

  /**
   * Pin or unpin a tab. A pinned tab moves to the front, after any tab that
   * is already pinned, so pin order stays stable; unpinning leaves the tab
   * where it is instead of trying to restore an old position.
   */
  setPinned(wsIndex: number, tabId: string, pinned: boolean): boolean {
    const ws = this.workspaces[wsIndex];
    if (!ws) return false;
    const index = ws.tabs.findIndex((t) => t.id === tabId);
    if (index < 0) return false;
    const tab = ws.tabs[index];
    if (!!tab.pinned === pinned) return false;
    tab.pinned = pinned;
    const activeId = ws.tabs[ws.active]?.id;
    const [moved] = ws.tabs.splice(index, 1);
    if (pinned) {
      let lastPinned = -1;
      ws.tabs.forEach((t, i) => {
        if (t.pinned) lastPinned = i;
      });
      ws.tabs.splice(lastPinned + 1, 0, moved);
    } else {
      ws.tabs.splice(index, 0, moved);
    }
    const nextActive = ws.tabs.findIndex((t) => t.id === activeId);
    ws.active = nextActive >= 0 ? nextActive : 0;
    return true;
  }

  /**
   * Remember the pane's page for a session. Only absolute http(s) URLs are
   * stored: the same rule the pane and `muis-agent` enforce, so a restored
   * file can never point the frame at anything else.
   */
  setWorkspaceUrl(wsIndex: number, url: string | null): boolean {
    const ws = this.workspaces[wsIndex];
    if (!ws) return false;
    const next = url === null ? undefined : validHttpUrl(url) ?? undefined;
    if (url !== null && next === undefined) return false;
    if (ws.url === next) return false;
    if (next === undefined) delete ws.url;
    else ws.url = next;
    return true;
  }

  /** Set or clear a tab's accent. Anything but #rrggbb is refused. */
  setTabColor(wsIndex: number, tabId: string, color: string | null): boolean {
    const ws = this.workspaces[wsIndex];
    if (!ws) return false;
    const tab = ws.tabs.find((t) => t.id === tabId);
    if (!tab) return false;
    if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) return false;
    const next = color ?? undefined;
    if (tab.color === next) return false;
    if (next === undefined) delete tab.color;
    else tab.color = next;
    return true;
  }

  closeTab(wsIndex: number, tabIndex: number): boolean {
    const ws = this.workspaces[wsIndex];
    if (!ws || tabIndex >= ws.tabs.length) return false;
    ws.tabs.splice(tabIndex, 1);
    if (ws.tabs.length === 0) {
      // Closing the last tab keeps the session open with no tabs, so it
      // survives (name, dir, sidebar slot) even with no active work.
      ws.active = 0;
      return true;
    }
    if (ws.active >= ws.tabs.length) ws.active = ws.tabs.length - 1;
    else if (tabIndex < ws.active) ws.active--;
    return true;
  }

  activeTab(): Tab | undefined {
    const ws = this.currentWorkspace();
    return ws?.tabs[ws.active];
  }

  /** Canonical persistence form. Ids and the counter survive restore so no
   *  id is ever reused. */
  toJSON(): string {
    return JSON.stringify({
      version: SESSION_FILE_VERSION,
      workspaces: this.workspaces,
      current: this.current,
      next_id: this.nextId,
    });
  }

  static fromJSON(json: string): SessionStore {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      throw new Error("session file is not JSON");
    }
    if (typeof raw !== "object" || raw === null) throw new Error("session file has no object");
    const r = raw as {
      version?: unknown;
      workspaces?: unknown;
      current?: unknown;
      next_id?: unknown;
    };
    if (typeof r.version === "number" && r.version > SESSION_FILE_VERSION) {
      throw new Error("session file is from a newer muis");
    }
    if (!Array.isArray(r.workspaces)) throw new Error("session file has no workspaces");
    const s = new SessionStore();
    s.workspaces = r.workspaces.flatMap((value) => {
      const ws = sanitizeWorkspace(value);
      return ws ? [ws] : [];
    });
    if (r.workspaces.length > 0 && s.workspaces.length === 0) {
      throw new Error("session file has no usable workspaces");
    }
    s.current = typeof r.current === "number" ? Math.floor(r.current) : 0;
    if (s.current < 0 || s.current >= s.workspaces.length) s.current = 0;
    s.nextId = typeof r.next_id === "number" && r.next_id > 0 ? Math.floor(r.next_id) : 1;
    // Clamp the counter past every id in the file so resume never reuses one.
    for (const w of s.workspaces) {
      for (const t of [w.id, ...w.tabs.map((tab) => tab.id)]) {
        const m = /^([a-z]+)(\d+)$/.exec(t ?? "");
        if (m) s.nextId = Math.max(s.nextId, parseInt(m[2], 10) + 1);
      }
    }
    return s;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Absolute http(s) URL, or null. Mirrors `browser.ts` and the agent CLI. */
function validHttpUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname ? parsed.href : null;
  } catch {
    return null;
  }
}

function sanitizeWorkspace(value: unknown): Workspace | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = text(raw.id);
  const name = text(raw.name);
  const dir = text(raw.dir);
  if (!id || name === null || dir === null || !Array.isArray(raw.tabs)) return null;
  const tabs = raw.tabs.flatMap((item) => {
    const tab = sanitizeTab(item);
    return tab ? [tab] : [];
  });
  let active = typeof raw.active === "number" ? Math.floor(raw.active) : 0;
  if (active < 0 || active >= tabs.length) active = 0;
  const ws: Workspace = { id, name, dir, tabs, active };
  const url = typeof raw.url === "string" ? validHttpUrl(raw.url) : null;
  if (url) ws.url = url;
  return ws;
}

function sanitizeTab(value: unknown): Tab | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = text(raw.id);
  const title = text(raw.title);
  const cwd = text(raw.cwd);
  if (!id || title === null || cwd === null) return null;
  const tab: Tab = { id, title, cwd };
  if (typeof raw.manual === "boolean") tab.manual = raw.manual;
  const session = raw.agentSession;
  if (
    typeof session === "string" &&
    (/^ses_[A-Za-z0-9]+$/.test(session) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session))
  ) {
    tab.agentSession = session;
  }
  if (raw.agentKind === "opencode" || raw.agentKind === "codex" || raw.agentKind === "claude") {
    tab.agentKind = raw.agentKind;
  }
  if (typeof raw.agentSessionDir === "string" && raw.agentSessionDir) {
    tab.agentSessionDir = raw.agentSessionDir;
  }
  if (typeof raw.agentTitle === "string" && raw.agentTitle) tab.agentTitle = raw.agentTitle;
  if (raw.pinned === true) tab.pinned = true;
  if (typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color)) tab.color = raw.color;
  return tab;
}
