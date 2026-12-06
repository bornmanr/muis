# muis

muis is the terminal emulator for Veldmuis: Rust backend, xterm.js
frontend, Tauri native window. It ships as the Veldmuis Arch system package
(the default).

The packaged artifacts are the Veldmuis Linux tarball and the `@veldmuis/muis` npm
package. Windows has no installer and no packaged binary: it runs in browser
mode from the npm package (no checkout, no build step) or from source, either
on Node (`npm start`) or, where policy allows compiled binaries, via the Rust
host (`muis-server`). Flatpak, AppImage, and AUR builds were removed to keep
the pipeline focused; see `docs/deferred.md` before restoring any of them.

Chrome follows `../wezterm-web/index.html` (Breeze titlebar, sessions
sidebar, tabbar, statusbar). `design/mock.html` is superseded. VT
emulation is xterm.js, not ours.

## Layout

```text
crates/muis-core/    session model, config, shell probe, UI/worker IPC (no UI deps)
crates/muis-worker/  muis-worker binary: one process per session, pty via portable-pty
crates/muis-daemon/  worker pool + muis-daemon (owns workers so sessions
                     outlive the window) and muis-ctl (ls/status/stop/send)
                     (the shell falls back to an in-process pool when the
                     daemon cannot be reached)
crates/muis-notify/  muis-notify binary: send a notification to the running window
crates/muis-shell/   muis binary: Tauri 2 window (WebKitGTK)
crates/muis-server/  muis-server binary: the same UI in a browser (HTTP + WS)
node-host/           same browser host in JavaScript + the `npm start` launcher
src-ui/              TypeScript + xterm.js frontend (Vite)
tests/fixtures/      shared UI/worker IPC contract both sides test against
docs/                architecture notes, target mockup
design/mock.html     superseded Muis Dark mock (kept for history)
```

## Build

Needs Rust (rustup) and a supported Node: 20.19+, 22.12+, or 24+ (odd
releases such as 21 are not supported by Vite). From the repo root:

```sh
cargo build
cargo test --workspace
```

UI:

```sh
cd src-ui
npm install
npm test        # vitest: theme lock, session model, IPC fixture
npm run build   # tsc + vite -> dist/ (embedded by the Tauri shell)
```

Dev window (needs system WebKit):

```sh
cargo run -p muis-shell
```

Browser mode. The same frontend, served on loopback: no webview runtime, no
sidecar, nothing installed. Two interchangeable hosts speak one protocol, so
the frontend cannot tell them apart:

```sh
npm start                       # Node host: no compiler, no build step needed
npm run build --prefix src-ui   # Rust host: bundle is embedded at compile time
cargo run -p muis-server        # prints and opens http://127.0.0.1:<port>/?t=<token>
```

It writes the same config and session files as the native window, and both
hosts attach to a running `muis-daemon` by default, so a session restored in
one mode opens in the other and closing a browser tab only detaches. Flags:
`--port N`, `--no-open`, `--testmode`, `--daemon PATH`, `--no-daemon`. Set
`MUIS_HOME` (or, on Windows, drop a `muis.portable` file next to the binary) to
keep every path in one folder; `MUIS_DAEMON_SOCKET` overrides the socket.

Open `/?t=<token>&spectate=1` for a read-only attachment: the tab shows a
`read-only` badge, and the host drops every write, resize and stop frame. The
remaining differences from the native window are the folder picker (served by
the backend), browser notifications, no custom titlebar, and no global
shortcut. A `manifest.webmanifest` is served so the page can install as a PWA
where the browser supports it. Closing the browser tab detaches; the workers
stay with the daemon. With no daemon listening (or `--no-daemon`), the
pre-daemon behaviour remains: each tab owns its pool and closing it ends its
ptys. Windows always takes that local path.

## Windows

Windows has no installer and no packaged binary. Two browser hosts cover it,
neither needing admin, WebView2, or the Windows SDK:

| Host | Needs | Use when |
|---|---|---|
| **Node host** (`npm start`) | Node 20.19+, 22.12+, or 24+ | always — it starts no binary of its own |
| **Rust host** (`cargo build -p muis-server`) | rustup, GNU host | the machine allows locally built binaries |

Start with the Node host on a managed machine: the only executable it starts is
`node.exe`, which is installed and allowed, while a Rust build has to *start*
the binaries it just produced.

### npm package

