import assert from "node:assert/strict";
import { test } from "node:test";

test("overlapping overlay toggles preserve the other tabs and previously stored marks", async () => {
  let marks = { openBars: { 3: "https://three.test/" } as Record<string, string> };
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: { getURL: (path: string) => "chrome-extension://test/" + path },
    storage: { session: {
      get: async () => structuredClone(marks),
      set: async (value: typeof marks) => { marks = structuredClone(value); },
    } },
  };
  const { markOverlay } = await import("../../src/background/bar-state-service.ts");
  const first = { id: 1, url: "https://one.test/" } as chrome.tabs.Tab;
  const second = { id: 2, url: "https://two.test/" } as chrome.tabs.Tab;
  await Promise.all([markOverlay(first, true), markOverlay(second, true), markOverlay(first, false)]);
  assert.deepEqual(marks.openBars, { 2: second.url, 3: "https://three.test/" });
});
