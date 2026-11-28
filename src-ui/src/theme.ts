/**
 * muis theme. Values mirror ../wezterm-web/index.html (:root tokens).
 * The old Muis Dark mock (design/mock.html) is superseded.
 */
export const MUIS_THEME = {
  termBg: "#1d2023",
  termFg: "#fcfcfc",
  chromeBg: "#232629",
  chromeFg: "#fcfcfc",
  dim: "#9ca4ab",
  accent: "#3daee9",
  accent2: "#7bbfb6",
  green: "#9ece6a",
  yellow: "#e0af68",
  red: "#da4453",
  selectedBg: "#31363b",
  selectedFg: "#fcfcfc",
  border: "#3a4147",
  borderDark: "#17191b",
  radius: 4,
  termFont: "'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace",
  uiFont: "'Noto Sans',system-ui,'Segoe UI',Roboto,sans-serif",
  uiSizePt: 10,
} as const;

/** Stable color per name — rename something and its color follows (mock). */
const PALETTE = [
  "#7aa2f7", // blue
  "#9ece6a", // green
  "#e0af68", // yellow
  "#bb9af7", // purple
  "#7dcfff", // cyan
  "#f7768e", // pink
  "#56b6c2", // teal
  "#c678dd", // magenta
  "#ff9e64", // orange
  "#f75f5f", // red
  "#b9f27c", // lime
  "#5eead4", // aquamarine
  "#818cf8", // indigo
  "#e879f9", // fuchsia
  "#fda4af", // rose
];

function paletteIndex(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h % PALETTE.length;
}

export function colorFor(name: string): string {
  return PALETTE[paletteIndex(name)];
}

/**
 * Colors for the open sessions. Each name keeps its stable hash color where
 * possible, but colliding names are nudged to the next free palette slot so
 * every session is visually distinct. Assignment is order-independent (names
 * are sorted) so reordering sessions does not recolor them.
 */
export function sessionColorMap(names: readonly string[]): Map<string, string> {
  const unique = [...new Set(names)].sort();
  const taken = new Set<string>();
  const map = new Map<string, string>();
  for (const name of unique) {
    const start = paletteIndex(name);
    let col = PALETTE[start];
    for (let step = 0; step < PALETTE.length; step++) {
      const candidate = PALETTE[(start + step) % PALETTE.length];
      if (!taken.has(candidate)) {
        col = candidate;
        break;
      }
    }
    taken.add(col);
    map.set(name, col);
  }
  return map;
}

/**
 * Accent themes from the mock (../wezterm-web/index.html). Each recolors
 * the terminal accents and the chrome accent variables; the Breeze
 * background/foreground stays put. `default` is the base Muis look.
 */
export interface ThemeSpec {
  accent: string;
  accent2: string;
  green: string;
  promptPath: string;
}

export const THEMES: Record<string, ThemeSpec> = {
  default: {
    accent: MUIS_THEME.accent,
    accent2: MUIS_THEME.accent2,
    green: MUIS_THEME.green,
    promptPath: MUIS_THEME.green,
  },
  "tokyo-night": {
    accent: "#7aa2f7",
    accent2: "#bb9af7",
    green: "#9ece6a",
    promptPath: "#9ece6a",
  },
  gruvbox: {
    accent: "#fabd2f",
    accent2: "#d3869b",
    green: "#b8bb26",
    promptPath: "#b8bb26",
  },
  dracula: {
    accent: "#bd93f9",
    accent2: "#ff79c6",
    green: "#50fa7b",
    promptPath: "#50fa7b",
  },
  catppuccin: {
    accent: "#89b4fa",
    accent2: "#cba6f7",
    green: "#a6e3a1",
    promptPath: "#a6e3a1",
  },
  nord: {
    accent: "#88c0d0",
    accent2: "#b48ead",
    green: "#a3be8c",
    promptPath: "#a3be8c",
  },
  /** Veldmuis Dawn wallpaper + KDE accent (240,176,48). */
  veldmuis: {
    accent: "#f0b030",
    accent2: "#e08040",
    green: "#b8bb26",
    promptPath: "#f0b030",
  },
  /** OpenCode's built-in `orng` palette (#EC5B2B). */
  orng: {
    accent: "#ec5b2b",
    accent2: "#ee7948",
    green: "#7fd88f",
    promptPath: "#e5c07b",
  },
};

/**
 * Merge user theme packs (`~/.config/muis/themes/*.json`) into the built-ins.
 * A pack may override a built-in name on purpose; invalid ones never reach
 * here (the shell validates them).
 */
export function registerThemePacks(packs: Record<string, ThemeSpec>): void {
  for (const [name, spec] of Object.entries(packs)) {
    if (!name || !/^#[0-9a-f]{6}$/i.test(spec.accent)) continue;
    THEMES[name] = spec;
  }
}

/** The built-ins, snapshotted before any pack can override a name. */
const BUILTIN_THEMES: Record<string, ThemeSpec> = { ...THEMES };

/**
 * Drop every loaded pack and restore the built-ins. Live reload needs this:
 * merge-only registration leaves a deleted pack selectable forever.
 */
export function resetThemePacks(): void {
  for (const name of Object.keys(THEMES)) {
    if (!(name in BUILTIN_THEMES)) delete THEMES[name];
  }
  Object.assign(THEMES, BUILTIN_THEMES);
}

export function themeNames(): string[] {
  return Object.keys(THEMES);
}

/** Recolor the chrome accent variables for the given theme name. */
export function applyTheme(name: string | null): void {
  const t = THEMES[name ?? "default"] ?? THEMES.default;
  const r = document.documentElement.style;
  r.setProperty("--accent", t.accent);
  r.setProperty("--accent2", t.accent2);
  r.setProperty("--green", t.green);
  r.setProperty("--cyan", t.accent);
  r.setProperty("--prompt-user", t.accent);
  r.setProperty("--prompt-host", t.accent2);
  r.setProperty("--prompt-path", t.promptPath);
}

/** xterm.js theme mapping for the terminal surface. */
export function xtermTheme(name: string | null = null) {
  const base = {
    background: MUIS_THEME.termBg,
    foreground: MUIS_THEME.termFg,
    cursor: MUIS_THEME.accent,
    cursorAccent: MUIS_THEME.termBg,
    selectionBackground: "#3daee955",
    selectionForeground: MUIS_THEME.termFg,
    black: "#1d2023",
    red: "#f7768e",
    green: MUIS_THEME.green,
    yellow: MUIS_THEME.yellow,
    blue: MUIS_THEME.accent,
    magenta: "#bb9af7",
    cyan: MUIS_THEME.accent2,
    white: "#c5cddb",
    brightBlack: "#4a5258",
    brightRed: "#ff7a93",
    brightGreen: "#b8e986",
    brightYellow: "#e5c07b",
    brightBlue: "#7dcfff",
    brightMagenta: "#c678dd",
    brightCyan: "#56b6c2",
    brightWhite: "#ffffff",
  };
  if (!name || name === "default" || !THEMES[name]) return base;
  const t = THEMES[name];
  return {
    ...base,
    cursor: t.accent,
    selectionBackground: `${t.accent}55`,
    green: t.green,
    blue: t.accent,
    cyan: t.accent2,
    brightGreen: t.green,
    brightBlue: t.accent,
    brightCyan: t.accent2,
  };
}