The npm package carries the built frontend and the opencode plugin, so there
is nothing to clone or build:

```powershell
npm install -g @veldmuis/muis
muis
```

This is the most stable managed-machine path: a stable `muis` command, no
`muis.cmd`, no per-checkout `node_modules`, and no frontend build on launch.
State, config, and logs stay in `%APPDATA%\muis` and `%LOCALAPPDATA%\muis`, so
the npm package and a source checkout share the same sessions.

On Windows, `muis` opens a native window by default. It uses an optional
N-API addon (`@nativewindow/webview`) over WebView2, loaded inside `node.exe`;
no Electron or Tauri executable is started. Windows 11 ships the WebView2
runtime. If the addon or runtime is unavailable, muis falls back to an
Edge/Chrome app window automatically.

```powershell
muis            # Windows: native window; Linux/macOS: tab
muis --native   # native window explicitly
muis --app      # Edge/Chrome app window (no tabs or address bar)
muis --tab      # normal browser tab
```

`--app` also starts no new executable and falls back to a normal tab when no
Chromium-family browser is found.

npm 12 blocks dependency install scripts by default. Windows and macOS are
unaffected because `node-pty` ships prebuilds; on Linux install with
`npm install -g --allow-scripts=node-pty @veldmuis/muis`.

### Node host from source

```powershell
git clone https://github.com/bornmanr/muis
cd muis
npm start
```

`npm start` (or double-clicking `muis.cmd`) covers the setup that would
otherwise be manual:

- installs the host's dependencies once (`node-host\node_modules`);
- rebuilds `src-ui\dist` only when `src-ui` is newer than the last build;
- serves on <http://127.0.0.1:7800/>, so a bookmark keeps working, and reopens
  the browser instead of starting a second server when it is already up.

