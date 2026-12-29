// エディターのファイルのタブとメニューのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/editor-tabs/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, navigator, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["two", "same", "many", "split", "close", "file", "edit", "search", "working", "conflict", "rename", "old", "tree"];

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = (scene, view = "pc") => page.goto(`${base}?scene=${scene}&view=${view}`);
const titles = (pane = "main") => page.locator(`[data-pane=${pane}] [data-tab] .t`).allInnerTexts();
const tab = (name) => page.locator("[data-tab]").filter({ hasText: name });
const area = page.locator(".host textarea");
const menu = async (group, item) => {
  await page.click(`[data-menu=${group}]`);
  await page.locator("#menu button", { hasText: item }).click();
};

// 1. どの幅・配色・場面でも、枠から横にはみ出さず、タブの段は 1 つで、390 px では押す所が 44 px 以上ある
for (const view of ["pc", "phone"]) for (const color of ["light", "dark"]) for (const scene of SCENES) {
  await page.setViewportSize(view === "pc" ? { width: 1280, height: 900 } : { width: 390, height: 900 });
  await page.goto(`${base}?scene=${scene}&view=${view}&color=${color}`);
  const found = await page.evaluate((phone) => {
    const frame = document.getElementById("screen").getBoundingClientRect();
    const shown = [...document.querySelectorAll("#screen *")].filter((el) => el.checkVisibility());
    return {
      over: shown.filter((el) => !el.closest(".tablist") && (el.getBoundingClientRect().right > frame.right + 1 || el.getBoundingClientRect().left < frame.left - 1)).map((el) => el.className),
      rows: Math.max(0, ...[...document.querySelectorAll("[data-pane]")].map((pane) => pane.querySelectorAll("[role=tablist]").length)),
      small: phone ? shown.filter((el) => el.tagName === "BUTTON" && el.getBoundingClientRect().height < 44).map((el) => el.textContent) : [],
    };
  }, view === "phone");
  const label = `${view} ${color} ${scene}`;
  check(`${label} はみ出さない・タブの段が 1 つ・押せる大きさ`, found.over.length === 0 && found.rows === (view === "pc" ? 1 : 0) && found.small.length === 0, JSON.stringify(found));
  if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp` });
}
await page.setViewportSize({ width: 1280, height: 900 });

// 2. タブ: 2 つのファイルが会話と同じ列に並び、変更の無いものは聞かずに閉じ、あるものは聞く
await open("two");
check("2 つのファイルのタブが並ぶ", (await titles()).join() === "login.tsx,README.md");
await tab("README.md").locator(".x").click();
check("変更の無いタブは聞かずに閉じる", (await titles()).join() === "login.tsx" && (await page.locator("[role=dialog]").count()) === 0);
await tab("login.tsx").locator(".x").click();
check("変更のあるタブは 3 つから選ばせる", (await page.locator("[role=dialog] button").allInnerTexts()).join() === "やめる,保存せずに閉じる,保存して閉じる");
await page.click("[data-act=cancel]");
check("やめると残る", (await area.inputValue()).includes("login.title"));
await tab("login.tsx").locator("[role=tab]").focus();
await page.keyboard.press("Delete");
await page.click("[data-act=saveclose]");
check("保存して閉じる", (await titles()).length === 0);

// 3. プレビュー: 次のファイルと入れ替わり、編集で固定する
await open("two");
await page.click('[data-open="apps/web/src/i18n.ts"]');
check("プレビューのタブは入れ替わる", (await titles()).join() === "login.tsx,i18n.ts");
await area.press("End");
await page.keyboard.type("x");
await page.click('[data-open="README.md"]');
check("編集したタブは残る", (await titles()).join() === "login.tsx,i18n.ts,README.md");

// 4. 同じ名前の見分け
await open("same");
check("フォルダー・作業場所・セッションの名前で見分ける", (await page.locator("[data-tab] .where").allInnerTexts()).join("|") === "web/src · sample-app|api/src · メイン · sample-app|api/src · #42 · sample-app|docs-site", (await page.locator("[data-tab] .where").allInnerTexts()).join("|"));

// 5. メニュー: 保存・元に戻す・やり直す・すべて選択・切り取り・コピー・貼り付け・検索
await open("two");
await menu("file", "保存");
check("保存で印が消える", (await page.locator(".mark").count()) === 0);
const before = await area.inputValue();
await area.press("Control+End");
await page.keyboard.type("abc");
await menu("edit", "元に戻す");
check("元に戻す", (await area.inputValue()) === `${before}ab`);
await menu("edit", "やり直す");
check("やり直す", (await area.inputValue()) === `${before}abc`);
await menu("edit", "すべて選択");
await menu("edit", "切り取り");
check("すべて選択と切り取り", (await area.inputValue()) === "");
await menu("edit", "貼り付け");
await page.waitForFunction((text) => document.querySelector(".host textarea").value === text, `${before}abc`);
await menu("edit", "すべて選択");
await menu("edit", "コピー");
check("貼り付けとコピー", (await page.evaluate(() => navigator.clipboard.readText())) === `${before}abc`);
await menu("search", "ファイルの中");
await page.fill("#q", "abc");
await page.fill("#r", "xyz");
await page.click("[data-act=replace]");
check("ファイルの中の検索と置換", (await area.inputValue()) === `${before}xyz`);
await menu("search", "リポジトリ");
check("リポジトリの検索の欄へ移る", (await page.evaluate(() => document.activeElement?.id)) === "qname");

// 6. 使えないもの: 理由を出し、押しても何も起きない
await open("working");
check("AI の作業中は、保存と名前の変更を押せない", (await page.locator("#menu [aria-disabled=true]").allInnerTexts()).join().replace(/\s+/g, "") === "保存CtrlS,名前の変更F2");
check("理由は 1 回だけ出す", (await page.locator("#menu .why").count()) === 1);
await open("old");
check("前の版の nd ランタイムでは、名前の変更に更新の理由を出す", (await page.locator("#why-rename").innerText()).includes("更新"));

// 7. 名前の変更: 同じ名前とフォルダーを断り、書きかけを残してツリーとタブの名前が替わる
await open("rename");
check("同じ名前を断る", (await page.locator(".err").innerText()).includes("同じ名前"));
for (const name of ["../x.ts", ".git"]) {
  await page.fill("#newname", name);
  await page.keyboard.press("Enter");
  check(`${name} を断る`, (await page.locator(".err").innerText()).includes("使えません"));
}
await page.fill("#newname", "signin.tsx");
await page.keyboard.press("Enter");
check("ツリーとタブの名前が替わり、書きかけは残る", (await titles())[0] === "signin.tsx" && (await page.locator('[data-open="apps/web/src/signin.tsx"]').count()) === 1 && (await area.inputValue()).includes("login.title") && (await page.locator(".tab .mark").count()) === 1);

// 8. 別のペインへ動かしても書きかけが残り、次のファイルもそこに開く。狭いペインでは「⋯ メニュー」にまとめる
await open("two");
await page.click("[data-pane=main] [data-menu=pane]");
await page.locator("#menu [data-act=move]").click();
check("サブペインへ動かしても書きかけが残る", (await titles("sub")).join() === "login.tsx" && (await page.locator("[data-pane=sub] textarea").inputValue()).includes("login.title"));
await page.click('[data-open="apps/web/src/i18n.ts"]');
check("次のファイルも動かした先に開く", (await titles("sub")).join() === "login.tsx,i18n.ts");
await page.click("[data-pane=sub] [data-menu=all]");
check("狭いペインは 1 つのメニューに 12 項目", (await page.locator("#menu button").count()) === 12);

// 9. 390 px: 題でファイルを替え、「⋯」から閉じ、最後を閉じるとリポジトリへ戻る
await page.setViewportSize({ width: 390, height: 900 });
await open("two", "phone");
await page.click("[data-menu=files]");
await page.locator("#menu button", { hasText: "README.md" }).click();
check("題からファイルを替える", (await page.locator(".switch").innerText()).includes("README.md"));
await menu("all", "閉じる");
await menu("all", "閉じる");
check("390 px でも閉じる前に聞く", await page.locator("[role=dialog]").isVisible());
await page.click("[data-act=discard]");
check("最後のファイルを閉じるとリポジトリへ戻る", (await page.locator(".place").innerText()).includes("リポジトリ"));

console.log(`${failed === 0 ? "OK" : "NG"} ${failed} errors ${JSON.stringify(errors)}`);
await browser.close();
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
