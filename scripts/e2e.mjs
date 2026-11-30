// End-to-end smoke test: loads dist/ into Chrome for Testing and drives the real extension.
//
//   npm run e2e                      # run checks
//   npm run e2e -- --screenshots     # also refresh docs/screenshots/*.png
//
// Needs Chrome for Testing (branded Chrome no longer loads unpacked extensions from the command line):
//   npx @puppeteer/browsers install chrome@stable
//   export CHROME_PATH="<path printed by the command above>"
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";

const CHROME_PATH = process.env.CHROME_PATH;
if (!CHROME_PATH) {
  console.error("Set CHROME_PATH to a Chrome for Testing binary (see the header of this file).");
  process.exit(1);
}
const SCREENSHOTS = process.argv.includes("--screenshots");
const SHOTS_DIR = resolve("docs/screenshots");
const DIST = resolve("dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- tiny local site to run the overlay on ----------

const DEMO_PAGE = `<!doctype html><html><head><title>Cmdly demo page</title><style>
  body { margin: 0; font: 17px/1.6 Georgia, serif; color: #222; background: #fafaf7; }
  main { max-width: 720px; margin: 0 auto; padding: 64px 24px; }
  h1 { font: 700 40px/1.2 -apple-system, sans-serif; margin: 0 0 16px; }
  p { margin: 0 0 18px; } .muted { color: #777; font: 14px -apple-system, sans-serif; }
  </style></head><body><main>
  <p class="muted">Engineering blog · 6 min read</p>
  <h1>Keyboard-first browsing</h1>
  <p>Every time your hand leaves the keyboard to find a tab, you lose a little bit of focus.
  A command bar puts tabs, history, bookmarks and browser actions one shortcut away.</p>
  <p>Press a key, type a few letters, hit Enter. That's the whole interface — and it scales from
  three tabs to three hundred.</p>
  <p>The same bar can do small things you would otherwise open a website for: add numbers,
  generate a UUID, decode a token or a Base64 string.</p>
  <input id="field" placeholder="A text field on the page" style="font:16px sans-serif;padding:8px;width:320px">
  </main></body></html>`;

const server = createServer((req, res) => {
  if (req.url === "/never.js") return; // the page waits for this script forever
  if (req.url === "/strict") res.setHeader("Content-Security-Policy", "frame-src 'none'; worker-src 'none'");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  if (req.url === "/loading") {
    // The parser stops at the script in <head>: the tab keeps loading, like a slow page.
    res.write('<!doctype html><html><head><script src="/never.js"></script></head>');
    return;
  }
  res.end(DEMO_PAGE);
}).listen(0);
const SITE = `http://localhost:${server.address().port}/`;
const LOADING = `${SITE}loading`;

// ---------- browser ----------

const browser = await puppeteer.launch({
  executablePath: CHROME_PATH,
  headless: true,
  defaultViewport: null,
  args: [
    `--disable-extensions-except=${DIST}`,
    `--load-extension=${DIST}`,
    "--window-size=1280,800",
    "--hide-scrollbars",
    "--no-first-run",
  ],
});

const worker = await (await browser.waitForTarget((t) => t.type() === "service_worker")).worker();
const extensionId = new URL(worker.url()).host;
const inWorker = (fn, ...args) => worker.evaluate(fn, ...args);

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.log(`  ✗ ${name}\n      ${error.message}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function openPage(url) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  return page;
}

async function tabIdOf(page) {
  const url = page.url();
  return inWorker(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
}

async function openOverlay(page) {
  await page.bringToFront();
  const tabId = await tabIdOf(page);
  await inWorker(async (id) => {
    await chrome.tabs.update(id, { active: true });
    await chrome.scripting.executeScript({ target: { tabId: id }, files: ["overlay.js"] });
  }, tabId);
  await page.waitForFunction(() => document.getElementById("cmdly-overlay")?.shadowRoot?.querySelector("input"));
}

async function typeInBar(page, text) {
  await page.evaluate((value) => {
    const input = document.getElementById("cmdly-overlay").shadowRoot.querySelector("input");
    input.value = value;
    input.dispatchEvent(new Event("input"));
  }, text);
  await sleep(400);
}

// A ⌘V paste event with line breaks intact. Synthetic paste events don't insert text by themselves,
// so single-line text (which Cmdly leaves to the browser) is typed instead.
async function pasteInBar(page, text) {
  if (!text.includes("\n")) return typeInBar(page, text);
  await page.evaluate((value) => {
    const input = document.getElementById("cmdly-overlay").shadowRoot.querySelector("input");
    input.focus();
    const data = new DataTransfer();
    data.setData("text/plain", value);
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  await sleep(400);
}

/** Visible preview code, or null when the panel is collapsed. */
const previewText = (page) =>
  page.evaluate(() => {
    const panel = document.getElementById("cmdly-overlay").shadowRoot.querySelector(".preview");
    return panel.hidden ? null : panel.querySelector("pre").textContent;
  });

const SAMPLE_JSON = JSON.stringify(
  {
  service: "checkout",
  version: "2.4.1",
  replicas: 3,
  healthy: true,
  endpoints: [{ path: "/api/orders", method: "POST", timeoutMs: 1500 }, { path: "/api/orders/{id}", method: "GET", timeoutMs: 500 }],
  owner: null,
  },
  null,
  2
);

const rowTitles = (page) =>
  page.evaluate(() =>
    [...document.getElementById("cmdly-overlay").shadowRoot.querySelectorAll("li .title")].map((el) => el.firstChild.textContent)
  );

async function shot(page, name) {
  if (!SCREENSHOTS) return;
  await sleep(300); // let CSS transitions finish
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: `${SHOTS_DIR}/${name}.png` });
}

// Real tabs make the result list look like real usage.
const BACKGROUND_TABS = [
  "https://github.com/",
  "https://developer.mozilla.org/en-US/",
  "https://news.ycombinator.com/",
  "https://en.wikipedia.org/wiki/Command-line_interface",
];

console.log("Cmdly e2e");

try {
  for (const url of BACKGROUND_TABS) await openPage(url).catch(() => {});
  const page = await openPage(SITE);
  await sleep(1500);

  await check("Escape in fullscreen closes the overlay and restores the page focus", async () => {
    await page.evaluate(() => {
      document.querySelector("#field").addEventListener("click", () => document.documentElement.requestFullscreen(), { once: true });
    });
    try {
      await page.click("#field");
      await page.waitForFunction(() => !!document.fullscreenElement);
      await openOverlay(page);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector("#cmdly-overlay"));
      expect(await page.evaluate(() => !!document.fullscreenElement && document.activeElement?.id === "field"),
        "fullscreen or page focus was lost");
    } finally {
      await page.evaluate(async () => { if (document.fullscreenElement) await document.exitFullscreen(); });
    }
  });

  await check("Escape returns from the palette to settings on key-up in a fullscreen window", async () => {
    const settings = await openPage(`chrome-extension://${extensionId}/options.html`);
    const windowId = await inWorker(async () => (await chrome.windows.getCurrent()).id);
    try {
      await inWorker(id => chrome.windows.update(id, { state: "fullscreen" }), windowId);
      await settings.evaluate(() => chrome.runtime.sendMessage({ type: "open-bar" }));
      const target = await browser.waitForTarget(t => t.url().endsWith("/palette.html"));
      const palette = await target.page();
      await palette.waitForFunction(() => document.activeElement?.tagName === "INPUT");
      await palette.keyboard.down("Escape");
      expect(!palette.isClosed() && await palette.evaluate(() => document.hasFocus()), "palette lost focus on key-down");
      await palette.keyboard.up("Escape");
      await settings.waitForFunction(() => document.hasFocus());
      expect(await inWorker(async id => (await chrome.windows.get(id)).state, windowId) === "fullscreen", "window left fullscreen");
    } finally {
      await inWorker(id => chrome.windows.update(id, { state: "normal" }), windowId);
      await settings.close();
      await page.bringToFront();
    }
  });

  await check("typing a calculation keeps the list visible while tab search is pending", async () => {
    const palette = await openPage(`chrome-extension://${extensionId}/palette.html`);
    try {
      await palette.waitForFunction(() => document.querySelectorAll(".results li").length >= 2);
      const initialHeight = await palette.evaluate(() => {
        const list = document.querySelector(".results");
        const height = list.offsetHeight;
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = message => {
          if (message.type !== "search") return send(message);
          return new Promise(resolve => { window.finishSearch = () => resolve([]); });
        };
        const input = document.querySelector("input");
        input.value = "8+8";
        input.dispatchEvent(new Event("input"));
        if (list.offsetHeight !== height) throw new Error("list collapsed on input");
        return height;
      });
      await palette.waitForFunction(() => document.querySelector(".results li .title")?.textContent.includes("16"));
      expect(await palette.$eval(".results", list => list.offsetHeight) === initialHeight, "list collapsed after local analysis");
      await palette.evaluate(() => window.finishSearch());
      await palette.waitForFunction(() => document.querySelectorAll(".results li").length === 2 &&
        document.querySelector(".results li:last-child .title")?.textContent === "8+8");
    } finally {
      await palette.close();
      await page.bringToFront();
    }
  });

  await check("typing a bare domain opens its HTTPS address", async () => {
    const palette = await openPage(`chrome-extension://${extensionId}/palette.html`);
    try {
      await palette.setRequestInterception(true);
      palette.on("request", (request) => new URL(request.url()).hostname === "vk.com"
        ? request.respond({ contentType: "text/html", body: "<title>Test</title>" })
        : request.continue());
      await palette.type("input", "vk.com");
      await palette.keyboard.press("Enter");
      await palette.waitForFunction(() => location.href === "https://vk.com/");
    } finally {
      await palette.close();
      await page.bringToFront();
    }
  });

  await check("pasted link keeps its exact address on immediate Enter", async () => {
    const url = SITE + "a%2Fb/?q=x+y%26z#part%20two";
    const palette = await openPage(`chrome-extension://${extensionId}/palette.html`);
    try {
      await palette.waitForSelector("input");
      await palette.evaluate((url) => {
        const input = document.querySelector("input");
        input.value = url;
        input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", bubbles: true }));
        if (document.querySelector("li .title")?.textContent !== url) throw new Error("link title changed");
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }, url);
      await palette.waitForFunction((url) => location.href === url, {}, url);
    } finally {
      await palette.close();
      await page.bringToFront();
    }
  });

  await check("Enter dismisses the palette before the server replies and restores it on HTTP 204", async () => {
    const palette = await openPage(`chrome-extension://${extensionId}/palette.html`);
    const url = SITE + "no-content";
    try {
      await palette.setRequestInterception(true);
      palette.on("request", (request) => {
        if (request.url() !== url) void request.continue();
      });
      const pending = palette.waitForRequest(url);
      const hidden = await palette.evaluate((url) => {
        const input = document.querySelector("input");
        input.value = url;
        input.dispatchEvent(new Event("input"));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
        return !document.querySelector(".bar").checkVisibility();
      }, url);
      await (await pending).respond({ status: 204 });
      expect(hidden, "palette still visible after Enter");
      await palette.waitForFunction(() => document.querySelector("input") === document.activeElement && document.querySelector(".bar").checkVisibility());
    } finally {
      await palette.close();
      await page.bringToFront();
    }
  });

  const setExperimental = (experimental) =>
    inWorker(async (value) => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({ settings: { ...settings, experimental: value } });
    }, experimental);

  await check("renaming a tab survives restore and leaves a new tab at the same URL alone", async () => {
    const url = SITE + "rename";
    const source = await openPage(url);
    await openOverlay(source);
    await typeInBar(source, "Rename Tab");
    await source.evaluate(() => {
      const row = [...document.querySelector("#cmdly-overlay").shadowRoot.querySelectorAll("li")]
        .find(item => item.querySelector(".title")?.textContent === "Rename Tab…");
      row.click();
    });
    await source.waitForFunction(() => document.activeElement?.id === "cmdly-rename");
    await source.keyboard.type("Engineering notes");
    await shot(source, "rename-tab");
    await source.keyboard.press("Enter");
    await source.waitForFunction(() => document.title === "Engineering notes");
    await openOverlay(source);
    for (const ranking of [false, true]) {
      await setExperimental({ ranking });
      await typeInBar(source, "Engineering notes");
      await source.waitForFunction(() => [...document.querySelector("#cmdly-overlay").shadowRoot.querySelectorAll("li")]
        .some(row => row.querySelector(".title")?.textContent === document.title && row.textContent.includes("Switch")));
    }
    await source.keyboard.press("Enter");
    await source.waitForFunction(() => !document.querySelector("#cmdly-overlay"));
    await setExperimental({});
    await source.close();

    const fresh = await openPage(url);
    const restored = await inWorker(async (url) => {
      const session = (await chrome.sessions.getRecentlyClosed()).find(s => s.tab?.url === url);
      return (await chrome.sessions.restore(session.tab.sessionId)).tab.id;
    }, url);
    const target = await browser.waitForTarget(t => t !== fresh.target() && t.url() === url);
    const reopened = await target.page();
    await reopened.waitForFunction(() => document.title === "Engineering notes");
    expect(await fresh.title() === "Cmdly demo page", "a fresh tab picked up the saved name");
    const reset = await openPage(`chrome-extension://${extensionId}/rename-tab.html?tab=${restored}`);
    await reset.waitForFunction(() => document.querySelector("input").value === "Engineering notes");
    await reset.click("#reset");
    await reopened.waitForFunction(() => document.title === "Cmdly demo page");
    await reopened.close();
    await fresh.close();
    await page.bringToFront();
  });

  await check("overlay opens over the page and lists open tabs", async () => {
    await openOverlay(page);
    const titles = await rowTitles(page);
    expect(titles.length >= 3, `expected open tabs, got ${JSON.stringify(titles)}`);
    await shot(page, "overlay");
  });

  await check("calculator", async () => {
    await typeInBar(page, "200+15%");
    const titles = await rowTitles(page);
    expect(titles[0] === "= 230", `first row: ${titles[0]}`);
    await shot(page, "calculator");
  });

  await check("commands", async () => {
    await typeInBar(page, "copy");
    const titles = await rowTitles(page);
    expect(titles.includes("Copy URL"), `rows: ${JSON.stringify(titles)}`);
    await shot(page, "commands");
  });

  await check("experimental ranking: no mid-word command hits; scopes list the catalog", async () => {
    await typeInBar(page, "mar");
    const classic = await rowTitles(page);
    expect(classic.includes("Bookmark Page"), `classic rows: ${JSON.stringify(classic)}`);

    await setExperimental({ ranking: true, learned: false, scopes: true });
    await typeInBar(page, "mar");
    const ranked = await rowTitles(page);
    expect(!ranked.includes("Bookmark Page") && ranked.includes("Copy URL as Markdown"), `ranked rows: ${JSON.stringify(ranked)}`);

    await typeInBar(page, "settings fo");
    const scoped = await rowTitles(page);
    expect(scoped[0] === "Settings: Fonts", `settings scope: ${JSON.stringify(scoped)}`);

    await typeInBar(page, ">");
    expect((await rowTitles(page)).length > 20, "> lists every command");
    await setExperimental({ ranking: false, learned: false, scopes: false });
  });

  await check("JWT decoder", async () => {
    await typeInBar(page, "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI0MiIsIm5hbWUiOiJBbm4iLCJleHAiOjE3MDAwMDAwMDB9.c2ln");
    const titles = await rowTitles(page);
    expect(titles[0].includes('"sub":"42"'), `first row: ${titles[0]}`);
  });

  await check("JSON paste: viewer rows first, web search still offered, Tab expands", async () => {
    await typeInBar(page, "");
    await pasteInBar(page, SAMPLE_JSON);
    const titles = await rowTitles(page);
    expect(titles.slice(0, 3).join() === "Format JSON,Minify JSON,Convert to YAML", `rows: ${JSON.stringify(titles)}`);
    const kinds = await page.evaluate(() =>
      [...document.getElementById("cmdly-overlay").shadowRoot.querySelectorAll("li .action")].map((el) => el.textContent)
    );
    expect(kinds.includes("Search"), `no web search row: ${JSON.stringify(kinds)}`);
    await page.keyboard.press("Tab");
    const code = await previewText(page);
    expect(code?.startsWith('{\n  "service": "checkout"'), `preview: ${code?.slice(0, 60)}`);
    await shot(page, "json-viewer");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    expect((await previewText(page))?.startsWith("service: checkout"), "YAML preview follows the selection");
    await page.keyboard.press("Escape");
    expect((await previewText(page)) === null, "Esc collapses the viewer first");
  });

  await check("HTML paste: hint → Tab enters the mode with a sandboxed preview; md mode via Tab + chip", async () => {
    await typeInBar(page, "");
    await pasteInBar(page, "<h1>Hello</h1><script>document.title='x'</script>");
    // Pasted text is only hinted at: no preview in the list, Tab on the hint enters the mode and keeps the text.
    expect((await rowTitles(page))[0] === "Open in HTML mode", `hint row is first: ${(await rowTitles(page))[0]}`);
    await page.keyboard.press("Tab");
    await sleep(300);
    const frame = await page.evaluate(() => {
      const f = document.getElementById("cmdly-overlay").shadowRoot.querySelector("iframe.frame");
      return { hidden: f.hidden, sandbox: f.getAttribute("sandbox"), doc: f.srcdoc };
    });
    expect(!frame.hidden && frame.sandbox === "" && frame.doc.includes("<h1>Hello</h1>"), "iframe shows the document");
    expect(!/<script/i.test(frame.doc) && frame.doc.includes("Content-Security-Policy"), "no script, CSP present");
    await page.keyboard.press("Escape");
    await typeInBar(page, "md");
    await page.keyboard.press("Tab");
    await pasteInBar(page, "# Title\n\n- a\n- b");
    const chip = await page.evaluate(() => document.getElementById("cmdly-overlay").shadowRoot.querySelector(".mode-chip").textContent);
    expect(chip === "Markdown" && (await rowTitles(page))[0] === "Markdown preview", `mode chip: ${chip}`);
    await page.keyboard.press("Escape"); // leaves the mode and clears the input
  });

  await check("palette page: pasted JSON still offers web search", async () => {
    const palette = await openPage(`chrome-extension://${extensionId}/palette.html`);
    await palette.waitForSelector("input");
    await palette.evaluate((value) => {
      const input = document.querySelector("input");
      const data = new DataTransfer();
      data.setData("text/plain", value);
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, '{\n  "sub": "1234567890",\n  "name": "John Doe",\n  "admin": true,\n  "iat": 1516239022\n}');
    await sleep(500);
    const actions = await palette.$$eval("li .action", (els) => els.map((el) => el.textContent));
    await palette.close();
    // Leaving the tab closed the bar on it (see content/overlay.ts) — open it again for the next checks.
    await page.bringToFront();
    if (!(await page.$("#cmdly-overlay"))) await openOverlay(page);
    expect(actions.slice(0, 3).every((a) => a === "Copy") && actions.includes("Search"), `actions: ${JSON.stringify(actions)}`);
  });

  await check("switching to another tab and back leaves no stale bar", async () => {
    expect(!!(await page.$("#cmdly-overlay")), "bar is not open before the switch");
    const other = await openPage(`chrome-extension://${extensionId}/options.html`);
    await sleep(400);
    await other.close();
    await page.bringToFront();
    await sleep(400);
    expect(!(await page.$("#cmdly-overlay")), "bar is still on the page after coming back");
    await openOverlay(page);
  });

  await check("YAML paste → Convert to JSON", async () => {
    await typeInBar(page, "");
    await pasteInBar(page, "server:\n  port: 8080\n  hosts:\n    - a.local\n    - b.local\n");
    const titles = await rowTitles(page);
    expect(titles.slice(0, 2).join() === "Format YAML,Convert to JSON", `rows: ${JSON.stringify(titles)}`);
  });

  await check("large YAML converts on ordinary pages and pages with a strict CSP", async () => {
    const yaml = Array.from({ length: 2000 }, (_, i) => "sample_" + i + ": " + i).join("\n");
    for (const path of ["data-preview", "strict"]) {
      const fixture = await openPage(SITE + path);
      try {
        await openOverlay(fixture);
        await pasteInBar(fixture, yaml);
        await fixture.waitForFunction(() => {
          const root = document.querySelector("#cmdly-overlay")?.shadowRoot;
          return root?.querySelectorAll("li .title")[1]?.textContent.startsWith("Convert to JSON");
        });
        await fixture.keyboard.press("ArrowDown");
        await fixture.keyboard.press("Tab");
        await fixture.waitForFunction(() => {
          const root = document.querySelector("#cmdly-overlay")?.shadowRoot;
          const text = root?.querySelector(".preview:not([hidden]) pre")?.textContent;
          return text?.includes('"sample_1999": 1999');
        });
        await fixture.keyboard.press("Escape");
        expect((await previewText(fixture)) === null, "preview still open after Escape");
      } finally {
        await fixture.close();
      }
    }
    await page.bringToFront();
    if (!(await page.$("#cmdly-overlay"))) await openOverlay(page);
  });

  await check("JWT row expands with readable dates", async () => {
    await typeInBar(page, "");
    await pasteInBar(page, "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI0MiIsIm5hbWUiOiJBbm4iLCJpYXQiOjE3MDAwMDAwMDAsImV4cCI6MTcwMDAwMzYwMH0.c2ln");
    await page.keyboard.press("Tab");
    const notes = await page.evaluate(() => document.getElementById("cmdly-overlay").shadowRoot.querySelector(".preview-notes").textContent);
    expect(/Issued .*Expires .*\(expired\)/.test(notes), `notes: ${notes}`);
    await shot(page, "jwt");
    await page.keyboard.press("Escape");
  });

  await check("Search suggestions appear under the web search row", async () => {
    await typeInBar(page, "how to center a");
    await page.waitForFunction(
      () => document.getElementById("cmdly-overlay").shadowRoot.querySelectorAll("li").length > 2,
      { timeout: 5000 },
    ).catch(() => {});
    const titles = await rowTitles(page);
    expect(titles[0] === "how to center a", `first row: ${titles[0]}`);
    expect(titles.slice(1, 3).some((t) => /^how to center a /i.test(t)), `suggestions: ${titles.join(" | ")}`);
  });

  await check("UUID: Tab switches the version, remembers it, Enter copies what is shown", async () => {
    await typeInBar(page, "uuid");
    const chip = () => page.evaluate(() => document.getElementById("cmdly-overlay").shadowRoot.querySelector("li.active .variant")?.textContent);
    expect((await chip()) === "v4 ⇥", `chip: ${await chip()}`);

    await page.keyboard.press("Tab");
    await sleep(400);
    const [shown] = await rowTitles(page);
    expect((await chip()) === "v7 ⇥" && /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(shown), `after Tab: ${await chip()} ${shown}`);
    const saved = await inWorker(async () => (await chrome.storage.sync.get("settings")).settings?.tools?.uuidVersion);
    expect(saved === "v7", `saved version: ${saved}`);

    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("cmdly-toasts")?.shadowRoot.querySelector(".toast"));
    const toast = await page.evaluate(() => document.getElementById("cmdly-toasts").shadowRoot.querySelector(".toast").textContent);
    expect(toast === `Copied ${shown}`, `toast: ${toast} vs ${shown}`);
    await page.waitForFunction(() => !document.getElementById("cmdly-overlay"));

    // Next time the bar remembers v7; restore the default for the other checks.
    await openOverlay(page);
    // The toast is independent of the bar: opening it right after a copy neither closes it nor is blocked by it.
    expect(await page.evaluate(() => !!document.getElementById("cmdly-toasts")), "toast removed when the bar reopened");
    await typeInBar(page, "uuid");
    expect((await chip()) === "v7 ⇥", `remembered: ${await chip()}`);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await sleep(300);
  });

  await check("UUID and Base64", async () => {
    await typeInBar(page, "uuid");
    expect(/^[0-9a-f-]{36}$/.test((await rowTitles(page))[0]), "uuid row");
    await typeInBar(page, "b64 hello");
    expect((await rowTitles(page))[0] === "aGVsbG8=", "base64 row");
  });

  await check("typed text survives closing the bar and a page reload (Arc behaviour)", async () => {
    const inputState = () =>
      page.evaluate(() => {
        const input = document.getElementById("cmdly-overlay")?.shadowRoot.querySelector("input");
        return input && { value: input.value, selected: input.selectionStart === 0 && input.selectionEnd === input.value.length };
      });
    await typeInBar(page, "half typed query");
    await page.mouse.click(5, 5); // click outside closes the overlay
    await page.waitForFunction(() => !document.getElementById("cmdly-overlay"));

    await openOverlay(page);
    await sleep(300);
    let state = await inputState();
    expect(state?.value === "half typed query" && state.selected, `after reopen: ${JSON.stringify(state)}`);

    await page.reload();
    await page.waitForFunction(() => document.getElementById("cmdly-overlay")?.shadowRoot?.querySelector("input"), { timeout: 5000 });
    await sleep(300);
    state = await inputState();
    expect(state?.value === "half typed query", `after reload: ${JSON.stringify(state)}`);
  });

  await check("Esc closes the overlay", async () => {
    await typeInBar(page, "");
    await page.keyboard.press("Escape");
    await sleep(200);
    expect(!(await page.$("#cmdly-overlay")), "overlay still present");
  });

  // Chrome delivers the "tab-switcher" command itself; send what the command handler sends.
  const pressSwitcher = (tabId) =>
    inWorker((id) => chrome.tabs.sendMessage(id, { type: "switcher-show", delta: 1 }, { frameId: 0 }), tabId);
  const setOverflow = (overflow) =>
    inWorker(async (value) => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({ settings: { ...settings, switcher: { ...settings.switcher, overflow: value } } });
    }, overflow);
  const activeTabId = () => inWorker(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id);

  await check("tab switcher: hold the modifier, press twice, release → third most recent tab", async () => {
    await page.bringToFront();
    await page.click("h1");
    await sleep(1200); // time for the preview capture
    const tabId = await tabIdOf(page);
    const order = await inWorker(async () =>
      (await chrome.tabs.query({ currentWindow: true })).sort((a, b) => Number(b.active) - Number(a.active) || b.lastAccessed - a.lastAccessed).map((t) => t.id)
    );
    await page.keyboard.down("Control");
    await pressSwitcher(tabId);
    await page.waitForFunction(() => document.getElementById("cmdly-switcher")?.shadowRoot.querySelectorAll("li").length >= 3);
    await pressSwitcher(tabId);
    await sleep(200);
    const state = await page.evaluate(() => {
      const root = document.getElementById("cmdly-switcher").shadowRoot;
      const cards = [...root.querySelectorAll("li")];
      return { active: cards.findIndex((li) => li.classList.contains("active")), shots: root.querySelectorAll("img.shot").length };
    });
    expect(state.active === 2, `selected card ${state.active}`);
    expect(state.shots >= 1, "no tab previews");
    await shot(page, "switcher");
    await page.keyboard.up("Control");
    await sleep(500);
    expect((await activeTabId()) === order[2], `active tab ${await activeTabId()}, expected ${order[2]}`);
    expect(!(await page.$("#cmdly-switcher")), "switcher still on the page");
  });

  await check("tab switcher: opening it closes the command bar", async () => {
    await openOverlay(page);
    await page.keyboard.down("Control");
    await pressSwitcher(await tabIdOf(page));
    await page.waitForFunction(() => document.getElementById("cmdly-switcher")?.shadowRoot.querySelectorAll("li").length >= 2);
    const bar = !!(await page.$("#cmdly-overlay"));
    await page.keyboard.press("Escape");
    await page.keyboard.up("Control");
    expect(!bar, "the command bar is still open behind the switcher");
  });

  await check("tab switcher: a quick tap goes straight back to the previous tab", async () => {
    await page.bringToFront();
    await page.click("h1");
    await page.keyboard.down("Control");
    await page.keyboard.up("Control");
    const previous = await inWorker(async () =>
      (await chrome.tabs.query({ currentWindow: true })).filter((t) => !t.active).sort((a, b) => b.lastAccessed - a.lastAccessed)[0].id
    );
    await pressSwitcher(await tabIdOf(page));
    await sleep(500);
    expect((await activeTabId()) === previous, "did not switch to the previous tab");
    await page.bringToFront();
  });

  await check("tab switcher: Chrome's Ctrl+Tab is taken back, Ctrl+Tab again moves, release switches", async () => {
    await page.bringToFront();
    await page.click("h1");
    const tabId = await tabIdOf(page);
    // What Chrome's Ctrl+Tab does: activate the right-hand neighbour (CDP keys can't reach the accelerator).
    const ctrlTab = () =>
      inWorker(async (id) => {
        const tabs = await chrome.tabs.query({ currentWindow: true });
        const me = tabs.find((t) => t.id === id);
        await chrome.tabs.update(tabs[(me.index + 1) % tabs.length].id, { active: true });
      }, tabId);
    const order = await inWorker(async () =>
      (await chrome.tabs.query({ currentWindow: true })).sort((a, b) => Number(b.active) - Number(a.active) || b.lastAccessed - a.lastAccessed).map((t) => t.id)
    );
    await page.keyboard.down("Control");
    await sleep(200);
    await ctrlTab();
    await page.waitForFunction(() => document.getElementById("cmdly-switcher")?.shadowRoot.querySelectorAll("li").length >= 3, { timeout: 5000 });
    expect((await activeTabId()) === tabId, "the page was not brought back");
    await ctrlTab();
    await sleep(500);
    const active = await page.evaluate(() =>
      [...document.getElementById("cmdly-switcher").shadowRoot.querySelectorAll("li")].findIndex((li) => li.classList.contains("active"))
    );
    expect(active === 2, `selected card ${active}`);
    await page.keyboard.up("Control");
    await sleep(500);
    expect((await activeTabId()) === order[2], `active tab ${await activeTabId()}, expected ${order[2]}`);
  });

  await check("tab switcher: overflow = fit shows only the cards that fit, at most 5", async () => {
    await page.bringToFront();
    await page.click("h1");
    await page.keyboard.down("Control");
    await pressSwitcher(await tabIdOf(page));
    await page.waitForFunction(() => document.getElementById("cmdly-switcher")?.shadowRoot.querySelectorAll("li").length >= 2);
    const { cards, fits } = await page.evaluate(() => {
      const root = document.getElementById("cmdly-switcher").shadowRoot;
      const panel = root.querySelector(".panel");
      return { cards: root.querySelectorAll("li").length, fits: panel.scrollWidth <= panel.clientWidth };
    });
    await page.keyboard.press("Escape");
    await page.keyboard.up("Control");
    expect(cards <= 5 && fits, `cards: ${cards}, fits: ${fits}`);
  });

  await check("tab switcher: overflow = wrap puts cards on rows", async () => {
    await setOverflow("wrap");
    await page.bringToFront();
    await page.click("h1");
    await page.keyboard.down("Control");
    await pressSwitcher(await tabIdOf(page));
    await page.waitForFunction(() => document.getElementById("cmdly-switcher")?.shadowRoot.querySelectorAll("li").length >= 6);
    await sleep(300);
    const rows = await page.evaluate(() => new Set([...document.getElementById("cmdly-switcher").shadowRoot.querySelectorAll("li")].map((li) => li.offsetTop)).size);
    await shot(page, "switcher-wrap");
    await page.keyboard.press("Escape");
    await page.keyboard.up("Control");
    await setOverflow("fit");
    expect(rows >= 2, `rows: ${rows}`);
  });

  await check("Cmd+T (new tab) turns into the overlay on the previous page", async () => {
    await page.bringToFront();
    await inWorker(() => chrome.tabs.create({}));
    await page.waitForSelector("#cmdly-overlay", { timeout: 5000 });
    const newTabs = await inWorker(async () => (await chrome.tabs.query({})).filter((t) => (t.url || t.pendingUrl || "").includes("newtab")).length);
    expect(newTabs === 0, "the temporary new tab was not closed");
    await page.keyboard.press("Escape");
  });

  await check("⇧⌘C copies the page URL and shows a toast", async () => {
    await page.bringToFront();
    await page.click("h1");
    await page.keyboard.down("Meta");
    await page.keyboard.down("Shift");
    await page.keyboard.press("KeyC");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Meta");
    await page.waitForSelector("#cmdly-toasts", { timeout: 2000 });
    const text = await page.evaluate(() => document.getElementById("cmdly-toasts").shadowRoot.querySelector(".toast").textContent);
    expect(text === "URL copied", `toast: ${text}`);
  });

  await check("⌘Z reopens the last closed tab, but not inside a text field", async () => {
    const victim = await openPage("https://example.com/");
    await victim.close();
    await sleep(300);
    const before = (await browser.pages()).length;

    await page.bringToFront();
    await page.click("#field");
    await page.keyboard.down("Meta");
    await page.keyboard.press("KeyZ");
    await page.keyboard.up("Meta");
    await sleep(800);
    expect((await browser.pages()).length === before, "⌘Z in a text field must not reopen tabs");

    await page.click("h1");
    await page.keyboard.down("Meta");
    await page.keyboard.press("KeyZ");
    await page.keyboard.up("Meta");
    await sleep(1500);
    const urls = (await browser.pages()).map((p) => p.url());
    expect(urls.some((u) => u.startsWith("https://example.com")), `example.com not restored: ${urls.join(", ")}`);
  });

  await check("Cmdly settings can reopen a closed settings tab with the configured shortcut", async () => {
    const base = `chrome-extension://${extensionId}/options.html`;
    const settings = await openPage(base + "#shortcuts");
    const closedUrl = base + "#backup";
    const victim = await openPage(closedUrl);
    await victim.close();
    try {
      await settings.bringToFront();
      await settings.click("#shortcuts h2");
      await settings.keyboard.down("Meta");
      await settings.keyboard.press("KeyZ");
      await settings.keyboard.up("Meta");
      const restored = await browser.waitForTarget(target => target.url() === closedUrl, { timeout: 5000 });
      await (await restored.page()).close();
      expect(await inWorker(async () => (await chrome.commands.getAll()).some(c => c.name === "restore-tab")),
        "restore command missing from Chrome shortcuts");
    } finally {
      await settings.close();
      await page.bringToFront();
    }
  });

  await check("keep window open: closing the last tab leaves the window with the command bar", async () => {
    const result = await inWorker(async (site) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const tabsOf = async (windowId) =>
        (await chrome.tabs.query({ windowId })).map((t) => ({ id: t.id, pinned: t.pinned, url: t.url || t.pendingUrl }));
      const isGuard = (t) => t.url.endsWith("/keep-open.html");
      const isPalette = (t) => t.url.endsWith("/palette.html");
      const settings = async (keepOpen) => {
        const { settings = {} } = await chrome.storage.sync.get("settings");
        await chrome.storage.sync.set({ settings: { ...settings, windows: { keepOpen } } });
      };

      await settings("every");
      const win = await chrome.windows.create({ url: site });
      await wait(1200);
      const withOneTab = await tabsOf(win.id);

      const page = withOneTab.find((t) => !isGuard(t));
      await chrome.tabs.remove(page.id);
      await wait(1200);
      const windowSurvived = (await chrome.windows.getAll()).some((w) => w.id === win.id);
      const afterClose = windowSurvived ? await tabsOf(win.id) : [];

      await chrome.tabs.create({ windowId: win.id, url: site });
      await wait(1200);
      const withTwoTabs = await tabsOf(win.id);

      // Cmd+T in a one-tab window must not make the guard disappear and reappear.
      await chrome.tabs.remove(withTwoTabs.find(isPalette).id);
      await wait(1200);
      const guardBefore = (await tabsOf(win.id)).find(isGuard)?.id;
      await chrome.tabs.create({ windowId: win.id });
      await wait(1500);
      const guardAfter = (await tabsOf(win.id)).find(isGuard)?.id;

      await settings("off");
      await chrome.windows.remove(win.id);
      return { withOneTab, windowSurvived, afterClose, withTwoTabs, guardBefore, guardAfter };
    }, SITE);

    const guards = (tabs) => tabs.filter((t) => t.url.endsWith("/keep-open.html"));
    expect(guards(result.withOneTab).length === 1 && guards(result.withOneTab)[0].pinned, `one tab → pinned guard: ${JSON.stringify(result.withOneTab)}`);
    expect(result.windowSurvived, "window closed together with its last tab");
    expect(result.afterClose.some((t) => t.url.endsWith("/palette.html")), `bar not opened: ${JSON.stringify(result.afterClose)}`);
    expect(guards(result.withTwoTabs).length === 0, `guard not removed with 2 tabs: ${JSON.stringify(result.withTwoTabs)}`);
    expect(result.guardBefore && result.guardBefore === result.guardAfter, `guard flickered on ⌘T: ${result.guardBefore} → ${result.guardAfter}`);
  });

  await check("⌘T assigned in Chrome: no flash setup, + opens the bar in the new tab", async () => {
    const options = await openPage(`chrome-extension://${extensionId}/options.html#shortcuts`);
    await sleep(500);
    const before = await options.$eval(".banner-title", (el) => el.textContent);
    expect(/one-time setup/.test(before), `banner before: ${before}`);

    // Same call chrome://extensions/shortcuts makes when the user presses ⌘T in the field.
    const shortcuts = await openPage("chrome://extensions/shortcuts");
    await sleep(500);
    await shortcuts.evaluate((id) => chrome.developerPrivate.updateExtensionCommand({ extensionId: id, commandName: "open-bar", keybinding: "Command+T" }), extensionId);
    await shortcuts.close();

    await options.bringToFront();
    await options.evaluate(() => window.dispatchEvent(new Event("focus")));
    await sleep(300);
    const after = await options.$eval(".banner-title", (el) => el.textContent);
    expect(after === "⌘T opens Cmdly instantly", `banner after: ${after}`);
    await shot(options, "options");
    await options.close();

    // "+" button / menu → Chrome opens our new tab page → the bar stays in that tab.
    await page.bringToFront();
    const result = await inWorker(async () => {
      const opened = await chrome.tabs.create({});
      await new Promise((r) => setTimeout(r, 1500));
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const active = tabs.find((t) => t.active);
      return { activeUrl: active.url, index: active.index, openedIndex: opened.index };
    });
    expect(result.activeUrl.endsWith("/palette.html") && result.index === result.openedIndex, `new tab: ${JSON.stringify(result)}`);
    expect(!(await page.$("#cmdly-overlay")), "overlay must not appear on the previous page");

    const cleanup = await openPage("chrome://extensions/shortcuts");
    await sleep(300);
    await cleanup.evaluate((id) => chrome.developerPrivate.updateExtensionCommand({ extensionId: id, commandName: "open-bar", keybinding: "" }), extensionId);
    await cleanup.close();
    await inWorker(async () => {
      for (const t of await chrome.tabs.query({})) if (t.url?.endsWith("/palette.html")) await chrome.tabs.remove(t.id);
    });
  });

  await check("⌘T on a page that is still loading: the bar still opens on it", async () => {
    const slow = await browser.newPage();
    // The navigation never finishes on purpose.
    slow.goto(LOADING).catch(() => {});
    await sleep(1000);
    await slow.bringToFront();
    // No ⌘T assigned in this run: the fallback opens the new tab page, which shows the bar on the previous tab.
    const newTabGone = await inWorker(async (url) => {
      const prev = (await chrome.tabs.query({})).find((t) => t.url === url);
      const created = await chrome.tabs.create({ url: chrome.runtime.getURL("newtab.html"), windowId: prev.windowId, active: true });
      await new Promise((r) => setTimeout(r, 1500));
      return !(await chrome.tabs.get(created.id).catch(() => null));
    }, LOADING);
    const opened = await slow.waitForSelector("#cmdly-overlay", { timeout: 3000 }).then(() => true, () => false);
    expect(opened, "bar did not open on the page that is still loading");
    expect(newTabGone, "⌘T tab left open");
    await slow.close();
  });

  await check("diagnostics log: the worker records itself and a page error reaches the buffer", async () => {
    const options = await openPage(`chrome-extension://${extensionId}/options.html#about`);
    await options.waitForSelector("#copy-log");
    await options.evaluate(() => setTimeout(() => { throw new Error("e2e-uncaught-probe"); }, 0));
    await sleep(500);
    const entries = await inWorker(async () => (await chrome.storage.session.get("log")).log ?? []);
    expect(entries.some((e) => e.scope === "background"), "no background entry");
    expect(entries.some((e) => e.scope === "options" && e.level === "error" && e.message.startsWith("uncaught:")), "uncaught error not recorded");
    await options.close();
  });

  await check("options page renders shortcuts and saves changes", async () => {
    const options = await openPage(`chrome-extension://${extensionId}/options.html#shortcuts`);
    await options.waitForSelector('[data-shortcut="copyUrl"]');
    await sleep(300);
    const label = await options.$eval('[data-shortcut="copyUrl"]', (el) => el.textContent);
    expect(label === "⇧⌘C" || label === "Ctrl+Shift+C", `copyUrl label: ${label}`);

    const links = await options.evaluate(() => ({
      bug: document.querySelector("#report-bug").href,
      author: document.querySelector('.credits a[href="https://github.com/ogbozoyan"]')?.textContent,
      version: document.querySelector("#version").textContent,
    }));
    expect(links.bug.startsWith("https://github.com/ogbozoyan/cmdly/issues/new?labels=bug"), `bug link: ${links.bug}`);
    expect(links.author === "ogbozoyan" && links.version, `credits: ${JSON.stringify(links)}`);
    if (SCREENSHOTS) {
      await options.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await shot(options, "options-footer");
    }

    await options.click('[data-shortcut-clear="copyUrl"]');
    await sleep(300);
    const saved = await inWorker(async () => (await chrome.storage.sync.get("settings")).settings?.shortcuts?.copyUrl);
    expect(saved === "", `copyUrl after "Off": ${JSON.stringify(saved)}`);
    await options.click('[data-shortcut-reset="copyUrl"]');
    await options.close();
  });

  await check("options page: sections, search and per-section reset", async () => {
    const options = await openPage(`chrome-extension://${extensionId}/options.html#appearance`);
    await options.waitForSelector('[data-path="appearance.radius"]');
    const visible = () => options.evaluate(() => [...document.querySelectorAll(".panel")].filter((p) => !p.hidden).map((p) => p.id));
    expect((await visible()).join() === "appearance", `panels: ${await visible()}`);

    // search crosses sections and hides everything else
    await options.type("#find", "ctrl+tab");
    const hits = await options.evaluate(() => [...document.querySelectorAll(".row")].filter((r) => !r.hidden).length);
    expect((await visible()).join() === "switcher" && hits === 1, `search: ${await visible()} / ${hits} rows`);
    if (SCREENSHOTS) await shot(options, "options-search");
    await options.type("#find", "zzzz-nothing");
    expect(await options.$eval("#no-matches", (el) => !el.hidden), "empty-search message missing");
    await options.$eval("#find", (el) => { el.value = ""; el.dispatchEvent(new Event("input")); });
    expect((await visible()).join() === "appearance", "panel not restored after clearing search");

    // reset of one section restores only its fields
    options.on("dialog", (d) => d.accept());
    await options.$eval('[data-path="appearance.radius"]', (el) => { el.value = "4"; el.dispatchEvent(new Event("input")); });
    await options.$eval('[data-path="limits.tabs"]', (el) => { el.value = "9"; el.dispatchEvent(new Event("change")); });
    await sleep(300);
    await options.click("#appearance [data-reset-section]");
    await sleep(400);
    const s = await inWorker(async () => (await chrome.storage.sync.get("settings")).settings);
    expect(s.appearance.radius === 14 && s.limits.tabs === 9, `after section reset: radius ${s.appearance.radius}, tabs ${s.limits.tabs}`);
    await inWorker(() => chrome.storage.sync.clear());
    await options.close();
  });

  await check("reloading the extension retires the open overlay without context errors", async () => {
    const source = await openPage(SITE + "reload-extension");
    try {
      await openOverlay(source);
      const errors = [];
      source.on("pageerror", error => errors.push(error.message));
      source.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      await inWorker(() => { setTimeout(() => chrome.runtime.reload(), 50); });
      await source.waitForFunction(() => !document.querySelector("#cmdly-overlay"), { timeout: 10000 });
      await source.keyboard.press("Control");
      await source.evaluate(() => history.pushState({}, "", "#updated"));
      await sleep(250);
      expect(!errors.some(message => message.includes("Extension context invalidated")), "stale script reported an invalid context");
    } finally {
      await source.close();
    }
  });
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
