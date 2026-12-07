import { describe, expect, it } from "vitest";
import {
  anyTabBusy,
  forgetTab,
  isTabBusy,
  newActivityState,
  noteOutput,
  noteSpawned,
} from "./activity";

describe("activity", () => {
  it("fresh tabs are busy (young), exited tabs never are", () => {
    const s = newActivityState();
    s.spawnedAt.set("t1", 1000);
    expect(isTabBusy(s, "t1", 2000)).toBe(true);
    s.exited.add("t1");
    expect(isTabBusy(s, "t1", 2000)).toBe(false);
  });

  it("recent output keeps a tab busy, old output does not", () => {
    const s = newActivityState();
    s.spawnedAt.set("t1", 0);
    s.lastOutputAt.set("t1", 100000);
    expect(isTabBusy(s, "t1", 100000 + 59000)).toBe(true);
    expect(isTabBusy(s, "t1", 100000 + 61000)).toBe(false);
    expect(isTabBusy(s, "ghost", 100000)).toBe(false);
  });

  it("a live pty clears a stale exited mark on spawn or output", () => {
    const s = newActivityState();
    s.exited.add("t1");
    expect(noteSpawned(s, "t1", 2000)).toBe(true);
    expect(s.exited.has("t1")).toBe(false);
    // A second, unrelated exit frame must not come back on its own, but a
    // later output chunk is still proof of life.
    s.exited.add("t1");
    expect(noteOutput(s, "t1", 3000)).toBe(true);
    expect(s.exited.has("t1")).toBe(false);
    // No mark, no churn: the render path must not run for every byte.
    expect(noteOutput(s, "t1", 4000)).toBe(false);
  });

  it("aggregates across tabs and forgets closed ones", () => {
    const s = newActivityState();
    s.spawnedAt.set("t1", 0);
    s.spawnedAt.set("t2", 0);
    s.exited.add("t1");
    s.exited.add("t2");
    expect(anyTabBusy(s, ["t1", "t2"], 1000)).toBe(false);
    s.exited.delete("t2");
    s.lastOutputAt.set("t2", 1000);
    expect(anyTabBusy(s, ["t1", "t2"], 2000)).toBe(true);
    forgetTab(s, "t2");
    expect(anyTabBusy(s, ["t1", "t2"], 2000)).toBe(false);
  });
});