Flags pass through: `npm start -- --testmode`, `--no-open`, `--port 0`,
`--root D:\muis-dist`. State lives in `%APPDATA%\muis` and logs in
`%LOCALAPPDATA%\muis\logs`; set `MUIS_HOME`, or drop a `muis.portable` file in
`node-host\`, to keep everything in one deletable folder.

Notifications and tab labels work without shell support: the Codex hook points
at the host (`%USERPROFILE%\.codex\config.toml`):

```toml
notify = ["node", "C:\\Repos\\muis\\node-host\\muis-server.mjs", "--muis-notify", "--body", "done"]
```

Use `node` plus the script path, not `muis-notify.cmd`: Codex starts the hook
itself, without a shell, and Windows cannot start a `.cmd` that way. For an
npm install, run `muis --notify-command` and paste its output into
`notify`; it prints the current absolute script path.

The hook also carries Codex's `thread-id`, so a tab that ran Codex resumes
that exact chat with `codex resume <id>` after muis restarts. Tabs that never
finished a turn fall back to the newest rollout in the same folder. opencode
tabs keep resuming through the TUI plugin.

Settings → Agents → **Set up Codex notify hook** writes the same entry without
replacing an existing `notify` line, and shows the lifecycle hook argv. Those
hooks run with JSON on stdin, so add `--hook` to the helper; they bind a brand
new or resumed thread before its first completed turn. Two tabs in the same
folder are never given the same chat: saved ids are reserved, and when several
unclaimed chats match, clicking the tab asks which one to resume.

Codex 0.157+ runs every TUI through one shared `app-server` daemon per
`CODEX_HOME`. That daemon inherits the environment of the tab that started it,
so lifecycle hooks can report the right `thread-id` with the wrong
`MUIS_TAB_ID`: several chats in one folder then reopen through the chat picker
instead of their own tab. Settings → Agents → **Standalone Codex** is the
opt-in fix. It adds `--no-daemon` to every `codex resume` line muis types, and
writes a marked `daemon_auto_start = false` into Codex's own
`~/.codex/config.toml` so a `codex` you start yourself is standalone too. Turn
it off to restore the shared server (useful when Codex work should keep going
after the terminal detaches); muis removes only the key it wrote.

### Rust host

For machines that allow compiled binaries. Per-user Rust, GNU host, no MSVC:

```powershell
# rustup-init.exe from https://rustup.rs ; per-user, no admin, no UAC
rustup-init.exe --default-host x86_64-pc-windows-gnu -y
rustup component add rust-mingw
rustup target add x86_64-pc-windows-gnu
```

`rust-mingw` ships the linker, `dlltool`, and the import libraries, but rustc
only finds `dlltool` on PATH, and `windows-sys` needs it (`raw-dylib`):

```powershell
$sysroot = rustc --print sysroot
$env:PATH = "$sysroot\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained;$env:PATH"
dlltool --version    # expect: GNU dlltool ...
```

Then the bundle and the build — **server only**; a plain `cargo build` also
builds the Tauri window, whose Windows build script needs a resource compiler
the GNU toolchain does not ship:

```powershell
npm run build --prefix src-ui
cargo build --release -p muis-server --target x86_64-pc-windows-gnu
.\target\x86_64-pc-windows-gnu\release\muis-server.exe
```

The bundle is embedded at compile time, so a UI change needs both steps again;
`build.rs` re-embeds automatically once `dist` changes.

### Working on it

- Node host: `npm start` rebuilds the bundle itself; restart it for host
  changes. No build step, and devtools (F12) work.
- Rust host: rebuild with `cargo build -p muis-server` after a UI change.
- Tests: `cargo test --workspace`, `npm test --prefix src-ui`,
  `npm test --prefix node-host`.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `npm start` fails while installing `node-pty` | Node too old, or npm blocked the install: the win32 prebuild is in the package, so `node -e "require('node-pty')"` shows whether it loads |
| Page says "built without a frontend bundle" | Node host: `src-ui\dist` is missing and the build was skipped; Rust host: `dist` was missing at compile time, or `MUIS_UI_DIST` has no `index.html` |
| Blank page | Wrong port or a stale tab: use the URL that was printed, then hard refresh |
| `cannot listen on …` | Port taken: `--port 0` lets the OS choose |
| `muis is already running: …` | Not an error; the launcher reopened the existing instance |
| Several `error: failed to run custom build command for …` blocks | You built the whole workspace; build `-p muis-server` only |
| `linker 'x86_64-w64-mingw32-gcc' not found` | `rustup component add rust-mingw` |
| `error calling dlltool 'dlltool.exe': program not found` | Run the `$env:PATH` line above in this shell |
| `error: failed to find tool. Is 'cl.exe' installed?` | MSVC host: add `--target x86_64-pc-windows-gnu` |
| Build fails on odd paths / files vanish in `target\` | OneDrive or antivirus: build from a plain folder such as `C:\muis` |
| No desktop toast when an agent finishes | Another instance already owns the notify pipe, or the agent's hook is not installed (see above) |
| Statusbar shows `⎇ —` | Not a git repo, or `git` is not on PATH (not an error) |

### If a Rust build says `Access is denied` (`os error 5`)

Windows refuses to *start* what cargo just built. That is machine policy, not
the code: `cargo`, `rustc`, and `node` run because they are installed and known,
while a freshly linked binary is neither. The Node host exists for exactly this
case — `npm start` needs no compiled binary at all.

To learn which rule is in play, run a hello-world in two folders:

```powershell
cargo new --bin "$env:TEMP\muis-probe"
cargo run --release --target x86_64-pc-windows-gnu --manifest-path "$env:TEMP\muis-probe\Cargo.toml"

