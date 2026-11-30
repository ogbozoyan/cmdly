import assert from "node:assert/strict";
import { test } from "node:test";
import { prepare } from "../../src/features/analysis.ts";
import { DEFAULT_SETTINGS } from "../../src/shared/settings.ts";

const context = { features: DEFAULT_SETTINGS.features, tools: DEFAULT_SETTINGS.tools };

test("YAML rows defer conversion and produce the selected clipboard or preview content", () => {
  const analysis = prepare({ text: "service: demo\nactive: true", language: "en", context });
  assert.deepEqual(analysis.rows.map((row) => [row.dataOutput, row.preview?.content]), [["yaml", ""], ["json", ""]]);
  assert.deepEqual(JSON.parse(analysis.format("json")), { service: "demo", active: true });
  assert.equal(analysis.format("yaml"), "service: demo\nactive: true");
});
