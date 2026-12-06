/**
 * Notification chrome, end to end.
 *
 * The static production build is served with no backend, so main.ts exposes
 * `window.__muisEvent`: it replays exactly the events the shell forwards
 * (`muis-agent-state`, `muis-notify`, …) through the real handlers and the
 * real render path. That makes the tab chips, session dots, window title and
 * needs-you queue testable without an agent, an opencode server or a pty.
 *
 * Run like the rest of the browser suite:
 *   1. serve the UI:  python3 -m http.server 4173 --directory src-ui/dist
 *   2. run:           MUIS_URL=http://localhost:4173 npm test --prefix tests/e2e
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Builder, By, until } from "selenium-webdriver";
import chrome from "selenium-webdriver/chrome.js";

const URL = process.env.MUIS_URL ?? "http://localhost:4173";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = process.env.SHOTS_DIR ?? path.join(HERE, "artifacts", "shots");
const CHROME_BIN =
  process.env.CHROME_BIN ??
  path.join(
    process.env.HOME ?? "~",
    ".cache/ms-playwright/chromium-1228/chrome-linux64/chrome",
  );

// Simulator accent (#3daee9) and completion green (#9ece6a) from style.css.
const ACCENT = "rgb(61, 174, 233)";
const GREEN = "rgb(158, 206, 106)";

let driver;
let shotN = 0;

async function shot(name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  shotN++;
  const file = path.join(SHOTS, `${String(shotN).padStart(2, "0")}-${name}.png`);
  await driver.takeScreenshot().then((png) => fs.writeFileSync(file, png, "base64"));
  return file;
}

async function sessions() {
  return driver.findElements(By.css(".session"));
}

async function tabs() {
  return driver.findElements(By.css("#tabbar .tab"));
}

async function activeSessionIndex() {
  const els = await sessions();
  for (let i = 0; i < els.length; i++) {
    const cls = await els[i].getAttribute("class");
    if (cls.split(" ").includes("active")) return i;
  }
  return -1;
}

async function clickSession(index) {
  const rows = await sessions();
  await rows[index].click();
  await driver.wait(async () => (await activeSessionIndex()) === index, 3000);
}

/** Create a session through the in-app dialog (name, default directory). */
async function createSession(name) {
  await driver.findElement(By.css(".side-footer .btn")).click();
  const overlay = await driver.wait(
    until.elementLocated(By.css(".session-overlay")),
    5000,
  );
  await driver.wait(async () => overlay.isDisplayed(), 5000);
  const nameInput = await overlay.findElement(By.css('input[type="text"]'));
  await nameInput.clear();
  await nameInput.sendKeys(name);
  await overlay.findElement(By.xpath('.//button[text()="Create"]')).click();
  await driver.wait(async () => !(await overlay.isDisplayed()), 5000);
}

/** The store snapshot main.ts already exposes for headless diagnosis. */
async function debugStore() {
  return driver.executeScript(() => window.__muisDebug().store);
}

/** The active tab's id, so events route without depending on a saved session. */
async function activeTabId() {
  const store = await debugStore();
  return store.workspaces[store.current].tabs[store.workspaces[store.current].active].id;
}

/** Replay one shell event; a zero means the subscription was renamed away. */
async function emit(event, payload) {
  const delivered = await driver.executeScript(
    ([name, data]) => window.__muisEvent(name, data),
    [event, payload],
  );
  assert.ok(delivered > 0, `${event} had no registered handler`);
  return delivered;
}

/** The active tab's state chip: text, class list and resolved colour. */
async function chip() {
  const els = await driver.findElements(By.css("#tabbar .tab .t-state"));
  if (els.length === 0) return null;
  return driver.executeScript((el) => ({
    text: el.textContent.trim(),
    cls: el.className,
    bg: getComputedStyle(el).backgroundColor,
  }), els[0]);
}

async function tabClasses() {
  const els = await tabs();
  return els[0]?.getAttribute("class") ?? "";
}

async function title() {
  return driver.getTitle();
}

async function sessionBadge(index) {
  const els = await sessions();
  return driver.executeScript((row) => {
    const badge = row.querySelector(".s-badge");
    const dot = row.querySelector(".s-dot");
    return {
      badge: badge ? badge.textContent.trim() : null,
      dot: dot ? dot.className : null,
    };
  }, els[index]);
}