cargo new --bin "C:\Repos\muis-probe"
cargo run --release --target x86_64-pc-windows-gnu --manifest-path "C:\Repos\muis-probe\Cargo.toml"
```

| Result | Rule | What works |
|---|---|---|
| Both run | transient: a scanner held the file | retry the build |
| `%TEMP%` runs, other folder denied | path-based (AppLocker) | build from an allowlisted folder, or use the Node host |
| Both denied | content-based (Defender ASR, WDAC, EDR) | only an IT exclusion gets past it; otherwise use the Node host |

### Filing a bug from that machine

`npm start -- --testmode` reproduces without touching a real layout, and
`MUIS_LOG=debug` raises verbosity. This collects the useful facts onto the
clipboard:

```powershell
& {
  "muis issue report"
  "date:  $(Get-Date -Format o)"
  "host:  node $(node --version 2>$null) / cargo $(cargo --version 2>$null)"
  "dist:  $(Test-Path .\src-ui\dist\index.html)"
  "node-pty: $(node -e 'require("node-pty");console.log("ok")' 2>$null)"
  ""
  Get-Content "$env:LOCALAPPDATA\muis\logs\muis-server.log" -Tail 40 -ErrorAction SilentlyContinue
} | Set-Clipboard
```

With `MUIS_HOME` or `muis.portable`, the log is under
`<that folder>\state\logs\muis-server.log`. In the browser, F12 →
`copy(JSON.stringify(window.__muisErrors))` dumps the errors the frontend
recorded, and `window.__muisDebug()` snapshots tabs and sessions.

## Use

- Ctrl+T new tab, × button closes (confirms when a process is busy),
  Ctrl+Shift+F12 focuses the terminal, Ctrl+Shift+F search, Ctrl+, settings.
- Agent attention: Ctrl+Shift+I opens the needs-you queue (`blocked` tabs
  first, then finished ones, oldest first); Ctrl+Shift+O jumps to the next
  waiting tab without opening it. A blocked tab is ringed red and reads
  "needs you" instead of "waiting", and its session dot turns red.
- Zoom: Ctrl+= / Ctrl+- change the terminal font size live, Ctrl+0 resets;
  Ctrl+Shift+= / Ctrl+Shift+- scale the whole window for reading from a
  distance.
- Progress reaches the desktop taskbar too: OSC 9;4 is mirrored through the
  Unity LauncherEntry signal, which Plasma's task manager listens to. The tab
  bar stays authoritative; the taskbar is hidden for indeterminate progress.
- `muis_ports` / `muis-ctl ui ports`: TCP ports listening under a tab's
  directory, read from `/proc` (socket inode -> process -> cwd). Agents use it
  to tell whether a dev server actually came up. The browser hosts answer the
  same way on Linux and an empty list elsewhere.
- The viewer, theme packs, history search, port listing and worktree tabs work
  in the native window and the browser hosts alike; the viewer runs its own
  tokenised loopback listener in each host.
- Reopening the window reconnects to the running workers and replays the last
  128 KiB of each session's output above the fresh prompt, so a closed window
  comes back readable instead of blank.
- New agent tab: the palette action takes a one-line task, names the tab from
  it, and starts `opencode --prompt '<task>'` once the shell is ready. The task
  is POSIX single-quoted, so quotes and `$(...)` in it stay data. The same path
  is `muis-ctl ui new-agent-tab '{"task":"…"}'` and the `muis_new_agent_tab`
  MCP tool.
- New tab in a worktree: the palette action creates `feature/<slug>` at
  `../.worktrees/<repo>-<slug>` (the repository's own convention), then opens
  a tab there. It refuses an existing directory, an existing branch, or a
  name that slugs to nothing. Also `muis-ctl ui new-worktree '{"name":"…"}'`
  and the `muis_new_worktree` MCP tool.
- View a local file: `muis view README.md`, `muis-agent view README.md`, or
  the palette's "View file…" renders an image,
  PDF, text, diff or markdown in the docked pane. It is served from a
  loopback-only viewer with a token and an allow-list of the files you asked
  for, and never executes the file it shows.
- Links: Ctrl+click a URL in the output to open it in the preview pane,
  Ctrl+Shift+click to copy. File paths are copied resolved against the
  tab's cwd; nothing in terminal output is ever executed.
- Paste: multi-line pastes into a program without bracketed paste ask
  first, and pasting into a tab waiting for an approval always confirms.
- Sessions and tabs are restored on the next launch from
  `$XDG_STATE_HOME/muis/sessions.json` (default `~/.local/share/muis`).
  Settings persist in `~/.config/muis/muis.json`. Tabs that were running
  opencode or codex reopen with the saved session (codex resumes the exact
  `thread-id` from its `notify` hook); plain shells start clean because
  scrollback is not saved.
- Tabs track `cd` via OSC 7; fish on Veldmuis needs no setup.
- Idle agent tabs are parked: after `parkAfterMinutes` (default 30, `0`
  disables, config file only for now) a finished, off-screen tab with a
  resumable agent session has its process closed. The tab, its scrollback
  and its name stay; clicking it starts a fresh pty and resumes the saved
  session. `working` tabs are never parked and `blocked` ones wait 8 hours.
- Quitting with busy tabs asks first.
- `muis --testmode` opens a throwaway window: it starts from a fresh
  session and never writes settings, so the real config is left untouched.
  A `test mode` badge marks the window.
- Task notifications: terminal agents (Codex, Claude Code) are detected
  from their OSC 9/777/99 escapes; anything with a hook command can call
  `muis-notify --body "done"` (targets the current tab via `MUIS_TAB_ID`).
  Off-screen tabs badge, and the OS toast fires while muis is unfocused.
  See `docs/archive/notifications.md`.
- Local assistant: Ctrl+Shift+A (or the mouse icon next to the settings
  gear, highlighted while the engine is loaded) opens the Snor panel.
  Choose a GGUF model in settings (download one of the three verified
  presets, or browse to your own); it needs `llama-server` (Arch:
  `llama-cpp`). The model runs as a supervised loopback process and text
  never leaves the machine. One panel serves every session and every
  prompt carries the sessions card (tabs, cwds, agent states). The
  system prompt is `~/.config/muis/snor-system.md`, seeded on first use
  and opened from settings. Explicit read-only lookups: `/git`,
  `/docs`, `/file <path>`, `/todos`, and `/sessions` (workspace-scoped;
  opencode todo counts come from the muis plugin). Snor may also propose
  one plan per reply (`tab`, `focus`, `send`, `read`, `wait`); it renders
  as a card and only runs when you click Run plan, `send` refuses plain
  shells, and the results come back to it so it can answer. A local-only
  metadata log lives in `~/.local/share/muis/logs/snor.log` (no prompt
  text, never uploaded). See `docs/snor-plan.md`.
- Agent state: `muis-agent report <working|blocked|done|idle> [--agent NAME]
  [--model NAME] [--session ses_ID] [--resumed]` tells the tab what the agent
  is doing. `blocked` is the state that cannot be inferred from output — it
  puts the tab's chip in "needs you" instead of "waiting". A hookless agent
  emits the same state with `OSC 777;muis-state;<state>`. `--resumed` marks a
  `working` report as the user picking the work back up, which is what clears
  a needs-you mark; a background execution reports `working` without it and
  leaves the mark alone. muis installs the report calls in its opencode
  plugin; Claude/Codex hooks call the CLI directly.
- Progress: `OSC 9;4;<state>;<percent>` (Windows Terminal / WezTerm / kitty)
  draws a thin bar on the tab: 0 clears, 1 normal, 2 error, 3 indeterminate.
- Browser pane: Ctrl+Shift+B (or the split-window button next to the
  gear) docks an HTML preview to the right of the terminal, and
  Ctrl+Shift+U jumps to its address bar; × closes it. Drag the left edge
  to resize, double-click it to reset. Back/forward step the pane's own URL
  history (the framed page's history is cross-origin and unreadable);
  `{}` toggles the WebView inspector in the native window. Escape in the
  address bar reverts to the loaded page and puts the keyboard back in the
  terminal. Agents open the pane with `muis-agent open http://localhost:5173`;
  opencode exposes the same call as the `muis_open_url` tool, so a coding turn
  can show its own dev server or generated page without leaving muis. Pages
  that refuse framing get the ↗ button, which hands the URL to the system
  browser. The pane remembers one URL per session and switches with it.
