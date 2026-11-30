/** JSON, YAML and JWT show their result in a code panel under the row; Tab folds it. */
import { t } from "../../i18n/index.ts";
import type { Preview, ResultItem } from "../../shared/model.ts";
import { describeData, formatSize, parseData, toMinifiedJson, type ParsedData } from "../../tools/data-formats.ts";
import { copyRow } from "../../tools/rows.ts";
import { togglePanel } from "../tab/toggle-panel.ts";
import type { Feature } from "../types.ts";

const tagged = (id: string, rows: ResultItem[]) => rows.map((row) => ({ ...row, feature: id }));

/**
 * Pasted JSON → Format / Minify / Convert to YAML; pasted YAML → Format / Convert to JSON.
 * Every row can be expanded (Tab) to view the result.
 */
function dataRows(text: string, format: "json" | "yaml", data: ParsedData | null): ResultItem[] {
  const q = text.trim();
  if (!data || data.format !== format) return [];
  const meta = `${describeData(data.value)} · ${formatSize(q)}`;
  const deferred = (title: string, language: "json" | "yaml"): ResultItem => {
    const preview: Preview = { language, content: "" };
    return { ...copyRow(title, meta, "", language === "json" ? "braces" : "code", "tool", preview), dataOutput: language };
  };

  if (format === "json") {
    const minified = toMinifiedJson(data.value);
    return [
      deferred(t("formatJson"), "json"),
      copyRow(t("minifyJson"), formatSize(minified), minified, "braces", "tool", { language: "json", content: minified }),
      deferred(t("convertToYaml"), "yaml"),
    ];
  }
  return [
    deferred(t("formatYaml"), "yaml"),
    deferred(t("convertToJson"), "json"),
  ];
}

export function dataFeature(id: string, format: "json" | "yaml"): Feature {
  return {
    id,
    enabled: (features) => features.formats,
    triggers: [],
    recognizer: { rows: (text, ctx) => tagged(id, dataRows(text, format, ctx.parsedData ? ctx.parsedData() : parseData(text))) },
    tab: [togglePanel],
  };
}
