// 共有文書のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/documents/index.html
// ページの写しは shots/ に書く（Git には入れない）。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const SHOTS = fileURLToPath(new URL("shots/", import.meta.url));
const base = process.argv[2];

const browser = await chromium.launch();
const page = await browser.newPage();
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = async (query, hash = "") => {
  await page.goto("about:blank");
  await page.goto(`${base}?${query}${hash}`);
};
const has = async (label, selector, word) => {
  const found = await page.locator(selector).innerText();
  check(label, found.includes(word), `| ${word} | ${found.slice(0, 200)}`);
};

// 1. どの幅・配色・状態でも、横にはみ出さない
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const state of ["ok", "empty", "unset", "open"]) {
      for (const hash of ["#list", "#doc/compare", "#doc/gone", "#chat", "#chat2", "#setting"]) {
        await open(`state=${state}&color=${color}`, hash);
        const over = await page.evaluate(() => [...document.querySelectorAll("body *")]
          .filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
          .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`));
        if (over.length) check(`はみ出し ${width} ${color} ${state} ${hash}`, false, over.slice(0, 3).join(" / "));
        await page.screenshot({ path: `${SHOTS}${width}-${color}-${state}${hash.replace(/[#/]/g, "-")}.webp` });
      }
    }
  }
}
check("3 つの幅・2 つの配色・4 つの状態で横にはみ出さない", failed === 0);

// 2. 会話の URL から開き、押したときだけ動かす
await open("state=ok", "#chat");
await page.click("main a");
await has("会話の URL から文書が開く", "main h1", "検索の画面の 2 案");
const still = page.frameLocator(".frame");
await still.locator("#a").click();
check("押すまでは動かない", (await still.locator("#out").innerText()).includes("ボタンを押すと"));
await page.click("[data-live]");
const live = page.frameLocator(".frame.live").frameLocator("iframe");
await live.locator("#b").click();
check("「動かす」を押すと動く", (await live.locator("#out").innerText()).includes("案 B"));
await has("動いていることを枠の外に出す", "#running", "動いています");
await page.screenshot({ path: `${SHOTS}live.webp` });

// 3. 前の版・ソース・検索・古い文書
await page.selectOption("#version", "1");
await has("前の版だと分かる", "main", "前の版を読んでいます");
check("版を替えると止まる", await page.locator("#running").count() === 0);
await page.click("[data-latest]");
await page.click("[data-code]");
await has("ソースを読める", "main pre", "<!doctype html>");
check("古い文書は畳んである", !(await page.locator("details").getAttribute("open")) && !(await page.locator("details a").isVisible()));
await page.fill("#q", "料金");
await has("古い文書も検索に出る", "#results", "料金の画面の流れの図");

// 4. 置き場
await open("state=unset", "#chat");
await has("置き場が無ければ出さない", "main", "まだ出していません");
await page.click("main a");
check("公開のリポジトリは選べない", await page.locator("[value='example/web-app']").isDisabled());
await has("GitHub で読める人の数が出る", "#place", "6 人が読めます");
await open("state=open", "#doc/report");
await has("非公開でなくなったら、一番上に出す", "main > :first-child", "新しい文書を出せません");

// 5. スマートフォンは、一覧か本文の片方だけを出す
await page.setViewportSize({ width: 360, height: 740 });
await open("state=ok", "#list");
check("360: 一覧だけ", await page.locator("aside").isVisible() && !(await page.locator("main").isVisible()));
await page.click("aside .list a");
await page.locator(".frame").waitFor();
check("360: 本文だけ", !(await page.locator("aside").isVisible()) && await page.locator(".frame").isVisible());
await page.click(".back");
await page.locator("aside").waitFor();
check("360: 一覧へ戻れる", !(await page.locator("main").isVisible()));

console.log("NG", failed, "errors", errors);
await browser.close();
process.exit(failed || errors.length ? 1 : 0);
