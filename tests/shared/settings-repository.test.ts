import assert from "node:assert/strict";
import { test } from "node:test";
import { settingsRepository } from "../../src/shared/settings-repository.ts";

test("concurrent readers share storage access and see a newer settings event during loading", async () => {
  let reads = 0;
  let changed!: (changes: { settings: { newValue: unknown } }, area: string) => void;
  let finish!: (value: { settings: unknown }) => void;
  const initial = new Promise<{ settings: unknown }>(resolve => { finish = resolve; });
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      onChanged: { addListener: (listener: typeof changed) => { changed = listener; } },
      sync: { get: () => { reads++; return initial; } },
    },
  };
  const first = settingsRepository.get();
  const second = settingsRepository.get();
  changed({ settings: { newValue: { appearance: { width: 800 } } } }, "sync");
  finish({ settings: { appearance: { width: 720 } } });
  assert.equal((await first).appearance.width, 800);
  (await second).appearance.width = 600;
  assert.equal((await settingsRepository.get()).appearance.width, 800);
  assert.equal(reads, 1);
});
