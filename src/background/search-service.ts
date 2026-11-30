import { namedTabs, withTabNames, type NamedTab } from "./tab-name-service.ts";
import { t } from "../i18n/index.ts";
import type { ResultItem } from "../shared/model.ts";
import { shortUrl } from "../shared/url.ts";
import { historyFrecency, parseScope, rank, tabFrecency, TOP_HIT, type Candidate, type Field, type Scope } from "../shared/ranking.ts";
import type { Settings } from "../shared/settings.ts";
import { choiceKey, learnedBoost } from "./choice-service.ts";
import { commandCandidates, commandTarget, matchCommands } from "./command-service.ts";
import { score } from "./scoring.ts";
import { isGuardTab, PALETTE_URL } from "./tab-service.ts";
import { kv, log } from "../shared/log.ts";

/**
 * Builds the result list for a query, in this order:
 *   web search → commands → open tabs → bookmarks → history.
 * Calculator and dev tools are added on top by the UI itself (src/tools/local-results.ts).
 * An empty query shows recent tabs only.
 */
export async function search(query: string, host: chrome.tabs.Tab, overlay: boolean, settings: Settings): Promise<ResultItem[]> {
  if (query && settings.experimental.scopes && settings.features.commands) {
    const { scope, rest } = parseScope(query);
    if (scope) {
      log.debug("search", `scope ${kv({ scope, chars: rest.length })}`);
      return scopedSearch(scope, rest, query, host, overlay, settings);
    }
  }
  if (query && settings.experimental.ranking) return rankedSearch(query, host, overlay, settings);
  const { sources, limits, features } = settings;
  const results = new ResultList();

  const tabs = sources.tabs ? safely("tabs", () => findTabs(query, host, query ? limits.tabs : Math.max(limits.tabs, 6))) : [];
  if (!query) {
    results.addAll(await tabs);
    return results.items;
  }

  const [tabRows, bookmarks, history, commands] = await Promise.all([
    tabs,
    sources.bookmarks ? safely("bookmarks", () => findBookmarks(query, limits.bookmarks)) : [],
    sources.history ? safely("history", () => findHistory(query, limits.history)) : [],
    features.commands ? safely("commands", async () => matchCommands(query, await searchTarget(host, overlay), features.chromeSettings)) : [],
  ]);
  results.addAll(tabRows);
  results.addAll(bookmarks);
  results.addAll(history);
  results.items.unshift({ kind: "search", title: query, action: t("actionSearch") }, ...commands);
  return results.items;
}

/**
 * Experimental ranking (Settings → Experimental): every source on one relevance scale
 * (shared/ranking.ts). A strong enough row replaces web search as the first row, so it owns Enter.
 */
async function rankedSearch(query: string, host: chrome.tabs.Tab, overlay: boolean, settings: Settings): Promise<ResultItem[]> {
  const { sources, limits, features } = settings;
  const now = Date.now();
  const [tabs, bookmarks, history, commands, learned] = await Promise.all([
    sources.tabs ? safely("tabs", () => tabCandidates(host, now)) : [],
    sources.bookmarks ? safely("bookmarks", () => bookmarkCandidates(query)) : [],
    sources.history ? safely("history", () => historyCandidates(query, now)) : [],
    features.commands ? safely("commands", async () => commandCandidates(await searchTarget(host, overlay), features.chromeSettings)) : [],
    settings.experimental.learned ? learnedBoost(query) : undefined,
  ]);
  const candidates = [...tabs, ...bookmarks, ...history, ...commands];

  if (learned) {
    for (const c of candidates) c.learned = learned(choiceKey(c.item) ?? "");
  }
  log.debug("search", `ranking ${kv({ chars: query.length, candidates: candidates.length })}`);
  const ranked = rank(query, candidates, { cyrillicLayout: uiLanguage(settings).startsWith("ru") });
  const limit: Partial<Record<ResultItem["kind"], number>> = { tab: limits.tabs, bookmark: limits.bookmarks, history: limits.history };
  const shown = new Map<string, number>();
  const rows = new ResultList();
  let top: ResultItem | undefined;
  for (const { item, final } of ranked) {
    const n = shown.get(item.kind) ?? 0;
    if (n >= (limit[item.kind] ?? Infinity)) continue;
    shown.set(item.kind, n + 1);
    if (!rows.items.length && final >= TOP_HIT) top = item;
    rows.add(item);
  }

  const webSearch: ResultItem = { kind: "search", title: query, action: t("actionSearch") };
  log.debug("search", `ranked ${kv({ shown: rows.items.length, topHit: top?.kind ?? "web-search" })}`);
  if (top) return [top, webSearch, ...rows.items.slice(1)];
  return [webSearch, ...rows.items];
}

/**
 * Experimental scopes: "> text" ranks every command, "settings text" every Chrome settings page —
 * the whole catalog, without the caps of the ordinary list. Nothing typed after the prefix lists all.
 */
async function scopedSearch(scope: Scope, rest: string, query: string, host: chrome.tabs.Tab, overlay: boolean, settings: Settings): Promise<ResultItem[]> {
  const all = commandCandidates(await searchTarget(host, overlay), settings.features.chromeSettings);
  const candidates = scope === "commands" ? all : all.filter((c) => c.source === "page" || c.id === "cmd:settings");
  const rows = rest
    ? rank(rest, candidates, { uncapped: true, cyrillicLayout: uiLanguage(settings).startsWith("ru") }).slice(0, 20).map((r) => r.item)
    : candidates.map((c) => c.item);
  // "settings" is also an ordinary word: keep searching the web for it possible.
  return scope === "settings" ? [...rows, { kind: "search", title: query, action: t("actionSearch") }] : rows;
}

