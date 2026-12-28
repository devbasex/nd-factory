import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { beforeAll, describe, expect, it } from "vitest";

// ui/ui.css を、ビルドと同じ Vite の手順で 1 つの CSS にまとめて確かめる。後の規則が前の規則に勝つので、領域の並びが変わると見た目が変わる（#2851）

const UI = resolve(import.meta.dirname, "../src/ui");
const ENTRY = join(UI, "ui.css");

/** 領域ごとの代表の規則。並びは、まとめた CSS に出る順 */
const REGION_RULES = [
  ":root {",
  "body {",
  ".nd-signin {",
  ".nd-update {",
  ".nd-spinner {",
  ".nd-plain {",
  ".nd-requirements-card {",
  ".nd-storage-banner {",
  ".nd-search[open] {",
  ".nd-teams {",
  ".nd-account > .nd-menu-button > .nd-count {",
  ".nd-settings {",
  ".nd-repositories {",
  ".nd-ndf-scopes {",
  ".nd-bar {",
  ".nd-held {",
  ".nd-chat-flow {",
  ".nd-answers {",
  ".nd-tool-options {",
  ".nd-save-result {",
  ".nd-browser-card {",
  'input:is([type="checkbox"], [type="radio"]) {',
  ".nd-local-rows {",
  ".nd-queue-band {",
  ".nd-flow {",
  ".nd-acceptance-row {",
  ".nd-queue-held {",
  ".nd-machine-item {",
  ".nd-auth-panel h3,",
  ".nd-body > main:has(> .nd-local-session) {",
  '.nd-panel[data-panel="editor"] {',
  ".nd-terminal {",
  ".nd-files-links {",
  ".nd-decide {",
  ".nd-status {",
  ".nd-setup-steps {",
  ".nd-docs-list :is(h2, h3) {",
  ".nd-help-page {",
  ".nd-scenario-row {",
  ".nd-panels {",
  ".nd-composer-box:has(> .nd-command-menu) {",
];

describe("まとめた ui.css", () => {
  let bundled = "";
  let loaded: string[] = [];
  beforeAll(async () => {
    const config = await resolveConfig({ configFile: false, root: UI, logLevel: "silent" }, "build");
    const result = await preprocessCSS(readFileSync(ENTRY, "utf8"), ENTRY, config);
    bundled = result.code;
    loaded = [...(result.deps ?? [])];
  });

  it("領域の規則が、決めた順に並ぶ", () => {
    const lines = bundled.split("\n");
    const found = REGION_RULES.map((rule) => ({ rule, at: lines.indexOf(rule) }));
    expect(found.filter(({ at }) => at === -1)).toEqual([]);
    expect([...found].sort((a, b) => a.at - b.at).map(({ rule }) => rule)).toEqual(REGION_RULES);
  });

  it("ui/ に置いた CSS を 1 つも読み落とさない", () => {
    const placed = readdirSync(UI, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".css"));
    expect(loaded.sort()).toEqual(placed.map((path) => join(UI, path)).filter((path) => path !== ENTRY).sort());
  });

  it("ブラウザーに読みに行かせる @import を残さない", () => {
    expect(bundled).not.toContain("@import");
  });
});
