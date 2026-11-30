import { setLanguage } from "../i18n/index.ts";
import { parseData, toPrettyJson, toYaml, type ParsedData } from "../tools/data-formats.ts";
import { localResults } from "../tools/local-results.ts";
import { createRegistry } from "./registry.ts";
import type { FeatureContext } from "./types.ts";
import type { ResultItem } from "../shared/model.ts";

export { createRegistry, setLanguage };

export interface AnalysisRequest {
  text: string;
  context: FeatureContext;
  feature?: string;
  language: string;
}

export function prepare(request: AnalysisRequest, registry = createRegistry(request.context.features)) {
  let parsed: ParsedData | null | undefined;
  const parsedData = () => {
    if (parsed === undefined) parsed = parseData(request.text);
    return parsed;
  };
  const context = { ...request.context, parsedData };
  setLanguage(request.language);
  const rows = request.feature
    ? registry.get(request.feature)?.presentation?.rows(request.text, context) ?? []
    : [...registry.recognize(request.text, context), ...localResults(request.text, context.features)];
  return {
    rows,
    format(output: NonNullable<ResultItem["dataOutput"]>): string {
      const data = parsedData();
      return data ? (output === "yaml" ? toYaml(data.value) : toPrettyJson(data.value)) : "";
    },
  };
}
