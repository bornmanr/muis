# Deferred work

Parked, not blocked. Nothing here is next until the terminal itself is
solid and the project is otherwise quiet.

## On hold until muis is 100% sorted

- **Snor follow-ups.** The panel, supervisor, and streaming path are
  implemented (`crates/muis-shell/src/snor.rs`, `src-ui/src/snor.ts`,
  plan: `docs/snor-plan.md`). Read-only lookups (`/git`, `/docs`,
  `/file`, `/todos`, `/sessions`) and the verified model catalog are
  implemented. Still open: model-chosen tools and the unload/idle
  policy. One conversation per window persists in `snor.json` without
  the attached terminal context; the system prompt lives in
  `snor-system.md` and is seeded from the built-in default.
- **Snor actions.** Next slice after the read-only panel: approval-gated
  window verbs through the control surface (`ui ls/capture/new-tab/focus`,
  sending a line to a tab) so Snor can start sessions and hand prompts to
  the Codex/opencode TUIs already running. No raw shell, every call shown
  in the transcript before it runs.
- **neofetch/fastfetch branding.** Add a fastfetch preset/logo for
  muis/Veldmuis. muis already exports `TERM_PROGRAM=muis` for spawned
  shells (`crates/muis-worker/src/main.rs`).

## Removed build paths

Windows (portable exe and installer), Flatpak, AppImage, and the AUR package
were removed to keep the build and release path focused on the Linux artifact
Veldmuis repackages (`muis-<version>-x86_64-linux.tar.gz`). Their CI jobs,
packaging files, docs, and platform-specific code are gone.

Windows is now supported from source instead, through the browser server
(`cargo run -p muis-server`, see the README): the same crates compile for
`x86_64-pc-windows-gnu`, CI cross-checks them, and there is deliberately no
installer, no WebView2 dependency, and no packaged `.exe` to hand around.
A packaged Windows artifact stays deferred.

Restore from git history if support is revisited: start with the tree before
this removal, especially `.github/workflows/release.yml`, `packaging/flatpak/`,
`aur/`, `crates/muis-shell/tauri.conf.json`, and the platform branches in
`crates/muis-worker`.

## Settled scope

- **Updates:** package managers only. muis makes no update checks and never
  self-updates; the website links to GitHub releases.
- **Website:** the landing page lives in `ruannnebornman/muis-website` and is
  deployed to `muis.veldmuislinux.org` through Cloudflare Pages.
- **Packaging:** the single Linux tarball. Windows, Flatpak, AppImage, and AUR
  stay removed.
- **aarch64:** not planned; Veldmuis targets x86_64.

## Abandoned

- **Veldmuis default terminal** (rollout Phase 4). Veldmuis ships Konsole
  as its default; muis is an optional `veldmuis-muis` package. The old
  `veldmuis-kaazrot`/wezterm default-terminal wiring is gone.
- **Export/import of session state.** It existed for the HTML preview
  mock only; not wanted.
- **Split panes.** Not wanted; muis is one terminal per tab.
