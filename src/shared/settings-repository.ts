import { mergeSettings, type Settings } from "./settings.ts";

let cached: Promise<Settings> | undefined;
let watching = false;

function readSettings(): Promise<Settings> {
  if (!watching) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "sync" && changes.settings) cached = Promise.resolve(mergeSettings(changes.settings.newValue));
    });
    watching = true;
  }
  if (cached) return cached;
  const read: Promise<Settings> = chrome.storage.sync.get("settings").then(({ settings }) => {
    return cached && cached !== read ? cached : mergeSettings(settings);
  }).catch(error => {
    if (cached === read) cached = undefined;
    throw error;
  });
  cached = read;
  return read;
}

/** Persistence for Settings (chrome.storage.sync). The only place that touches settings storage. */
export const settingsRepository = {
  async get(): Promise<Settings> {
    return structuredClone(await readSettings());
  },

  async save(settings: Settings): Promise<void> {
    await chrome.storage.sync.set({ settings: mergeSettings(settings) });
    cached = undefined;
  },

  async reset(): Promise<void> {
    await chrome.storage.sync.remove("settings");
    cached = undefined;
  },

  /** Calls back whenever settings change in any tab or on another device. */
  onChange(callback: (settings: Settings) => void): void {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "sync" && changes.settings) callback(mergeSettings(changes.settings.newValue));
    });
  },
};