describe("notification chrome", () => {
  let homeTab;

  before(async () => {
    const options = new chrome.Options()
      .setChromeBinaryPath(CHROME_BIN)
      .addArguments("--headless=new", "--no-sandbox", "--window-size=1280,800");
    driver = await new Builder().forBrowser("chrome").setChromeOptions(options).build();
    await driver.get(URL);
    await driver.wait(until.elementLocated(By.css(".xterm")), 15000);
    const hasHook = await driver.executeScript(
      () => typeof window.__muisEvent === "function",
    );
    assert.ok(hasHook, "the no-backend event hook must be present in the test build");
    homeTab = await activeTabId();
  });

  after(async () => {
    await driver?.quit();
  });

  it("reads a working chip as activity and a finished one as the completion green", async () => {
    await emit("muis-agent-state", {
      state: "working",
      tab_id: homeTab,
      agent: "opencode",
      model: "test-model",
    });
    let state = await chip();
    assert.equal(state?.text, "working");
    assert.match(state?.cls ?? "", /working/);
    assert.equal(state?.bg, ACCENT, "working must not borrow the completion green");
    assert.doesNotMatch(await tabClasses(), /(^| )done( |$)/);

    await emit("muis-agent-state", { state: "done", tab_id: homeTab });
    state = await chip();
    assert.equal(state?.text, "waiting");
    assert.equal(state?.bg, GREEN);
    assert.match(await tabClasses(), /(^| )done( |$)/);

    // The user picked the work back up: state and colour move to working.
    await emit("muis-agent-state", { state: "working", tab_id: homeTab, resumed: true });
    state = await chip();
    assert.equal(state?.text, "working");
    assert.equal(state?.bg, ACCENT);
    assert.doesNotMatch(await tabClasses(), /(^| )done( |$)/);
    await shot("notify-working-chip");
  });

  it("badges the session and title for a hidden completion, then demotes it", async () => {
    await createSession("notify-b");
    assert.ok((await activeSessionIndex()) > 0);
    await emit("muis-agent-state", { state: "done", tab_id: homeTab });

    assert.deepEqual(await sessionBadge(0), {
      badge: "1",
      dot: "s-dot notify unseen",
    });
    assert.match(await title(), /● \(1\) waiting — muis/);
    await shot("notify-hidden-done");

    await clickSession(0);
    const state = await chip();
    assert.equal(state?.text, "waiting");
    assert.doesNotMatch(state?.cls ?? "", /unseen/, "looking at it stops the pulse");
    assert.deepEqual(
      await sessionBadge(0),
      { badge: null, dot: null },
      "the session on screen stays quiet; its tab carries the mark",
    );
    assert.match(await title(), /● \(1\) waiting — muis/, "a seen alert still counts");

    await emit("muis-agent-state", { state: "working", tab_id: homeTab, resumed: true });
    assert.equal((await sessionBadge(0)).badge, null);
    assert.equal(await title(), "muis — home");
  });

  it("surfaces a blocked agent in the session rail and the needs-you queue", async () => {
    // Two sessions exist: home (0) holds the tab, notify-b (1) hides it.
    await clickSession(1);
    await emit("muis-agent-state", {
      state: "blocked",
      tab_id: homeTab,
      agent: "opencode",
    });

    const dot = (await sessionBadge(0)).dot ?? "";
    assert.match(dot, /blocked/);
    assert.equal((await sessionBadge(0)).badge, "1");

    await driver.executeScript(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "i",
          code: "KeyI",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const overlay = await driver.wait(
      until.elementLocated(By.css(".inbox-box")),
      3000,
    );
    await driver.wait(async () => overlay.isDisplayed(), 3000);
    const row = await driver.wait(
      until.elementLocated(By.css(".inbox-item")),
      3000,
    );
    assert.match(await row.getAttribute("innerText"), /home · opencode/);
    const rowDot = await row.findElement(By.css(".inbox-dot"));
    assert.match(await rowDot.getAttribute("class"), /blocked/);
    await shot("notify-needs-you");
    // The box owns the key handler; Escape on window would never reach it.
    await driver.executeScript(() => {
      const box = document.querySelector(".inbox-box");
      box.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await driver.wait(async () => !(await overlay.isDisplayed()), 3000);

    await clickSession(0);
    await emit("muis-agent-state", { state: "working", tab_id: homeTab, resumed: true });
    await clickSession(1);
    assert.deepEqual(
      await sessionBadge(0),
      { badge: null, dot: null },
      "resuming clears the blocked dot on the hidden session",
    );
  });

  it("pulses a background muis-notify and clears it when the agent resumes", async () => {
    await clickSession(1);
    // Settle the agent to idle so the waiting mark, not the state chip, is
    // what the tab shows when the CLI notification arrives.
    await emit("muis-agent-state", { state: "idle", tab_id: homeTab });
    await emit("muis-notify", {
      tab_id: homeTab,
      body: "command finished",
      title: "notify",
    });

    assert.deepEqual(await sessionBadge(0), {
      badge: "1",
      dot: "s-dot notify unseen",
    });
    await clickSession(0);
    assert.equal((await chip())?.text, "waiting");

    await emit("muis-agent-state", { state: "working", tab_id: homeTab, resumed: true });
    assert.equal((await chip())?.text, "working");
    assert.equal(await title(), "muis — home");
  });
});
