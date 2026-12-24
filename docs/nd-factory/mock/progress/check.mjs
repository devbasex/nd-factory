// 進捗のパネルのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/progress/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

// 依存を宣言している apps/web から読む。名前を require にすると、knip がルートの依存として数えて落とす
const requireFromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = requireFromWeb("@playwright/test");
const { AxeBuilder } = requireFromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, found) => {
  if (found.length > 0) failed += 1;
  console.log(found.length > 0 ? "NG" : "OK", label, found.slice(0, 3).join(" / "));
};
const tooWide = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("body *")]
      .filter((el) => el.checkVisibility() && !el.closest(".lines > *") && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}.${el.className}`),
  );

// どの案・幅・状態・配色でも、横にはみ出さず、文字と地の色の差が足りる。写しは閉じたまま撮り、確かめは閉じた組も開いて行う
for (const [view, width, height] of [["phone", 390, 844], ["pc", 1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const state of ["asking", "calm"]) {
      for (const plan of ["now", "a", "b", "c"]) {
        const name = `${plan}-${view}-${color}-${state}`;
        await page.goto(`${base}?plan=${plan}&view=${view}&color=${color}&state=${state}`);
        if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
        await page.evaluate(() => {
          for (const el of document.querySelectorAll("details")) el.open = true;
        });
        const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
        check(name, [...(await tooWide()), ...violations.map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 80)}`)]);
      }
    }
  }
}

// 並べて比べるフロント
await page.setViewportSize({ width: 1760, height: 900 });
for (const color of ["light", "dark"]) {
  await page.goto(`${base}?color=${color}`);
  check(`all-${color}`, await tooWide());
  if (shots) await page.screenshot({ path: `${shots}/all-${color}.png`, fullPage: true });
}

console.log("NG", failed, "errors", errors);
await browser.close();
process.exitCode = failed > 0 || errors.length > 0 ? 1 : 0;
