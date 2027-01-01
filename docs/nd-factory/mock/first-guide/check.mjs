// 始まりの選択と、最初の 1 件の案内のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/first-guide/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};
const page = await newPage(1280, 800);
await page.goto(base);
const scenes = await page.locator("#scene option").evaluateAll((options) => options.map(({ value }) => value));

// 1. どの幅・配色・場面でも、横にはみ出さず、押せる部品が 44 px 以上ある
for (const [width, height, name] of [[360, 740, ""], [390, 844, "phone"], [768, 1024, ""], [1280, 800, "pc"]]) {
  const sized = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const scene of scenes) {
    await sized.goto(`${base}?bare&color=${color}&scene=${scene}`);
    const bad = await sized.evaluate(() => [...document.querySelectorAll(".frame *")]
      .filter((el) => {
        const { right, width: w, height: h } = el.getBoundingClientRect();
        return right > document.documentElement.clientWidth + 1 || (w > 0 && el.matches("button, input") && (w < 44 || h < 44));
      })
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    check(`${width} ${color} ${scene}`, bad.length === 0, bad.join(" / "));
    if (shots && name !== "" && color === "light") await sized.screenshot({ path: `${shots}/issue-3953-${scene}-${name}.webp`, fullPage: true });
  }
}

const count = async (scene, selector) => {
  await page.goto(`${base}?scene=${scene}`);
  return page.locator(selector).count();
};
// 2. 始まりは 2 つで、招待された人にだけ 3 つ目が出る。初めは何も選ばれていない
check("始まりは 2 つ", (await count("setup", "[data-start]")) === 2 && (await count("home", "[data-start]")) === 2);
check("招待された人には参加の道も出る", (await count("setup-invited", '[data-start="join"]')) === 1 && (await count("setup", '[data-start="join"]')) === 0);
check("初めは選ばれていない", (await count("setup", '[data-start][aria-pressed="true"]')) === 0);
check("新しく作るを選ぶと、リポジトリを作る段が増える", (await count("setup-new", ".step.added")) === 1 && (await count("setup", ".step.added")) === 0);
// 3. 案内はいつも 4 つの段で、次にすることは 1 つだけ
for (const scene of ["guide-settings", "guide-phase", "guide-task", "guide-result"]) check(`${scene} は 4 段で、次は 1 つ`, (await count(scene, "[data-guide-step]")) === 4 && (await count(scene, '[data-guide-step="now"]')) === 1);
check("承認の範囲は 3 つ", (await count("guide-phase", "[data-phases] button")) === 3);
check("勧める Issue は 3 件まで", (await count("guide-task", "[data-issues] button")) === 3);

await browser.close();
console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed + errors.length, "errors", errors);
process.exitCode = failed === 0 && errors.length === 0 ? 0 : 1;
