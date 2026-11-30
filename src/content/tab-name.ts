import { send } from "../shared/messages.ts";

export function watchTabName(): void {
  let name = "";
  let original = "";
  let sequence = 0;
  const entry = () => window.navigation?.currentEntry?.key ?? "";
  const apply = () => {
    if (!chrome.runtime?.id) return observer.disconnect();
    if (!name || !document.head || document.title === name) return;
    original = document.title;
    document.title = name;
  };
  const observer = new MutationObserver(apply);
  const setName = (result: string) => {
    observer.disconnect();
    if (result !== name && name && document.title === name) document.title = original;
    if (!name) original = document.title;
    name = result;
    if (name && document.head && document.readyState !== "loading") {
      observer.observe(document.head, { childList: true, subtree: true, characterData: true });
      apply();
    }
  };
  const refresh = async () => {
    const version = ++sequence;
    const result = await send({ type: "tab-name", entry: entry() });
    if (version === sequence && result !== null) setName(result);
  };
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message.type === "tab-name-entry") reply(entry());
    if (message.type === "tab-name-set") {
      ++sequence;
      setName(message.name);
      reply(true);
    }
  });
  window.navigation?.addEventListener("currententrychange", refresh);
  window.addEventListener("pageshow", event => { if (event.persisted) void refresh(); });
  void refresh();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setName(name), { once: true });
}
