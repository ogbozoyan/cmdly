import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";

const extension = resolve(process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? "dist");
if (!process.env.CHROME_PATH) throw new Error("Set CHROME_PATH to Chrome for Testing");
const server = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<title>Cmdly performance</title><p>Local test page</p>");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let browser;

async function measurePanel(firstOnly = false) {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())));
  const host = () => document.querySelector("#cmdly-overlay");
  const until = (root, ready) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Timed out waiting for " + ready));
    }, 5000);
    function check() {
      if (!ready()) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve(performance.now());
    }
    observer.observe(root, { subtree: true, childList: true, attributes: true });
    check();
  });
  const press = (element, key, code, altKey = false) => element.dispatchEvent(
    new KeyboardEvent("keydown", { key, code, altKey, bubbles: true, composed: true, cancelable: true })
  );
  const toggle = () => press(window, "k", "KeyK", true);
  const paste = new DataTransfer();
  paste.setData("text/plain", Array.from({ length: 3000 }, (_, i) =>
    "item_" + i + ":\n  name: sample-" + i + "\n  active: true").join("\n"));
  const samples = [];
  for (let i = 0; i < 32; ++i) {
    await frame();
    const start = performance.now();
    toggle();
    const opened = await until(document, host);
    const root = host().shadowRoot;
    const input = root.querySelector("input");
    const nextFrame = frame();
    const rows = await until(root, () => root.querySelector("li"));
    const frameTime = await nextFrame;
    const closeStart = performance.now();
    if (i % 2) press(input, "Escape", "Escape");
    else toggle();
    const closed = await until(document, () => !host());
    samples.push({ open: opened - start, rows: rows - start, nextFrame: frameTime - start,
      [i % 2 ? "escape" : "toggle"]: closed - closeStart });
    if (firstOnly) return samples;
    await delay(20);
  }
  toggle();
  await until(document, host);
  const root = host().shadowRoot;
  await until(root, () => root.querySelector("li"));
  const input = root.querySelector("input");
  for (let i = 0; i < 12; ++i) {
    input.value = '{"a":1}';
    input.dispatchEvent(new Event("input"));
    await until(root, () => root.querySelector("li .expand"));
    press(input, "Tab", "Tab");
    await until(root, () => !root.querySelector(".preview").hidden);
    const start = performance.now();
    press(input, "Tab", "Tab");
    const hidden = await until(root, () => root.querySelector(".preview").hidden);
    const readyStart = performance.now();
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: paste, bubbles: true, cancelable: true }));
    const ready = await until(root, () => root.querySelector("li .title")?.textContent.startsWith("Format YAML"));
    samples[i + 2].pasteRows = ready - readyStart;
    press(input, "Escape", "Escape");
    const pasteStart = performance.now();
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: paste, bubbles: true, cancelable: true }));
    await delay(10);
    press(input, "Escape", "Escape");
    const cleared = await until(root, () => input.value === "");
    samples[i + 2].previewTab = hidden - start;
    samples[i + 2].pasteEscape = cleared - pasteStart;
    await delay(40);
  }
  toggle();
  await until(document, () => !host());
  return samples;
}

function stats(rows) {
  return Object.fromEntries([...new Set(rows.flatMap(row => Object.keys(row)))].map(key => {
    const values = rows.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b);
    const percentile = n => +values[Math.ceil(values.length * n) - 1].toFixed(2);
    return [key, { n: values.length, p50: percentile(0.5), p95: percentile(0.95) }];
  }));
}

try {
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH,
    headless: false,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension,
      "--disable-background-networking", "--no-first-run", "--window-size=1280,800"],
  });
  const worker = await (await browser.waitForTarget(t => t.type() === "service_worker")).worker();
  await worker.evaluate(async () => chrome.storage.sync.set({ settings: {
    shortcuts: { openBar: "Alt+KeyK" }, sources: { suggestions: false }, bar: { restoreDraft: false },
  } }));
  const page = await browser.newPage();
  const url = "http://127.0.0.1:" + server.address().port;
  await page.goto(url);
  console.log(JSON.stringify({ chrome: await browser.version(), extension }));
  const startup = process.argv.includes("--startup");
  for (const count of startup ? [2] : [2, 30, 100]) {
    const total = await worker.evaluate(async (count, baseUrl) => {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      for (let i = tabs.length; i < count; ++i) {
        const tab = await chrome.tabs.create({ url: baseUrl + "/tab/" + i, active: false });
        await chrome.tabs.discard(tab.id);
      }
      return (await chrome.tabs.query({ currentWindow: true })).length;
    }, count, url);
    if (process.argv.includes("--fresh")) {
      const firstOpens = [];
      for (let i = 0; i < 21; i++) {
        await page.reload();
        await page.bringToFront();
        await new Promise(resolve => setTimeout(resolve, 120));
        firstOpens.push(...await page.evaluate(measurePanel, true));
      }
      console.log(JSON.stringify({ tabs: total, firstDocument: stats(firstOpens.slice(1)) }));
      continue;
    }
    await page.reload();
    await page.bringToFront();
    await new Promise(resolve => setTimeout(resolve, 400));
    const runs = await page.evaluate(measurePanel, startup);
    console.log(JSON.stringify({ tabs: total, first: runs[0], warm: startup ? undefined : stats(runs.slice(2)) }));
  }
} finally {
  await browser?.close();
  server.close();
}
