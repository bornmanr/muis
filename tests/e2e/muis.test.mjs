/**
 * Live interaction tests for the muis frontend: real clicks, real keys,
 * real screenshots, driven by Selenium through headless Chromium.
 *
 * Runs against the PRODUCTION BUILD served over plain HTTP
 * (browser/EchoTransport mode — tabs echo instead of real ptys).
 * Real-ptys behavior is covered by the Rust worker roundtrip tests;
 * this suite covers everything a user can click.
 *
 *   1. serve the UI:  python3 -m http.server 4173 --directory src-ui/dist
 *   2. run:           MUIS_URL=http://localhost:4173 npm test --prefix tests/e2e
 *
 * Screenshots land in $SHOTS_DIR (default tests/e2e/shots/).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Builder, By, Key, until } from "selenium-webdriver";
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

let driver;
let shotN = 0;

async function shot(name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  shotN++;
  const file = path.join(SHOTS, `${String(shotN).padStart(2, "0")}-${name}.png`);
  await driver.takeScreenshot().then((png) => fs.writeFileSync(file, png, "base64"));
  return file;
}

async function tabs() {
  return driver.findElements(By.css("#tabbar .tab"));
}

async function activeTabIndex() {
  const els = await tabs();
  for (let i = 0; i < els.length; i++) {
    const cls = await els[i].getAttribute("class");
    if (cls.split(" ").includes("active")) return i;
  }
  return -1;
}

async function activeSessionIndex() {
  const els = await driver.findElements(By.css(".session"));
  for (let i = 0; i < els.length; i++) {
    const cls = await els[i].getAttribute("class");
    if (cls.split(" ").includes("active")) return i;
  }
  return -1;
}

/** Dispatch a chord as a synthetic event (Chrome reserves ctrl+tab etc.). */
async function press(chord) {
  await driver.executeScript((c) => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { ...c, bubbles: true, cancelable: true }),
    );
  }, chord);
}

/** Wait for keyboard focus to land on the active terminal's input. */
async function waitForTerminalFocus() {
  await driver.wait(async () => {
    const active = await driver.switchTo().activeElement();
    return ((await active.getAttribute("class")) || "").includes("xterm-helper-textarea");
  }, 3000);
  return driver.switchTo().activeElement();
}

