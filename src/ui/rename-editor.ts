import { localizePage, setLanguage, t } from "../i18n/index.ts";
import { send } from "../shared/messages.ts";
import { settingsRepository } from "../shared/settings-repository.ts";
import css from "../../static/rename-tab.css";

export async function showNameEditor(root: ShadowRoot | HTMLElement, close: () => void, id?: number): Promise<void> {
  const [settings, result] = await Promise.all([settingsRepository.get(), send({ type: "tab-name-edit", id })]);
  if (!root.isConnected) return;
  setLanguage(settings.appearance.language);
  const style = document.createElement("style");
  style.textContent = css;
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-labelledby", "rename-heading");
  dialog.innerHTML = `
    <form>
      <h1 id="rename-heading" data-i18n="renameTab"></h1>
      <div class="comparison">
        <div class="before"><span data-i18n="tabNameBefore"></span><p dir="auto"></p></div>
        <label><span data-i18n="tabNameAfter"></span><input id="name" dir="auto" maxlength="256" autocomplete="off"></label>
      </div>
      <output role="status"></output>
      <footer><button type="button" id="reset" data-i18n="restoreTabTitle"></button><button type="submit" data-i18n="saveTabName"></button></footer>
    </form>`;
  localizePage(dialog);
  dialog.style.colorScheme = settings.appearance.theme === "system" ? "light dark" : settings.appearance.theme;
  dialog.style.setProperty("--accent", settings.appearance.accent);
  dialog.style.borderRadius = settings.appearance.radius + "px";
  if (settings.appearance.position === "top") dialog.style.top = "12vh";
  root.append(style, dialog);
  const field = dialog.querySelector("input")!;
  const output = dialog.querySelector("output")!;
  dialog.querySelector("p")!.textContent = field.value = result?.title ?? "";
  if (!result || result.sessionOnly) output.textContent = t(result ? "tabNameSessionOnly" : "tabNameFailed");
  async function save(name: string) {
    if (await send({ type: "rename-tab", id, name })) close();
    else output.textContent = t("tabNameFailed");
  }
  dialog.querySelector("form")!.onsubmit = event => {
    event.preventDefault();
    void save(field.value);
  };
  dialog.querySelector<HTMLButtonElement>("#reset")!.onclick = () => void save("");
  dialog.oncancel = event => event.preventDefault();
  dialog.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Escape" && !event.isComposing) event.preventDefault();
  });
  dialog.addEventListener("keyup", event => {
    event.stopPropagation();
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      close();
    }
  });
  dialog.onclick = event => { if (event.target === dialog) close(); };
  dialog.showModal();
  field.select();
}
