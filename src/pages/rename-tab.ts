import { localizePage, setLanguage, t } from "../i18n/index.ts";
import { send } from "../shared/messages.ts";
import { settingsRepository } from "../shared/settings-repository.ts";
import { initLogging } from "../shared/log-runtime.ts";

initLogging("rename-tab");

async function start(): Promise<void> {
  setLanguage((await settingsRepository.get()).appearance.language);
  localizePage();
  document.title = t("renameTab");
  const id = Number(new URLSearchParams(location.search).get("tab"));
  const field = document.querySelector("input")!;
  const form = document.querySelector("form")!;
  const output = document.querySelector("output")!;
  form.onsubmit = event => {
    event.preventDefault();
    void save(field.value);
  };
  async function save(name: string): Promise<void> {
    if (await send({ type: "rename-tab", id, name })) window.close();
    else output.textContent = t("tabNameFailed");
  }
  document.querySelector<HTMLButtonElement>("#reset")!.onclick = () => void save("");
  document.addEventListener("keydown", event => { if (event.key === "Escape") window.close(); });
  const result = await send({ type: "tab-name-edit", id });
  if (result === null) output.textContent = t("tabNameFailed");
  else {
    field.value = result.title;
    if (result.sessionOnly) output.textContent = t("tabNameSessionOnly");
    field.select();
  }
}

void start();
