import { t } from "../i18n/index.ts";
import { initLogging } from "../shared/log-runtime.ts";
import { showNameEditor } from "../ui/rename-editor.ts";

initLogging("rename-tab");
const id = Number(new URLSearchParams(location.search).get("tab"));
void showNameEditor(document.body, () => window.close(), id).then(() => { document.title = t("renameTab"); });
