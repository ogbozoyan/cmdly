import type { ResultItem } from "../shared/model.ts";
import { navigationUrl } from "../shared/url.ts";
import { kv, log } from "../shared/log.ts";

export interface OpenRequest {
  /** Selected row; absent when Enter is pressed with no results. */
  item?: ResultItem;
  /** Raw input text, used when there is no item. */
  text: string;
  /** Cmd+Enter: open in a background tab. */
  inBackground: boolean;
  overlay: boolean;
}

/**
 * Opens what the user picked.
 *  - tab → switch to it;
 *  - URL / search in overlay mode → new tab next to the current one (the page under the bar stays);
 *  - URL / search on the palette page → navigate the palette tab itself.
 */
export async function open(request: OpenRequest, host: chrome.tabs.Tab): Promise<void> {
  const item = request.item ?? itemFromText(request.text);
  log.debug("open", kv({ kind: item?.kind, typed: !request.item, overlay: request.overlay, background: request.inBackground, host: host.id }));
  if (!item) return;

  if (item.kind === "tab" && item.tabId) {
    log.debug("open", `switch to tab ${kv({ tab: item.tabId, win: item.windowId, closePalette: !request.overlay })}`);
    if (item.windowId !== host.windowId) await chrome.windows.update(item.windowId!, { focused: true });
    await chrome.tabs.update(item.tabId, { active: true });
    if (!request.overlay) await chrome.tabs.remove(host.id!);
    return;
  }

  const newTab = request.overlay || request.inBackground;
  const search = item.kind === "search";
  log.debug("open", `${search ? "search" : "navigate"} ${kv({ newTab, host: host.id })}`);
  let targetTabId = host.id!;
  if (newTab) {
    const tab = await chrome.tabs.create({
      url: search ? "about:blank" : item.url,
      index: host.index + 1,
      active: !request.inBackground,
      windowId: host.windowId,
    });
    if (!search) return;
    targetTabId = tab.id!;
  }

  if (search) await chrome.search.query({ text: item.title, tabId: targetTabId });
  else if (item.url) await chrome.tabs.update(targetTabId, { url: item.url });

  if (!newTab) await waitForPaletteNavigation(host);
}

function waitForPaletteNavigation(host: chrome.tabs.Tab): Promise<void> {
  const tabId = host.id!;
  return new Promise(resolve => {
    const finished = () => {
      clearTimeout(deadline);
      clearInterval(checkPending);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve();
    };
    const check = (tab: chrome.tabs.Tab) => {
      if (tab.url !== host.url || !tab.pendingUrl) finished();
    };
    const onUpdated = (id: number, _change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (id === tabId) check(tab);
    };
    const onRemoved = (id: number) => {
      if (id === tabId) finished();
    };
    const readTab = () => chrome.tabs.get(tabId).then(check, finished);
    const deadline = setTimeout(finished, 3000);
    const checkPending = setInterval(readTab, 250);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    void readTab();
  });
}

function itemFromText(text: string): ResultItem | null {
  if (!text) return null;
  const url = navigationUrl(text);
  return url ? { kind: "url", title: text, url } : { kind: "search", title: text };
}