- Tab tooltips show the agent and model, git branch, listening ports, and a
  turn count, fetched on hover so idle tabs do not scan `/proc`.

## Shell integration

`muis shell-integration install` writes OSC 133 command markers for fish, zsh
or bash (`--shell` overrides `$SHELL`); `uninstall` removes them and restores
the rc file byte-for-byte; `print` shows the snippet without touching anything.
fish gets a `conf.d` file, zsh and bash a sourced file plus one marked block.
bash only gets the end marker: a start marker needs a `DEBUG` trap, which fires
inside functions and pipelines, so the command line there still comes from
muis' keystroke capture.

## History

The daemon appends each session's output to `<state>/muis/history/<session>.log`
(8 MiB per session, one rotated `.log.1`, `--history-bytes 0` disables) so it
survives both the process and the window. `muis-ctl history <query> [--limit N]`
searches it case-insensitively, strips ANSI first so colour codes cannot split
a match, and works with muis closed. `muis-ctl history --clear` empties the
files in place (so a running daemon's open handle stays valid), and
`muis-ctl history off|on <session>` stops or resumes capture for one session.

The daemon also writes `<state>/muis/audit.log` (0600) for every `send`: the
timestamp, peer uid, connection, session and byte count. Input content is
deliberately not logged. The socket is `0600` and the daemon rejects a peer
whose uid differs from its own.

## Themes

The built-ins (`default`, `tokyo-night`, `gruvbox`, `dracula`, `catppuccin`,
`nord`, `veldmuis`, `orng`) live in code. Drop a pack in
`~/.config/muis/themes/*.json` and it appears in settings, in the native window
and in the browser hosts alike:

```json
{ "name": "ember", "accent": "#ec5b2b", "accent2": "#ee7948", "green": "#7fd88f" }
```

`accent`, `accent2` and `green` are required `#rrggbb` values; `promptPath` is
optional and falls back to `green`. An invalid file is skipped with a log line
rather than hiding the other packs. Packs load before the configured theme is
applied, so a pack name in `muis.json` works on first paint. muis re-reads the
pack directory and `muis.json` every few seconds, so edits apply without a
restart; a deleted pack disappears and an open settings dialog is left alone.

## Releases

`auto-release` runs daily at 12:00 Africa/Johannesburg (10:00 UTC). If `main`
has commits since the last `v*` tag and main CI is green, it opens a single
`chore: release vX.Y.Z` pull request that bumps `crates/muis-shell/tauri.conf.json`.
If a previous run pushed the branch but failed before opening the PR, the next
run reuses that branch once its version matches the proposed one. Merging it
is the release trigger: `tag-release` waits for main CI, then dispatches the
release workflow for that version, which builds, signs and publishes the Linux
tarball. The release workflow also still accepts a pushed `v*` tag, as long as
the tag matches `tauri.conf.json`.

Veldmuis's `muis-release-watch` proposes its own pin bump from the signed
release.

## MCP

`muis-mcp` speaks MCP over stdio and exposes the control surface as tools:
`muis_ls`, `muis_capture`, `muis_ports`, `muis_focus`, `muis_new_tab`,
`muis_new_agent_tab`, `muis_new_worktree`, `muis_view`, `muis_open_url`. They
go through the same daemon socket and window as
`muis-ctl`, so an agent can only do what the control surface allows; with the
window closed they answer that no window is attached.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.muis]
command = "muis-mcp"
```

opencode: add a local MCP server named `muis` whose command is `muis-mcp`.

## Tests

- `cargo test --workspace`: config load/save, shell probe, IPC roundtrips
  + shared fixture, and a live `muis-worker` stdio roundtrip (real pty,
  echo, exit code 42).
- `npm test` in `src-ui`: theme values locked to the target HTML, session
  store behavior, same IPC fixture from the TS side.
- `cargo test -p muis-server`: serves the embedded bundle, answers the RPC
  surface, and drives a real pty over the WebSocket end to end.
- Selenium preview interaction tests (headless Chrome): build the UI,
  start `python3 -m http.server 4173 --directory src-ui/dist`, then run
  `MUIS_URL=http://127.0.0.1:4173 npm test --prefix tests/e2e`.
