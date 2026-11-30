/**
 * Launching an agent tab from a one-line task.
 *
 * The task text ends up in a shell command, so it is quoted here and nowhere
 * else: `opencode --prompt '<task>'` on POSIX, `"<task>"` for cmd.exe and
 * `'<task>'` for PowerShell. A task containing `'; rm -rf ~` is a string, not
 * syntax on the shell it is actually typed into.
 */

/** POSIX single-quote a value. Always quoted, even when it looks safe. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell single-quote: a literal quote is doubled inside the quotes. */
export function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** cmd.exe double-quote: keep metacharacters literal and escape quotes. */
export function cmdQuote(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"')}"`;
}

export type ShellFamily = "posix" | "powershell" | "cmd";

/** Which quoting rules a shell path needs. */
export function shellFamily(shell: string | null | undefined): ShellFamily {
  const name = (shell ?? "").split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, "") ?? "";
  if (name === "cmd") return "cmd";
  if (name === "powershell" || name === "pwsh") return "powershell";
  return "posix";
}

/** Quote one argument for the shell that will read the command line. */
export function quoteForShell(value: string, shell?: string | null): string {
  switch (shellFamily(shell)) {
    case "cmd":
      return cmdQuote(value);
    case "powershell":
      return powershellQuote(value);
    default:
      return shellQuote(value);
  }
}

/** The Enter key a terminal sends. PowerShell/PSReadLine expects CR, not LF. */
export function enterSequence(): string {
  return "\r";
}

/** The command that opens opencode with this task as its first prompt. */
export function opencodeCommand(task: string, shell?: string | null): string {
  return `opencode --prompt ${quoteForShell(task.trim(), shell)}`;
}

/**
 * Tab label from the task: first line, collapsed whitespace, at most 40
 * characters. `Agent` when there is nothing usable.
 */
export function tabTitleFor(task: string): string {
  const line = task.trim().split(/\r?\n/, 1)[0] ?? "";
  const clean = line.replace(/\s+/g, " ").trim();
  if (!clean) return "Agent";
  return clean.length <= 40 ? clean : `${clean.slice(0, 39).trimEnd()}…`;
}
