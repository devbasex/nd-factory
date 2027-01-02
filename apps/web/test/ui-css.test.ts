import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { preprocessCSS, resolveConfig } from "vite";
import { beforeAll, describe, expect, it } from "vitest";

// ui/ui.css を、ビルドと同じ Vite の手順で 1 つの CSS にまとめて確かめる。後の規則が前の規則に勝つので、領域の並びが変わると見た目が変わる（#2851）

const UI = resolve(import.meta.dirname, "../src/ui");
const ENTRY = join(UI, "ui.css");

/** 位置の基準を持たなくてよい、スクロールする規則。ページ自身は最も外側で、はみ出す先の箱が無い */
const PAGE_SCROLL = [':root:has(.nd-frame[data-view="list"])'];

/** スクロールするのに、同じ規則の中で position を static 以外にしていない規則のセレクター */
const scrollersWithoutBase = (css: string) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{};]+)\{([^{}]*)\}/g)]
    .filter(([, , body = ""]) => /(?:^|[\s;])overflow(?:-[a-z]+)?:[^;]*\b(?:auto|scroll)\b/.test(body))
    .filter(([, , body = ""]) => !/(?:^|[\s;])position:\s*(?:relative|absolute|fixed|sticky)\b/.test(body))
    .map(([, selector = ""]) => selector.trim().replace(/\s+/g, " "));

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

  // 基準を持たない箱は、中の見えない文字（.nd-visually-hidden。position: absolute）を切れず、外側の箱にもスクロールバーが出る（#4302）
  it("スクロールする箱は、中の position: absolute の基準になる（position: relative を足す）", () => {
    expect(scrollersWithoutBase(bundled)).toEqual(PAGE_SCROLL);
  });
});

describe("スクロールする箱の検査", () => {
  it.each(["overflow: auto", "overflow-y: scroll", "overflow: hidden auto", "overflow-x: auto; position: static"])("基準の無い箱を見つける: %s", (body) => {
    expect(scrollersWithoutBase(`@media (min-width: 640px) { .nd-a,\n.nd-b { ${body}; } }`)).toEqual([".nd-a, .nd-b"]);
  });

  it.each(["overflow: auto; position: relative", "position: sticky; overflow-y: auto", "overflow: hidden", "overflow-wrap: anywhere"])("直さなくてよい箱を挙げない: %s", (body) => {
    expect(scrollersWithoutBase(`.nd-a { ${body}; }`)).toEqual([]);
  });
});
