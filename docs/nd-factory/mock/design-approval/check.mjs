// 設計の承認と設計・リリース承認のモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/design-approval/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const app = page.locator("#app");
const open = (scene, view, color = "light") => page.goto(`${base}?scene=${scene}&view=${view}&color=${color}`);
const press = (name) => app.getByRole("button", { name, exact: true }).first().click();
const text = () => app.innerText();
const opened = () => app.locator("details[open]").evaluateAll((els) => els.map((el) => el.dataset.kind).join());

// はみ出し・44 px に足りない押す所・axe の違反を集める
const broken = async () => {
  const found = await page.evaluate(() => {
    const right = document.querySelector("#app").getBoundingClientRect().right + 1;
    const seen = [...document.querySelectorAll("#app *")].filter((el) => el.checkVisibility());
    const name = (el) => `${el.tagName}: ${el.textContent.trim().slice(0, 40)}`;
    const small = (el) => Math.min(el.getBoundingClientRect().height, el.getBoundingClientRect().width) < 43.5;
    return [
      ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
      ...seen.filter((el) => el.getBoundingClientRect().right > right).map((el) => `はみ出し ${name(el)}`),
      ...seen.filter((el) => ["BUTTON", "SUMMARY", "TEXTAREA"].includes(el.tagName) && small(el)).map((el) => `小さい ${name(el)}`),
    ];
  });
  const axe = await new AxeBuilder({ page }).include("#app").analyze();
  return [...found, ...axe.violations.map(({ id, nodes }) => `axe ${id} ${nodes[0].html.slice(0, 80)}`)];
};

await open("list", "pc");
const scenes = await page.locator("#scene option").evaluateAll((els) => els.map((el) => el.value));
for (const [view, width, height] of [["pc", 1280, 800], ["phone", 390, 844]]) {
  await page.setViewportSize({ width, height });
  // 1. すべての場面と明暗で崩れない
  for (const color of ["light", "dark"]) for (const scene of scenes) {
    await open(scene, view, color);
    const found = await broken();
    check(`崩れない ${view} ${color} ${scene}`, found.length === 0, found.slice(0, 3).join(" / "));
    if (shots && color === "light") {
      await page.addStyleTag({ content: ".tools { display: none !important } .foot { position: static !important }" });
      await page.screenshot({ path: `${shots}/issue-2697-${view}-${scene}.png`, fullPage: true });
    }
  }

  // 2. 設計の承認は、設計書と画面モックを開いて戻り、承認か変更要求で答えられる
  await open("list", view);
  await app.locator("[data-go=design]").click();
  await app.locator(".chapters button").first().click();
  check(`${view} 設計書の章が開く`, (await app.locator("h2", { hasText: "docs/orders.md「注文の取り消し」" }).count()) === 1);
  await press("← 承認資料へ戻る");
  await app.locator(".shot").first().click();
  check(`${view} 画面モックが開く`, (await app.locator(".big svg").count()) === 1);
  await press("← 承認資料へ戻る");
  await press("変更要求");
  await page.locator("#reason").fill("取り消しを確かめる文を短くする");
  await press("変更要求を確定する");
  check(`${view} 変更要求で答えると一覧から消える`, (await text()).includes("回答を送信しました") && (await app.locator("[data-go=design]").count()) === 0);
  await open("design-mock", view);
  check(`${view} 画面モックだけなら、設計書の欄を出さない`, !(await app.locator("[data-part=designs]").innerText()).includes("設計書"));

  // 3. 設計・リリース承認は、見るものがある Issue だけが初めから開き、1 回で答えられる
  await open("release", view);
  check(`${view} 見るものがある Issue だけが開いている`, (await opened()) === "unseen,changed", await opened());
  await app.locator("[data-kind=same] summary").click();
  await app.locator("[data-kind=unseen] summary").click();
  await app.locator("[data-kind=changed] .shot").first().click();
  await press("← 承認資料へ戻る");
  check(`${view} 戻っても、開け閉めが残る`, (await opened()) === "changed,same", await opened());
  await press("承認");
  check(`${view} 1 回の承認で終わる`, (await text()).includes("「2.4.0 のリリース」への回答を送信しました"));
  await open("release-none", view);
  check(`${view} 見るものが無いことが分かる`, (await opened()) === "" && (await text()).includes("確認する設計はありません"));
  await open("release-old", view);
  check(`${view} 前の版の NDF でも答えられる`, (await text()).includes("対応していません") && (await app.getByRole("button", { name: "承認", exact: true }).count()) === 1);
  for (const scene of ["offline", "owner"]) {
    await open(scene, view);
    check(`${view} ${scene} では答えるボタンを出さない`, (await app.locator("[data-send]").count()) === 0);
  }

  // 4. 進捗の「CI・マージ」から、設計の承認を開ける
  await open("progress", view);
  const card = app.locator("[data-card=ci_merge]");
  check(`${view} 設計承認待ちが CI・マージに出る`, (await card.innerText()).includes("設計承認待ち") && (await text()).includes("実行中 1 / 3"));
  await card.locator("[data-go=design]").click();
  check(`${view} 進捗から設計の承認が開く`, (await text()).includes("この設計で実装を始めてよいか"));
}
await browser.close();
console.log("OK", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
