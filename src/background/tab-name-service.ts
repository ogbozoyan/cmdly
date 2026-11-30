import { setLanguage, t } from "../i18n/index.ts";
import { settingsRepository } from "../shared/settings-repository.ts";
import { log } from "../shared/log.ts";

interface TabName {
  name: string;
  entry: string;
}

const liveKey = (id: number) => `tab-name:${id}`;
const savedKey = (entry: string) => `tab-name-entry:${entry}`;
const menu = "rename-tab";
let pending = Promise.resolve();

function inOrder<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(() => {}, () => {});
  return result;
}

function nameStore(tab: chrome.tabs.Tab): chrome.storage.StorageArea {
  return tab.incognito ? chrome.storage.session : chrome.storage.local;
}

async function liveName(id: number): Promise<TabName | undefined> {
  const key = liveKey(id);
  return (await chrome.storage.session.get(key))[key] as TabName | undefined;
}

async function saveName(tab: chrome.tabs.Tab, previous: TabName | undefined, entry: string, name: string): Promise<void> {
  const store = nameStore(tab);
  const key = liveKey(tab.id!);
  if (name) {
    if (entry) await store.set({ [savedKey(entry)]: name });
    await chrome.storage.session.set({ [key]: { name, entry } });
  } else {
    await chrome.storage.session.remove(key);
    if (entry) await store.remove(savedKey(entry));
  }
  if (previous?.entry && previous.entry !== entry) await store.remove(savedKey(previous.entry));
}

export function nameForEntry(tab: chrome.tabs.Tab, entry: string): Promise<string> {
  return inOrder(async () => {
    const live = await liveName(tab.id!);
    if (!entry || live?.entry === entry) return live?.name ?? "";
    const key = savedKey(entry);
    const name = live?.name ?? (await nameStore(tab).get(key))[key];
    if (typeof name !== "string") return "";
    await saveName(tab, live, entry, name);
    return name;
  });
}

export function editTabName(id: number, input: string): Promise<boolean> {
  return inOrder(async () => {
    const tab = await chrome.tabs.get(id);
    const entry = await pageEntry(id);
    const name = input.trim();
    await saveName(tab, await liveName(id), entry, name);
    if (entry) await chrome.tabs.sendMessage(id, { type: "tab-name-set", name }, { frameId: 0 })
      .catch(error => log.debug("tab-name", "page navigated during rename", error));
    return true;
  });
}

async function pageEntry(id: number): Promise<string> {
  try {
    return await chrome.tabs.sendMessage(id, { type: "tab-name-entry" }, { frameId: 0 }) ?? "";
  } catch (error) {
    log.debug("tab-name", "page title unavailable", error);
    return "";
  }
}

export async function editorTitle(id: number): Promise<{ title: string; sessionOnly: boolean }> {
  const tab = await chrome.tabs.get(id);
  const entry = await pageEntry(id);
  const name = await nameForEntry(tab, entry);
  return { title: name || tab.title || "", sessionOnly: !entry };
}

export type NamedTab = chrome.tabs.Tab & { renamed?: true };

export async function namedTabs(query: chrome.tabs.QueryInfo): Promise<NamedTab[]> {
  return withTabNames(await chrome.tabs.query(query));
}

export async function withTabNames(tabs: chrome.tabs.Tab[]): Promise<NamedTab[]> {
  if (!tabs.length) return tabs;
  const names = await chrome.storage.session.get(tabs.map(tab => liveKey(tab.id!)));
  return tabs.map(tab => {
    const record = names[liveKey(tab.id!)] as TabName | undefined;
    return record ? { ...tab, title: record.name, renamed: true } : tab;
  });
}

export async function openNameEditor(tab: chrome.tabs.Tab): Promise<void> {
  const tabId = tab.id!;
  await chrome.tabs.update(tabId, { active: true });
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["rename-overlay.js"] });
  } catch (error) {
    log.debug("tab-name", "opening editor in a tab", error);
    await chrome.tabs.create({
      windowId: tab.windowId, index: tab.index + 1, openerTabId: tabId,
      url: chrome.runtime.getURL("rename-tab.html") + "?tab=" + tabId,
    });
  }
}

export function watchTabNames(): void {
  chrome.runtime.onInstalled.addListener(async () => {
    setLanguage((await settingsRepository.get()).appearance.language);
    const contexts: ["tab"] | ["action"] = Object.hasOwn(chrome.contextMenus.ContextType, "TAB") ? ["tab"] : ["action"];
    chrome.contextMenus.create({ id: menu, title: t("renameTab"), contexts });
  });
  settingsRepository.onChange(settings => {
    setLanguage(settings.appearance.language);
    void chrome.contextMenus.update(menu, { title: t("renameTab") }).catch(error => log.debug("tab-name", "menu unavailable", error));
  });
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === menu && tab?.id !== undefined) {
      void openNameEditor(tab);
    }
  });
  chrome.tabs.onRemoved.addListener(id => { void inOrder(() => chrome.storage.session.remove(liveKey(id))); });
}
