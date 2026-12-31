// 判断資料の先頭のモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/decision-material/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, innerHeight, navigator, process */
import { createRequire } from "node:module";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;

const HEADINGS = ["前提", "課題", "決めたいこと", "推す回答と理由", "選ぶとどうなるか", "分かったこと・資料"];
const OLD_HEADINGS = ["決めること", "推す回答と理由", "要点", "選ぶとどうなるか", "読む資料"];
const EXPECTED = { revised: ["直した経緯", ...HEADINGS], reask: ["もう一度承認を求めた理由", ...HEADINGS], old: OLD_HEADINGS };

const browser = await chromium.launch();
const page = await (await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] })).newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = async (scene, view, color = "light") => {
  await page.goto(`${base}?scene=${scene}&view=${view}&color=${color}`);
  // 実際のフロントに無い帯を除いて測る
  await page.addStyleTag({ content: ".tools { display: none !important }" });
};

// はみ出し・44 px に足りない押す所・axe の違反を集める
const broken = async () => {
  const found = await page.evaluate(() => [
    ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
    ...[...document.querySelectorAll("#app :is(button, summary, a, textarea)")]
      .filter((el) => el.checkVisibility() && Math.min(el.getBoundingClientRect().height, el.getBoundingClientRect().width) < 43.5)
      .map((el) => `小さい ${el.textContent.trim().slice(0, 40)}`),
  ]);
  const axe = await new AxeBuilder({ page }).include("#app").analyze();
  return [...found, ...axe.violations.map(({ id, nodes }) => `axe ${id} ${nodes[0].html.slice(0, 80)}`)];
};

await open("question", "pc");
const scenes = await page.locator("#scene option").evaluateAll((els) => els.map((el) => el.value));
for (const [view, width, height] of [["pc", 1280, 800], ["phone", 390, 844]]) {
  await page.setViewportSize({ width, height });
  for (const scene of scenes) {
    for (const color of ["dark", "light"]) {
      await open(scene, view, color);
      const found = await broken();
      check(`崩れない ${view} ${color} ${scene}`, found.length === 0, found.join(" / "));
    }
    const headings = await page.locator(".part > h2").allInnerTexts();
    check(`見出しの順 ${view} ${scene}`, headings.join() === (EXPECTED[scene] ?? HEADINGS).join(), headings.join());

    if (view === "phone" && scene !== "old") {
      // 頼んでいることと対象の行が、下端に留まる回答の欄より上にある
      const room = await page.evaluate(() => {
        const foot = document.querySelector(".foot").getBoundingClientRect().top;
        return Math.min(foot, innerHeight) - document.querySelector(".facts > div:nth-child(2)").getBoundingClientRect().bottom;
      });
      check(`開いた時点で対象まで読める ${scene}（余り ${Math.round(room)} px）`, room >= 0);
    }
    if (shots && view === "phone" && scene === "long") await page.screenshot({ path: `${shots}/issue-3485-phone-open.webp` });
    if (shots && scene !== "long" && (view === "phone" || scene === "question")) {
      await page.addStyleTag({ content: ".foot { position: static !important }" });
      await page.screenshot({ path: `${shots}/issue-3485-${view}-${scene}.webp`, fullPage: true });
    }
  }
}

for (const scene of ["question", "old"]) {
  await open(scene, "phone");
  const button = page.locator("[data-copy]");
  await button.click();
  await page.getByText("コピーしました").waitFor();
  check(`ID を写せる ${scene}`, (await page.evaluate(() => navigator.clipboard.readText())) === (await button.innerText()));
}
await browser.close();
console.log("OK", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
