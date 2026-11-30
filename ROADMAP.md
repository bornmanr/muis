# muis roadmap (v2: Rust + xterm.js + Tauri)

Target: `../wezterm-web/index.html` (Breeze chrome, blue accent).
`design/mock.html` (Muis Dark) is superseded.
The v1 Qt roadmap is superseded; its behavior specs (sessions as
folder-workspaces, dirty-tab confirm, config persistence) carry over and
get re-locked by the tests below.

Legend: `[x]` settled+locked · `[~]` decided, needs test · `[ ]` open.

## Settled (locked by tests)

- [x] Session model: workspaces with tabs, per-workspace visible tab,
      switching, close/remove clamping (`muis-core` session tests +
      `src-ui` sessions tests, same rules both sides)
- [x] Config load/save/defaults; corrupt file errors instead of
      silently resetting
- [x] Shell probe (fish-first on Linux)
- [x] UI/worker IPC: all 8 frames roundtrip + shared fixture
      (`tests/fixtures/ipc-frames.jsonl` tested from Rust AND TypeScript)
- [x] Worker stdio roundtrip: real pty echo, `exit 42` propagates,
      unknown-pty/duplicate-id/bad-shell error
- [x] Theme locked to the mock palette + shape (vitest)
- [x] Search controller (open/close/next/prev/clear, missing addon)
- [x] AppConfig per-field fallback + effective font size
- [x] Busy-tab rules (young/recent-output, exited never, forget)
- [x] OSC 7/0/2 observer incl. split chunks, title placeholder rule
- [x] Side-panel registry (toggle/single-visible/unregister)
- [x] Config persistence helpers (missing→empty, garbage rejected)
- [x] Breeze re-theme: titlebar+search+win controls, sessions sidebar
      with per-name tiles, browser tabbar with done states, statusbar
      (session/tab, cwd, git branch, user, clock, shell)
- [x] Window commands (minimize/toggle-maximize/close) + capabilities
- [x] git_branch + sys_info shell commands
- [x] CWD-aware new tabs: new tabs inherit the active tab's live
      shell-reported cwd (OSC 7), falling back to the workspace dir
      (`newTabCwd` + `sessions` tests)
- [x] CI green: workflow runs on PRs and `main` pushes (rust, ui,
      browser-e2e, native-xvfb-e2e)
- [x] One `muis-worker` process per session; UI holds no pty state:
      `WorkerPool` keeps one child per session, spawn is idempotent,
      and stopping one session leaves the others running (bridge tests
      via an injected event sink)
- [x] Tauri 2 shell, worker binary resolved as a sibling sidecar: the
      native Xvfb smoke stages `muis` + `muis-worker` like a package and
      launches from there, proving resolution relative to the shell
- [x] NVIDIA workarounds: `WEBKIT_DISABLE_DMABUF_RENDERER=1` at startup
      unless overridden (unit-tested), and xterm uses the WebGL renderer
      with automatic fallback to canvas
- [x] Snor assistant slice: side panel docked into `.main`, resizable
      per workspace width, supervised `llama-server` child (lazy start,
      loopback + per-launch key, `/health`), streamed chat with stop,
      explicit terminal context, and settings for model/server paths
- [x] Snor conversations persist per workspace (`snor.json`); attached
      terminal context is never written to disk
- [x] Snor read-only workspace lookups (`/git`, `/docs`, `/file`) are
      workspace-scoped; no model-chosen paths and no writes
- [x] Snor model catalog: three verified presets download on request
      with resume and sha256 checks; weights are never bundled
- [x] Snor `/todos` and `/sessions` read the opencode index pushed by
      the muis plugin (`todo.updated` -> `muis-agent --todo-done/--todo-total`)
- [x] Snor plans: one approval-gated plan per reply (`tab`, `focus`,
      `send`, `read`, `wait`), rendered as a card with the exact targets
      and text; `send` refuses plain shells, the results come back in one
      continuation turn, and nothing runs without a click

## Queue (agreed, in order)

- [x] D12b: daemon forwards UI verbs (`new-tab`, `focus`, `capture`, `inbox`)
      to the attached window and correlates the reply by id.
- [x] D13: `muis mcp` mapping capture/focus/view/open_url onto the same verbs.
- [~] D10 retired: the pane is an iframe, so the same-origin policy forbids
      scripting it (a dev server on another port is another origin). Use
      Playwright or chrome-devtools MCP for browser automation instead; a
      CDP-driven pane would be a separate project.
- [x] P2 tail: replay buffered output on attach, then scrollback to disk with
      retention and cross-session search.
- [x] Browser hosts attach to `muis-daemon`; closing a tab detaches. A
      `?spectate=1` attachment is read-only.
- [x] Auto-release: `auto-release` runs at 12:00 Africa/Johannesburg
      (10:00 UTC) and, when main has commits since the last tag and main CI is
      green, opens one `chore: release vX.Y.Z` pull request that bumps
      `crates/muis-shell/tauri.conf.json`. A branch left behind by a failed
      PR step is reused once its version matches. `tag-release` then
      dispatches the release workflow once main is green, because a tag pushed
      with `GITHUB_TOKEN` would not start one. Veldmuis's own release watch
      picks the signed release up afterwards.
- [x] P4: shell-integration installer, documented config + theme packs,
      worktree-per-tab, task launcher, memory conventions.

## After this pass

- Native second-window read-only spectator (the browser spectator exists).
- Browser pane is one shared dock across sessions; whether pages should be
  per-session is an open decision (the pane remembers one URL per session, but
  the dock/frame itself is shared).
- Multiple browser-pane pages (D11 verdict deferred tabs; one page per session
  is the current contract).
- D33 `--capture` and D16 command blocks stay deferred with D16.
- Workspace templates (the optional half of D30).
- App⇄tab handoff (D35) still needs `muis-server` in the release tarball.

## To build (in suggested order)

- [ ] Nothing open here.

## Removed

- Windows, Flatpak, AppImage, and AUR packaging. muis now builds and ships
  only the Linux artifact Veldmuis consumes. The removed jobs, packaging,
  docs, and platform code remain in git history; see `docs/deferred.md`
  before restoring any of them.

## Abandoned

- Making muis the Veldmuis default terminal. Veldmuis ships Konsole; muis
  is an optional `veldmuis-muis` package. See `docs/deferred.md`.

## Deferred

Parked until the terminal itself is polished. See `docs/deferred.md`:

- Snor follow-ups (plan: `docs/snor-plan.md`): model-chosen tools and
  the unload/idle policy
- neofetch/fastfetch branding