function searchTarget(host: chrome.tabs.Tab, overlay: boolean) {
  return overlay ? host : commandTarget(host, false);
}

function uiLanguage(settings: Settings): string {
  return settings.appearance.language === "auto" ? chrome.i18n.getUILanguage() : settings.appearance.language;
}

const titleAndUrl = (title: string, url: string): Field[] => [
  { text: title, weight: 1 },
  { text: url, weight: 0.9, url: "host" },
  { text: url, weight: 0.6, url: "path" },
];

async function tabCandidates(host: chrome.tabs.Tab, now: number): Promise<Candidate<ResultItem>[]> {
  const action = t("actionSwitchTab");
  return (await namedTabs({})).filter((tab) => isSearchableTab(tab, host)).map((tab) => {
    const item = tabRow(tab, action);
    return {
      item, source: "tab", fields: titleAndUrl(item.title, tab.url!), title: item.title, id: tab.url!,
      frecency: tabFrecency(tab.lastAccessed ?? 0, now), learned: 0, recency: tab.lastAccessed ?? 0,
    };
  });
}

async function bookmarkCandidates(query: string): Promise<Candidate<ResultItem>[]> {
  return (await chrome.bookmarks.search(query)).filter((b) => b.url).map((b) => {
    const item = pageRow("bookmark", b.title, b.url!);
    return { item, source: "bookmark", fields: titleAndUrl(item.title, b.url!), title: item.title, id: b.url!, frecency: 0, learned: 0, recency: b.dateAdded ?? 0 };
  });
}

async function historyCandidates(query: string, now: number): Promise<Candidate<ResultItem>[]> {
  const visits = await chrome.history.search({ text: query, startTime: 0, maxResults: 50 });
  return visits.filter((h) => h.url).map((h) => {
    const item = pageRow("history", h.title, h.url!);
    const last = h.lastVisitTime ?? 0;
    return {
      item, source: "history", fields: titleAndUrl(item.title, h.url!), title: item.title, id: h.url!,
      frecency: historyFrecency(h.visitCount ?? 0, last, now), learned: 0, recency: last,
    };
  });
}

/** One failing source (e.g. history API error) must not empty the whole list. */
async function safely<T>(source: string, find: () => Promise<T[]>): Promise<T[]> {
  try {
    return await find();
  } catch (error) {
    log.error("search", `${source} search failed`, error);
    return [];
  }
}

/** Result list without duplicate URLs (a page can be open, bookmarked and in history at once). */
class ResultList {
  readonly items: ResultItem[] = [];
  private readonly seen = new Set<string>();

  add(item: ResultItem): void {
    if (item.url && this.seen.has(item.url)) return;
    if (item.url) this.seen.add(item.url);
    this.items.push(item);
  }

  addAll(items: ResultItem[]): void {
    items.forEach((item) => this.add(item));
  }
}

async function findTabs(query: string, host: chrome.tabs.Tab, limit: number): Promise<ResultItem[]> {
  const action = t("actionSwitchTab");
  if (!query) {
    const all = await chrome.tabs.query({});
    const recent = all.filter(tab => isSearchableTab(tab, host))
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
      .slice(0, limit);
    return (await withTabNames(recent)).map(tab => tabRow(tab, action));
  }
  const tabs = await namedTabs({});
  return tabs
    .filter((t) => isSearchableTab(t, host))
    .map((t) => ({ t, relevance: score(query, t.title, t.url) }))
    .filter((x) => x.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance || (b.t.lastAccessed ?? 0) - (a.t.lastAccessed ?? 0))
    .slice(0, limit)
    .map(({ t }) => tabRow(t, action));
}

function isSearchableTab(t: NamedTab, host: chrome.tabs.Tab): boolean {
  return (t.id !== host.id || !!t.renamed) && !!t.url && !t.url.startsWith(PALETTE_URL) && !t.url.startsWith("about:") && !isGuardTab(t);
}

function tabRow(t: chrome.tabs.Tab, action: string): ResultItem {
  return {
    kind: "tab",
    title: t.title || shortUrl(t.url!),
    url: t.url,
    icon: favicon(t.url!),
    tabId: t.id,
    windowId: t.windowId,
    action,
  };
}

async function findBookmarks(query: string, limit: number): Promise<ResultItem[]> {
  const bookmarks = await chrome.bookmarks.search(query);
  return bookmarks
    .filter((b) => b.url)
    .map((b) => ({ b, relevance: score(query, b.title, b.url) }))
    .filter((x) => x.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limit)
    .map(({ b }) => pageRow("bookmark", b.title, b.url!));
}

async function findHistory(query: string, limit: number): Promise<ResultItem[]> {
  const visits = await chrome.history.search({ text: query, startTime: 0, maxResults: 30 });
  return visits
    .filter((h) => h.url)
    .map((h) => ({ h, relevance: score(query, h.title, h.url) + Math.min(h.visitCount ?? 0, 20) / 10 }))
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limit)
    .map(({ h }) => pageRow("history", h.title, h.url!));
}

function pageRow(kind: "bookmark" | "history", title: string | undefined, url: string): ResultItem {
  return { kind, title: title || shortUrl(url), url, meta: shortUrl(url), icon: favicon(url) };
}

/**
 * Chrome's favicon cache (needs the "favicon" permission). Never a page's own favIconUrl: the bar's <img>
 * runs inside the open page, so a localhost or LAN address there triggers Chrome's Local Network Access prompt.
 */
export function favicon(pageUrl: string): string {
  const u = new URL(chrome.runtime.getURL("/_favicon/"));
  u.searchParams.set("pageUrl", pageUrl);
  u.searchParams.set("size", "32");
  return u.toString();
}
