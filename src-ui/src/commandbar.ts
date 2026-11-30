/**
 * Last-command bar state machine. Pure and clock-injected so it unit
 * tests without a terminal. main.ts feeds it keystrokes (provisional
 * command line) and OSC 133 markers (authoritative), then renders.
 *
 * Precedence for the command text:
 *   1. the shell-reported line (`cmdline_url` on OSC 133;C)
 *   2. captured keystrokes
 *   3. the on-screen prompt line (caller fallback)
 */

export interface CommandState {
  lastCmd: string | null;
  lastExit: number | null;
  lastMs: number | null;
  running: boolean;
  startedAt: number | null;
  /** Raw typed line (best effort; shell completion can rewrite it). */
  input: string;
  /** A real OSC 133 marker was seen: trust it over the idle fallback. */
  sawOsc: boolean;
}

function blank(): CommandState {
  return {
    lastCmd: null,
    lastExit: null,
    lastMs: null,
    running: false,
    startedAt: null,
    input: "",
    sawOsc: false,
  };
}

export class CommandTracker {
  private states = new Map<string, CommandState>();

  constructor(private now: () => number = () => Date.now()) {}

  state(id: string): CommandState {
    let s = this.states.get(id);
    if (!s) {
      s = blank();
      this.states.set(id, s);
    }
    return s;
  }

  forget(id: string): void {
    this.states.delete(id);
  }

  /**
   * Accumulate keystrokes. Returns true when Enter started a command so
   * the caller can render the running state immediately.
   */
  onInput(id: string, data: string): boolean {
    const st = this.state(id);
    if (data.startsWith("\x1b")) return false; // escape sequences
    let began = false;
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") {
        const cmd = st.input.trim();
        st.input = "";
        if (cmd && !st.running) {
          st.lastCmd = cmd;
          st.running = true;
          st.startedAt = this.now();
          st.lastExit = null;
          st.lastMs = null;
          began = true;
        }
      } else if (ch === "\x7f" || ch === "\b") {
        st.input = st.input.slice(0, -1);
      } else if (ch === "\x03" || ch === "\x15") {
        st.input = ""; // ctrl-c / ctrl-u
      } else if (ch >= " ") {
        st.input += ch;
      }
    }
    return began;
  }

  /** OSC 133;C. `cmd` (shell-reported line) always wins for the label. */
  onCmdStart(id: string, cmd?: string): void {
    const st = this.state(id);
    st.sawOsc = true;
    const clean = cmd?.trim();
    if (!st.running) {
      st.running = true;
      st.startedAt = this.now();
      st.lastExit = null;
      st.lastMs = null;
      st.lastCmd = clean || st.lastCmd;
    } else if (clean) {
      st.lastCmd = clean;
    }
  }

  /** OSC 133;D (or the idle fallback with exit = null). */
  onCmdEnd(id: string, exit: number | null): void {
    const st = this.state(id);
    if (!st.running) return;
    st.running = false;
    st.lastExit = exit;
    st.lastMs = st.startedAt === null ? null : Math.max(1, Math.round(this.now() - st.startedAt));
    st.startedAt = null;
  }
}

/**
 * Label for a tab: the last command that ran, unless the user pinned a
 * name (manual), in which case the shell/user title wins.
 */
import { isDefaultTitle } from "./sessions";

/**
 * A shell-reported title is worth showing when it carries information the
 * last command does not — an app like opencode naming its session. The
 * auto placeholder and a path (fish's abbreviated cwd, a Windows shell
 * executable such as `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`)
 * are not useful on a tab, so both are ignored.
 */
export function isMeaningfulShellTitle(title: string): boolean {
  if (!title || isDefaultTitle(title)) return false;
  if (title.startsWith("~") || title.startsWith("/")) return false;
  // Drive-absolute, drive-root and UNC paths.
  if (/^[A-Za-z]:[\\/]/.test(title) || /^[A-Za-z]:$/.test(title)) return false;
  if (/^\\\\[^\\]+\\/.test(title) || title.startsWith("\\\\")) return false;
  // PowerShell commonly leaves the executable path as the title.
  if (/^["']?[A-Za-z]:[\\/].*\.(exe|cmd|bat|ps1)["']?$/i.test(title)) return false;
  if (/^["']?[^"']*\.(exe|cmd|bat|ps1)["']?$/i.test(title)) return false;
  return true;
}

/**
 * Label precedence: a manual name, then the agent conversation title, then a
 * meaningful shell title, then the last command, then the stored title.
 * Keeping the conversation name ahead of `lastCmd` is what lets a Codex tab
 * show its chat name instead of the `codex` command that launched it.
 */
export function tabLabel(
  title: string,
  manual: boolean | undefined,
  lastCmd: string | null,
  agentTitle?: string | null,
): string {
  if (manual) return title;
  const conversation = agentTitle?.trim();
  if (conversation) return conversation;
  if (isMeaningfulShellTitle(title)) return title;
  return lastCmd ?? title;
}
