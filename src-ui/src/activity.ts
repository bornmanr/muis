/**
 * Busy-tab tracking for close confirmations. A tab is "busy" while its
 * pty is alive and it produced output recently (or is very young) —
 * closing it would kill something the user probably still wants.
 * Pure time-in-millis logic so it unit-tests with fake clocks.
 */

export const BUSY_WINDOW_MS = 60000;

export interface ActivityState {
  /** Last output timestamp per tab, missing = never produced output. */
  lastOutputAt: Map<string, number>;
  /** Tabs whose pty already exited (never busy). */
  exited: Set<string>;
  /** When each tab's pty was spawned. */
  spawnedAt: Map<string, number>;
}

export function newActivityState(): ActivityState {
  return { lastOutputAt: new Map(), exited: new Set(), spawnedAt: new Map() };
}

export function isTabBusy(state: ActivityState, tabId: string, now: number): boolean {
  if (state.exited.has(tabId)) return false;
  const spawned = state.spawnedAt.get(tabId);
  if (spawned !== undefined && now - spawned < BUSY_WINDOW_MS) return true;
  const last = state.lastOutputAt.get(tabId);
  return last !== undefined && now - last < BUSY_WINDOW_MS;
}

export function anyTabBusy(state: ActivityState, tabIds: string[], now: number): boolean {
  return tabIds.some((id) => isTabBusy(state, id, now));
}

/**
 * The pty accepted a fresh spawn. Whatever an old pty's exit frame said, the
 * tab has a live process again, so the "done"/exited mark is wrong. Returns
 * true when a stale mark was cleared.
 */
export function noteSpawned(state: ActivityState, tabId: string, now: number): boolean {
  state.spawnedAt.set(tabId, now);
  return state.exited.delete(tabId);
}

/**
 * The pty produced output, which is proof it is alive. A stale exit frame
 * can arrive after a respawn (the old process really did exit); the next
 * byte of output clears the mark instead of leaving a live tab labelled
 * "done" forever. Returns true when the mark was cleared.
 */
export function noteOutput(state: ActivityState, tabId: string, now: number): boolean {
  state.lastOutputAt.set(tabId, now);
  return state.exited.delete(tabId);
}

export function forgetTab(state: ActivityState, tabId: string): void {
  state.lastOutputAt.delete(tabId);
  state.exited.delete(tabId);
  state.spawnedAt.delete(tabId);
}