- Native no-desktop smoke test (real Tauri + WebKit + PTY): install
  Xvfb, xauth, and ImageMagick, then run:

  ```sh
  npm ci --prefix src-ui
  npm run build --prefix src-ui
  cargo build --locked -p muis-shell -p muis-worker
  npm ci --prefix tests/e2e
  npm run test:live:x11 --prefix tests/e2e
  ```

  A debug-only test hook sends a unique command through the UI/worker
  bridge; the shell writes a marker file proving it reached the real PTY,
  and the test writes a screenshot artifact under
  `tests/e2e/artifacts/live-x11/`.
- CI runs all three layers: Rust/PTY, Selenium browser interactions,
  and native Tauri PTY smoke under Xvfb. The Xvfb test uses the same
  terminal-focus shortcut, not monitor coordinates.

## Shell integration (cwd + titles)

Fish on Veldmuis already reports cwd (OSC 7) and titles (OSC 0), so
tabs track `cd` with no setup. Other shells need a prompt hook, e.g.
bash:

```sh
muis_osc7() { printf '\e]7;file://%s%s\e\\' "$HOSTNAME" "$PWD"; }
PROMPT_COMMAND="muis_osc7${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
```

## Fastfetch preset

`data/fastfetch/muis.jsonc` is a self-contained fastfetch preset with an
inline muis logo in the Breeze accent color. Install it into a preset
search path and run it by name:

```sh
mkdir -p ~/.local/share/fastfetch/presets
cp fastfetch/muis.jsonc ~/.local/share/fastfetch/presets/
fastfetch --config muis
```

The release tarball carries it under `fastfetch/`. A system-wide install
(`/usr/share/fastfetch/presets/muis.jsonc`) is up to the packager.

