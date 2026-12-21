// エディターのパネルのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/editor/index.html
// 写しは shots/ に書く（Git には入れない）。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process, getComputedStyle */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const SHOTS = fileURLToPath(new URL("shots/", import.meta.url));
const base = process.argv[2];
mkdirSync(SHOTS, { recursive: true });
const SCENES = ["edit", "search", "conflict", "diff", "readonly", "stopped"];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};

// 1. どの幅・配色・場面でも、モックの枠から横にはみ出さず、スマートフォンでは押す所が 44 px 以上ある
for (const view of ["pc", "phone"]) {
  for (const color of ["light", "dark"]) {
    for (const scene of SCENES) {
      await page.goto(`${base}?view=${view}&color=${color}&scene=${scene}`);
      const over = await page.evaluate(() => {
        const screen = document.getElementById("screen").getBoundingClientRect();
        return [...document.querySelectorAll("#screen *")].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && getComputedStyle(el).display !== "none" && (box.right > screen.right + 1 || box.left < screen.left - 1) && !el.closest(".code, .ftabs");
        }).map((el) => el.className || el.tagName).slice(0, 5);
      });
      check(`${view} ${color} ${scene} はみ出さない`, over.length === 0, over.join(","));
      if (view === "phone") {
        const small = await page.evaluate(() => [...document.querySelectorAll("#screen button")].filter((b) => b.offsetParent !== null && b.getBoundingClientRect().height < 44).map((b) => b.textContent).slice(0, 5));
        check(`${view} ${color} ${scene} 押す所が 44 px 以上`, small.length === 0, small.join(","));
      }
      await page.screenshot({ path: `${SHOTS}${view}-${color}-${scene}.png`, fullPage: true });
    }
  }
}

// 2. 会話のファイルの名前から、その行を開く。編集すると未保存の印が付き、保存で消える
await page.goto(`${base}?view=pc&scene=edit`);
await page.click('.msg a[data-open="apps/web/test/login.test.ts"]');
check("会話のリンクでファイルを開く", (await page.locator(".edstatus").innerText()).includes("apps/web/test/login.test.ts"));
await page.click("#code");
await page.keyboard.type("x");
check("編集で未保存の印が付く", (await page.locator(".ftabs").innerText()).includes("●"));
await page.keyboard.press("Control+s");
check("保存で印が消える", !(await page.locator(".ftabs").innerText()).includes("●"));

// 3. AI が変えたとき、差分を見て選べる
await page.goto(`${base}?view=pc&scene=conflict`);
await page.click('[data-act="diff"]');
check("差分を開く", await page.locator(".diff").isVisible());

// 4. 読むだけの間は編集できない
await page.goto(`${base}?view=phone&scene=readonly`);
check("読むだけ", (await page.locator("#code").getAttribute("contenteditable")) === "false");

// 5. スマートフォン: アイコンの列を出さず、下端の帯の「作業場所」でツリーを出し、ファイルを押すと本文へ移る
await page.goto(`${base}?view=phone&scene=edit`);
check("スマートフォンでアイコンの列を出さない", !(await page.locator("#abar").isVisible()));
await page.click('.bottom [data-act="ws"]');
check("スマートフォンでファイルの一覧を出す", (await page.locator(".tree").isVisible()) && !(await page.locator("#ed").isVisible()));
await page.click('.tree [data-open="README.md"]');
check("一覧から開くと本文へ戻る", await page.locator("#code").isVisible());

// 6. #1589 のパネルの配置と同じ見出し: 組のタブに「エディター: セッションの名前」、「⋯」で最大化して戻す
await page.goto(`${base}?view=pc&scene=edit`);
check("タブの題がエディター: セッションの名前", (await page.locator('[role=tab][aria-selected=true][data-tab="editor"]').innerText()).includes("エディター: sample-app"));
await page.click("#gmenu");
await page.click("#maxop");
check("最大化で会話を隠す", !(await page.locator(".chead").isVisible()));
await page.dblclick('[data-tab="editor"]');
check("ダブルクリックで元の大きさに戻す", await page.locator(".chead").isVisible());
await page.click('[data-tab="progress"]');
check("同じ組の進捗のタブへ移る", (await page.locator("#progress").isVisible()) && !(await page.locator("#ed").isVisible()));

// 8. #1679: ツリーと検索はエディターのパネルの外のサイドバーに置き、アイコンで切り替えて畳む
await page.goto(`${base}?view=pc&scene=edit`);
check("エディターのパネルにツリーと検索の欄が無い", (await page.locator("#ed .tree, #ed .results, #ed .find").count()) === 0);
check("サイドバーに作業場所のツリー", (await page.locator("#side .tree").isVisible()) && (await page.locator("#sidetitle").innerText()) === "作業場所: sample-app");
await page.click('#abar [data-ab="search"]');
check("アイコンで検索に替わる", (await page.locator("#side .results").isVisible()) && (await page.locator('#abar [data-ab="search"]').getAttribute("aria-pressed")) === "true");
await page.click('#side .results li[data-open="apps/web/test/login.test.ts"]');
check("検索の結果の行でエディターに開く", (await page.locator(".edstatus").innerText()).includes("apps/web/test/login.test.ts"));
await page.click('#abar [data-ab="search"]');
check("今の中身のアイコンで畳む", !(await page.locator("#side").isVisible()) && (await page.locator('#abar [data-ab="search"]').getAttribute("aria-pressed")) === "false");
await page.click('#abar [data-ab="ws"]');
check("ほかのアイコンで開く", await page.locator("#side .tree").isVisible());
await page.click("#code");
await page.keyboard.press("Control+p");
check("エディターの Ctrl+P で検索の名前の欄へ移る", (await page.evaluate(() => document.activeElement?.id)) === "qname");
check("どのアイコンにも名前とツールチップがある", await page.evaluate(() => [...document.querySelectorAll("#abar button")].every((b) => b.getAttribute("aria-label") && b.title)));

// 7. スマートフォンでは 1 つずつ出し、題に「エディター: セッションの名前」、下端に一覧を置く
await page.goto(`${base}?view=phone&scene=edit`);
check("スマートフォンの題", (await page.locator(".single > .title").innerText()).includes("エディター: sample-app"));
check("スマートフォンの下端の一覧", await page.locator(".bottom").isVisible());

console.log(`NG ${failed} errors ${JSON.stringify(errors)}`);
await browser.close();
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
