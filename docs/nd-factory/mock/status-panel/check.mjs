// 「ステータス」パネルのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/status-panel/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["normal", "ab", "partial", "offline", "first", "loading", "outdated", "none"];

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

// 1. どの幅・配色・場面でも、横にはみ出さず、押せる部品が 44 px 以上ある
await Promise.all([[360, 740], [390, 844], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const scene of SCENES) for (const open of ["", "1"]) {
    await page.goto(`${base}?bare&color=${color}&scene=${scene}&open=${open}`);
    const bad = await page.evaluate(() => [...document.querySelectorAll(".frame *")]
      .filter((el) => {
        const { right, width: w, height: h } = el.getBoundingClientRect();
        return right > document.documentElement.clientWidth + 1 || (w > 0 && el.matches("button, summary") && (w < 44 || h < 44));
      })
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    check(`${width} ${color} ${scene} ${open}`, bad.length === 0, bad.join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${scene}${open === "" ? "" : "-open"}-${width}-${color}.webp`, fullPage: true });
  }
}));

const page = await newPage(1280, 800);
const count = async (scene, selector) => {
  await page.goto(`${base}?scene=${scene}`);
  return page.locator(selector).count();
};

// 2. 1 台に 1 枚のカードで、PC 全体とコンテナごとが分かれ、コンテナごとは初めは閉じている
check("カードは PC の数だけ", (await count("normal", "[data-pc]")) === 2);
check("分類が 3 つに分かれる", (await count("normal", '[data-pc="MacBook Pro"] [data-part]')) === 3);
check("コンテナごとは初めは閉じている", (await count("normal", "details[open]")) === 0);
// 3. A/B テストの状況は、期間中だけ出る
check("期間の外では出ない", (await count("normal", "[data-ab]")) === 0);
check("期間中は出る", (await count("ab", "[data-ab]")) === 2);
// 4. 古い印・測れなかったもの・まだ受け取っていない PC が、値と見分けられる
check("古い印はオフラインの PC だけ", (await count("offline", "[data-old]")) === 1 && (await count("normal", "[data-old]")) === 0);
check("測れなかったものを 0 と書かない", (await count("partial", "[data-unread]")) === 3);
check("受け取っていない PC に数値を出さない", (await count("first", '[data-pc="MacBook Pro"] .tile')) === 0);

await browser.close();
console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed + errors.length, "errors", errors);
process.exitCode = failed === 0 && errors.length === 0 ? 0 : 1;