async function assertOneVisibleTerminal() {
  const state = await driver.executeScript(() => {
    const boxes = [...document.querySelectorAll(".term-wrap .tabbox")];
    return {
      total: boxes.length,
      active: boxes.filter((box) => box.classList.contains("active")).length,
      visible: boxes.filter((box) => {
        const rect = box.getBoundingClientRect();
        return getComputedStyle(box).display !== "none" && rect.width > 0 && rect.height > 0;
      }).length,
    };
  });
  assert.equal(state.active, 1, `expected exactly one active xterm surface, got ${JSON.stringify(state)}`);
  assert.equal(state.visible, 1, `expected exactly one visible xterm surface, got ${JSON.stringify(state)}`);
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

describe("muis chrome", () => {
  before(async () => {
    const options = new chrome.Options()
      .setChromeBinaryPath(CHROME_BIN)
      .addArguments("--headless=new", "--no-sandbox", "--window-size=1280,800");
    driver = await new Builder()
      .forBrowser("chrome")
      .setChromeOptions(options)
      .build();
    await driver.get(URL);
    await driver.wait(until.elementLocated(By.css(".xterm")), 15000);
    await driver.sleep(1500); // fit polling + first paint
  });

  after(async () => {
    await driver?.quit();
  });

  it("renders the target chrome: titlebar, sidebar, tabbar, statusbar, terminal", async () => {
    assert.equal(await driver.findElement(By.css(".app-title")).getText(), "muis");
    assert.match(
      await driver.findElement(By.css(".app-brand .app-vendor")).getText(),
      /^a veldmuis product$/i,
    );
    assert.ok(await driver.findElement(By.css("#titleSearch")).isDisplayed());
    assert.ok((await driver.findElements(By.css(".session"))).length >= 1);
    assert.equal((await tabs()).length, 1);
    const banner = await driver.findElement(By.css(".deprecation-banner"));
    assert.ok(await banner.isDisplayed());
    assert.match(await banner.getText(), /muis is being deprecated/i);
    assert.ok(await driver.findElement(By.css(".statusbar")).isDisplayed());
    assert.ok(await driver.findElement(By.css(".pane-head")).isDisplayed());
    assert.match(await driver.findElement(By.css(".pane-head")).getText(), /ready/);
    // Import/export were removed; only the "+ session" action remains.
    assert.equal((await driver.findElements(By.css(".side-footer .btn"))).length, 1);
    const termText = await driver.findElement(By.css(".xterm")).getText();
    assert.match(termText, /browser preview/);
    await shot("01-chrome");
  });

  it("opens a new tab and marks it active", async () => {
    await driver.findElement(By.css("#tabbar .newtab")).click();
    await driver.wait(async () => (await tabs()).length === 2, 5000);
    assert.equal(await activeTabIndex(), 1);
    await shot("02-two-tabs");
  });

  it("focuses a new tab so typing works without clicking", async () => {
    const active = await waitForTerminalFocus();
    await active.sendKeys("echo new-tab-focus");
    await active.sendKeys(Key.ENTER);
    await driver.wait(
      async () =>
        (await driver.findElement(By.css(".tabbox.active .xterm")).getText()).includes(
          "echo new-tab-focus",
        ),
      5000,
    );
    await shot("02b-new-tab-focused");
  });

  it("switches tabs on click with a visible indicator", async () => {
    await (await tabs())[0].click();
    await driver.wait(async () => (await activeTabIndex()) === 0, 5000);
    const cls = await (await tabs())[0].getAttribute("class");
    assert.ok(cls.split(" ").includes("active"));
    await shot("03-first-tab-active");
  });

  it("focuses the terminal by shortcut and echoes typed input", async () => {
    await driver
      .actions()
      .keyDown(Key.CONTROL)
      .keyDown(Key.SHIFT)
      .sendKeys(Key.F12)
      .keyUp(Key.SHIFT)
      .keyUp(Key.CONTROL)
      .perform();
    const terminalInput = await driver.switchTo().activeElement();
    assert.ok((await terminalInput.getAttribute("class")).includes("xterm-helper-textarea"));
    await terminalInput.sendKeys("echo hi-e2e");
    await terminalInput.sendKeys(Key.ENTER);
    await driver.wait(
      async () => (await driver.findElement(By.css(".xterm")).getText()).includes("echo hi-e2e"),
      5000,
    );
    await shot("04-typed");
  });

  it("labels the active tab with the last command", async () => {
    // Read in-page: renderTabs replaces the tab nodes, so a held element
    // reference goes stale.
    await driver.wait(
      () =>
        driver.executeScript(() => {
          const tab = document.querySelector("#tabbar .tab.active");
          return !!tab && (tab.textContent || "").includes("echo hi-e2e");
        }),
      3000,
    );
    await shot("04b-tab-label");
  });

  it("caps a long tab title at half the app width and keeps close visible", async () => {
    const LONG = "An intentionally long chat title that must ellipsize inside the tab";
    const rect = await driver.manage().window().getRect();
    await driver.manage().window().setRect({ width: 760, height: rect.height });
    // Rename through the same dblclick a user takes, but stub the native
    // prompt so the driver is not blocked.
    await (await tabs())[0].click();
    await driver.executeScript((title) => {
      const w = window;
      w.__muisOrigPrompt = w.prompt;
      w.prompt = () => title;
      const tab = document.querySelector("#tabbar .tab.active");
      tab.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    }, LONG);
    await driver.wait(
      () =>
        driver.executeScript((title) => {
          const tab = document.querySelector("#tabbar .tab.active");
          return !!tab && (tab.getAttribute("title") || "").startsWith(title);
        }, LONG),
      3000,
    );
    const m = await driver.executeScript(() => {
      const app = document.querySelector("#app").getBoundingClientRect();
      const strip = document.querySelector("#tabbar .tab-scroll").getBoundingClientRect();
      const tab = document.querySelector("#tabbar .tab.active");
      const name = tab.querySelector(".t-name");
      const close = tab.querySelector(".x");
      const t = tab.getBoundingClientRect();
      const n = name.getBoundingClientRect();
      const c = close.getBoundingClientRect();
      return {
        appWidth: app.width,
        stripWidth: strip.width,
        tabWidth: t.width,
        tabRight: t.right,
        ellipsized: name.scrollWidth > name.clientWidth + 1,
        nameRight: n.right,
        closeLeft: c.left,
        closeRight: c.right,
        title: tab.getAttribute("title") || "",
      };
    });
    assert.ok(m.tabWidth <= m.appWidth / 2 + 1, `tab ${m.tabWidth}px > half app ${m.appWidth}px`);
    assert.ok(m.tabWidth <= m.stripWidth / 2 + 1, `tab ${m.tabWidth}px > half strip ${m.stripWidth}px`);
    assert.ok(m.ellipsized, "the long label should ellipsize inside the tab");
    // The close button sits after the label and stays inside the tab.
    assert.ok(m.closeLeft >= m.nameRight - 1, "the label overlaps the close button");
    assert.ok(m.closeRight <= m.tabRight + 1, "the close button overflows the tab");
    assert.ok(m.title.startsWith("An intentionally long chat title"), "full title is in the tooltip");
    await shot("04c-tab-width-cap-narrow");

    // The same cap holds in a wide window, where the active tab grows to
    // show more of the title but still stops at half the app width.
    await driver.manage().window().setRect({ width: 1400, height: rect.height });
    await driver.wait(
      () => driver.executeScript(() => document.querySelector("#app").clientWidth > 1200),
      3000,
    );
    const wide = await driver.executeScript(() => {
      const app = document.querySelector("#app").getBoundingClientRect();
      const tab = document.querySelector("#tabbar .tab.active");
      const close = tab.querySelector(".x");
      const t = tab.getBoundingClientRect();
      const c = close.getBoundingClientRect();
      return { appWidth: app.width, tabWidth: t.width, tabRight: t.right, closeRight: c.right };
    });
    assert.ok(wide.tabWidth <= wide.appWidth / 2 + 1, `wide tab ${wide.tabWidth}px > half app`);
    assert.ok(wide.closeRight <= wide.tabRight + 1, "the close button overflows the wide tab");
    await shot("04d-tab-width-cap-wide");
    // Leave the page as the next test expects: original prompt, window size.
    await driver.executeScript(() => {
      const w = window;
      if (w.__muisOrigPrompt) w.prompt = w.__muisOrigPrompt;
      delete w.__muisOrigPrompt;
    });
    await driver.manage().window().setRect({ width: rect.width, height: rect.height });
  });

  it("focuses titlebar search with ctrl+shift+f and searches", async () => {
    await driver
      .actions()
      .keyDown(Key.CONTROL)
      .keyDown(Key.SHIFT)
      .sendKeys("f")
      .keyUp(Key.SHIFT)
      .keyUp(Key.CONTROL)
      .perform();
    const active = await driver.switchTo().activeElement();
    assert.equal(await active.getAttribute("id"), "titleSearch");
    await active.sendKeys("echo");
    await driver.sleep(400);
    assert.equal(await active.getAttribute("value"), "echo");
    await active.sendKeys(Key.ESCAPE);
    await shot("05-search");
  });

  it("opens settings, hides the sessions panel, restores it", async () => {
    await driver
      .actions()
      .keyDown(Key.CONTROL)
      .sendKeys(",")
      .keyUp(Key.CONTROL)
      .perform();
    const overlay = await driver.findElement(By.css(".settings-overlay"));
    await driver.wait(async () => overlay.isDisplayed(), 5000);
    await shot("06-settings");
    // More controls were added over time (cursor blink, bell, statusbar
    // segments), so only assert the ones this test uses exist; the first
    // checkbox is "show sessions" and the first select is the theme.
    const boxes = await overlay.findElements(By.css('input[type="checkbox"]'));
    assert.ok(boxes.length >= 1);
    const themes = await overlay.findElements(By.css("select"));
    assert.ok(themes.length >= 1);
    assert.equal((await themes[0].findElements(By.css("option"))).length, 8);
    await boxes[0].click(); // uncheck
    await overlay.findElement(By.xpath('.//button[text()="Save"]')).click();
    await driver.wait(async () => !(await driver.findElement(By.css(".sidebar")).isDisplayed()), 5000);
    await shot("07-no-sidebar");
    // restore for the remaining tests
    await driver.actions().keyDown(Key.CONTROL).sendKeys(",").keyUp(Key.CONTROL).perform();
    const overlay2 = await driver.findElement(By.css(".settings-overlay"));
    await driver.wait(async () => overlay2.isDisplayed(), 5000);
    await (await overlay2.findElements(By.css('input[type="checkbox"]')))[0].click();
    await overlay2.findElement(By.xpath('.//button[text()="Save"]')).click();
    await driver.wait(async () => driver.findElement(By.css(".sidebar")).isDisplayed(), 5000);
  });

  it("keeps one terminal visible while switching sessions and tabs", async () => {
    await createSession("e2e-second");
    await driver.wait(async () => (await driver.findElements(By.css(".session"))).length === 2, 5000);

    await assertOneVisibleTerminal();
    await shot("08-second-session");

    // Leave the second workspace, switch both tabs in the first, then
    // return. A previous session's xterm must remain hidden each time.
    await (await driver.findElements(By.css(".session")))[0].click();
    await assertOneVisibleTerminal();
    const firstWorkspaceTabs = await tabs();
    assert.equal(firstWorkspaceTabs.length, 2);
    await firstWorkspaceTabs[0].click();
    await assertOneVisibleTerminal();
    await (await tabs())[1].click();
    await assertOneVisibleTerminal();
    await (await driver.findElements(By.css(".session")))[1].click();
    await assertOneVisibleTerminal();
    await shot("09-session-switches-one-terminal");
  });

  it("cycles tabs with ctrl+tab and ctrl+shift+tab", async () => {
    await (await driver.findElements(By.css(".session")))[0].click();
    await (await tabs())[0].click();
    assert.equal(await activeTabIndex(), 0);
    await press({ key: "Tab", code: "Tab", ctrlKey: true });
    await driver.wait(async () => (await activeTabIndex()) === 1, 3000);
    await press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    await driver.wait(async () => (await activeTabIndex()) === 0, 3000);
    await shot("11-ctrl-tab");
  });

  it("cycles sessions with ctrl+page down and up", async () => {
    const before = await activeSessionIndex();
    await press({ key: "PageDown", code: "PageDown", ctrlKey: true });
    await driver.wait(async () => (await activeSessionIndex()) !== before, 3000);
    await waitForTerminalFocus();
    await press({ key: "PageUp", code: "PageUp", ctrlKey: true });
    await driver.wait(async () => (await activeSessionIndex()) === before, 3000);
    await waitForTerminalFocus();
    await shot("12-ctrl-page-sessions");
  });

  it("closes the second tab", async () => {
    await (await driver.findElements(By.css(".session")))[0].click();
    const closeBtns = await driver.findElements(By.css("#tabbar .tab .x"));
    assert.equal(closeBtns.length, 2);
    await closeBtns[1].click();
    await driver.wait(async () => (await tabs()).length === 1, 5000);
    await shot("10-one-tab");
  });

  it("keeps a session open when its last tab closes", async () => {
    // Switch to the second session and close its only tab; the session
    // must stay in the sidebar with no tabs (only +), not disappear.
    await (await driver.findElements(By.css(".session")))[1].click();
    await driver.wait(async () => (await tabs()).length === 1, 5000);
    await driver.findElement(By.css("#tabbar .tab .x")).click();
    await driver.wait(async () => (await tabs()).length === 0, 5000);
    const sessions = await driver.findElements(By.css(".session"));
    assert.equal(sessions.length, 2);
    const sub = await sessions[1].findElement(By.css(".s-sub")).getText();
    assert.match(sub, /0 tabs/);
    // An empty session is greyed out so sessions with work stand out.
    assert.ok((await sessions[1].getAttribute("class")).split(" ").includes("empty"));
    // No terminal surface is left behind for the emptied session.
    const visible = await driver.executeScript(() => {
      const boxes = [...document.querySelectorAll(".term-wrap .tabbox")];
      return boxes.filter((box) => {
        const rect = box.getBoundingClientRect();
        return getComputedStyle(box).display !== "none" && rect.width > 0 && rect.height > 0;
      }).length;
    });
    assert.equal(visible, 0);
    await shot("13-session-kept-empty");
  });

  it("starts a new tab in an emptied session", async () => {
    // The emptied session is current; + mints a fresh tab from its dir.
    await driver.findElement(By.css("#tabbar .newtab")).click();
    await driver.wait(async () => (await tabs()).length === 1, 5000);
    await assertOneVisibleTerminal();
    const sessions = await driver.findElements(By.css(".session"));
    assert.ok(!(await sessions[1].getAttribute("class")).split(" ").includes("empty"));
    await shot("14-empty-session-recovers");
  });

  it("closes tabs and sessions from the context menu", async () => {
    await driver.findElement(By.css("#tabbar .newtab")).click();
    await driver.wait(async () => (await tabs()).length === 2, 5000);

    await driver.actions().contextClick((await tabs())[1]).perform();
    const closeTab = await driver.wait(
      until.elementLocated(
        By.xpath("//div[contains(@class,'ctx-item')][.//span[text()='Close tab']]"),
      ),
      3000,
    );
    await closeTab.click();
    await driver.wait(async () => (await tabs()).length === 1, 5000);
    await shot("16-ctx-close-tab");

    // Close every session explicitly (including the last one, which leaves
    // no sessions), re-fetching after each render.
    let sessions = await driver.findElements(By.css(".session"));
    while (sessions.length > 0) {
      const before = sessions.length;
      await driver.actions().contextClick(sessions[0]).perform();
      const closeSession = await driver.wait(
        until.elementLocated(
          By.xpath("//div[contains(@class,'ctx-item')][.//span[text()='Close session']]"),
        ),
        3000,
      );
      await closeSession.click();
      await driver.wait(
        async () => (await driver.findElements(By.css(".session"))).length < before,
        5000,
      );
      sessions = await driver.findElements(By.css(".session"));
    }
    assert.equal((await tabs()).length, 0);
    await shot("17-ctx-close-session");

    // The sessionless state recovers: "+ session" mints a fresh session+tab.
    await createSession("e2e-fresh");
    await driver.wait(
      async () => (await driver.findElements(By.css(".session"))).length === 1,
      5000,
    );
    await driver.wait(async () => (await tabs()).length === 1, 5000);
    await assertOneVisibleTerminal();
    await shot("18-empty-state-recovers");
  });

  it("creates a session without window.prompt", async () => {
    // The in-app dialog must be the only path: a native prompt would block
    // and be recorded here.
    await driver.executeScript(() => {
      window.__muisPrompted = false;
      window.prompt = () => {
        window.__muisPrompted = true;
        return null;
      };
    });
    await createSession("e2e-noprompt");
    assert.equal(await driver.executeScript(() => window.__muisPrompted), false);
    assert.equal((await driver.findElements(By.css(".session"))).length, 2);
    await waitForTerminalFocus();
    await shot("19-no-prompt");
  });

  it("opens a tab with ctrl+t and focuses it", async () => {
    const before = (await tabs()).length;
    await press({ key: "t", code: "KeyT", ctrlKey: true });
    await driver.wait(async () => (await tabs()).length === before + 1, 5000);
    await waitForTerminalFocus();
    await shot("20-ctrl-t-focused");
  });

  it("only shows the attention dot for unseen background work", async () => {
    // A fresh session has no finished work, so its row stays quiet.
    await createSession("e2e-attention-a");
    const sessions = await driver.findElements(By.css(".session"));
    const fresh = sessions[sessions.length - 1];
    assert.equal((await fresh.findElements(By.css(".s-dot"))).length, 0);
    assert.equal((await fresh.findElements(By.css(".s-badge"))).length, 0);

    // Backgrounding that idle session must not invent an indicator either.
    await createSession("e2e-attention-b");
    await driver.wait(
      async () => (await driver.findElements(By.css(".session"))).length >= 2,
      5000,
    );
    const all = await driver.findElements(By.css(".session"));
    const backgrounded = all[all.length - 2];
    assert.equal((await backgrounded.findElements(By.css(".s-dot"))).length, 0);
    assert.equal((await backgrounded.findElements(By.css(".s-badge"))).length, 0);
    await shot("21-idle-session-no-dot");
  });

  it("docks an html preview to the right of the terminal", async () => {
    const termWidthBefore = await driver.executeScript(
      () => document.querySelector(".term-wrap").getBoundingClientRect().width,
    );

    // The toolbar button next to settings opens it without a chord.
    const paneToggle = await driver.findElement(By.css(".pane-toggle"));
    await paneToggle.click();
    const pane = await driver.wait(until.elementLocated(By.css(".preview")), 3000);
    await driver.wait(async () => pane.isDisplayed(), 3000);
    assert.match((await paneToggle.getAttribute("class")) || "", /on/);
    // ... and the same button closes it again.
    await paneToggle.click();
    await driver.wait(async () => !(await pane.isDisplayed()), 3000);
    assert.doesNotMatch((await paneToggle.getAttribute("class")) || "", /on/);

    await press({ key: "b", code: "KeyB", ctrlKey: true, shiftKey: true });
    await driver.wait(async () => pane.isDisplayed(), 3000);

    // Side by side, not stacked: the pane starts where the terminal column
    // ends, and its top is the terminal's top, not below the statusbar.
    const layout = await driver.executeScript(() => {
      const center = document.querySelector(".center").getBoundingClientRect();
      const preview = document.querySelector(".preview").getBoundingClientRect();
      const term = document.querySelector(".term-wrap").getBoundingClientRect();
      return {
        centerRight: center.right,
        previewLeft: preview.left,
        previewTop: preview.top,
        previewWidth: preview.width,
        termTop: term.top,
        centerTop: center.top,
        termWidth: term.width,
      };
    });
    assert.ok(layout.previewWidth >= 320, `pane too narrow: ${JSON.stringify(layout)}`);
    assert.ok(
      Math.abs(layout.previewLeft - layout.centerRight) <= 2,
      `pane is not docked to the right: ${JSON.stringify(layout)}`,
    );
    assert.ok(
      Math.abs(layout.previewTop - layout.centerTop) <= 2,
      `pane is not in the terminal row: ${JSON.stringify(layout)}`,
    );
    assert.ok(
      layout.termWidth < termWidthBefore,
      "the terminal did not give up width to the pane",
    );
    // The address bar takes focus so a URL can be typed straight away.
    const input = await driver.findElement(By.css(".preview-url"));
    assert.ok(
      ((await driver.switchTo().activeElement().then((el) => el.getAttribute("class"))) || "").includes(
        "preview-url",
      ),
    );
    await shot("22-browser-pane-open");

    await input.sendKeys("localhost:5173");
    await input.sendKeys(Key.ENTER);
    const frame = await driver.findElement(By.css(".preview-frame"));
    await driver.wait(
      async () => (await frame.getAttribute("src")) === "http://localhost:5173/",
      3000,
    );

    // Hostile input from an address bar (or an agent) never loads.
    await input.clear();
    await input.sendKeys("javascript:alert(1)");
    await input.sendKeys(Key.ENTER);
    assert.match((await input.getAttribute("class")) || "", /bad/);
    assert.equal(await frame.getAttribute("src"), "http://localhost:5173/");
    await shot("23-browser-pane-rejects-scheme");

    // The pane belongs to the window, so it survives tab churn.
    await press({ key: "t", code: "KeyT", ctrlKey: true });
    assert.ok(await pane.isDisplayed());
    assert.equal(await frame.getAttribute("src"), "http://localhost:5173/");

    await driver.findElement(By.css(".preview-head .preview-btn:last-child")).click();
    await driver.wait(async () => !(await pane.isDisplayed()), 3000);
    await assertOneVisibleTerminal();
    const termWidthAfter = await driver.executeScript(
      () => document.querySelector(".term-wrap").getBoundingClientRect().width,
    );
    assert.ok(termWidthAfter >= termWidthBefore - 2, "the terminal did not get its width back");
    await shot("24-browser-pane-closed");
  });
});
