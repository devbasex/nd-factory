// 「スマートフォンで確かめる」のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/mfa-phone/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
// 設計書に載せる写し。場面と幅の組
const KEPT = { pc: ["choose", "wait", "denied", "mismatch", "expired", "limited", "prepare"], phone: ["notice", "enter", "again", "answered", "wrong", "refused", "ended", "error", "cut"] };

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
const open = (scene, color = "light") => page.goto(`${base}?scene=${scene}&color=${color}`);
const text = () => page.locator("#main").innerText();
const has = async (label, word) => check(label, (await text()).includes(word), word);
const lacks = async (label, word) => check(label, !(await text()).includes(word), word);
const press = (name) => page.locator("#main").getByRole("button", { name, exact: true }).first().click();

await open("choose");
const scenes = await page.locator("#scene option").evaluateAll((options) => options.map(({ value }) => value));

// 1. どの幅・配色・場面でも、はみ出さず、押せる部品が 44 px 以上ある
for (const [name, width, height] of [["small", 360, 740], ["phone", 390, 844], ["tablet", 768, 1024], ["pc", 1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const scene of scenes) {
      await open(scene, color);
      const found = await page.evaluate(() => {
        const wide = document.documentElement.clientWidth;
        const seen = [...document.querySelectorAll("#main *")].filter((el) => el.checkVisibility());
        const over = seen.filter((el) => el.getBoundingClientRect().right > wide + 1 || (el.matches("button, p, h1, h2") && el.scrollWidth > el.clientWidth + 1));
        const small = seen.filter((el) => el.matches("button") && (el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44));
        return [...over, ...small].map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
      });
      check(`はみ出さず押せる ${name} ${color} ${scene}`, found.length === 0, found.slice(0, 3).join(" / "));
      if (shots && color === "light" && KEPT[name]?.includes(scene)) {
        // 上端の帯は、実際のフロントに無いので写さない
        await page.addStyleTag({ content: ".mocknote { display: none !important }" });
        await page.screenshot({ path: `${shots}/issue-3514-${name}-${scene}.webp` });
      }
    }
  }
}

// 2. PC: 送って答えると、元の操作が進む。待つ間もほかの方法に替えられる
await open("choose");
await press("スマートフォンで確かめる");
await has("番号を出す", "47");
await lacks("答える前は値が出ない", "npm_EXAMPLE_ONLY");
await press("（モック）スマートフォンで答えた");
await has("答えると元の操作が進む", "npm_EXAMPLE_ONLY");
for (const [how, answer] of [["この PC のパスキー", "（モック）指紋で答えた"], ["認証アプリのコード", "（モック）コードで答えた"]]) {
  await open("wait");
  await press(how);
  await press(answer);
  await has(`待つ間に${how}へ替えられる`, "npm_EXAMPLE_ONLY");
}
await open("prepare");
check("準備が無い人には、送るボタンを出さない", (await page.getByRole("button", { name: "スマートフォンで確かめる", exact: true }).count()) === 0);

// 3. スマートフォン: 番号は出さず、2 桁目で確かめが始まる
await open("notice");
await lacks("通知に番号を出さない", "47");
await lacks("通知にシークレットの名前を出さない", "NPM_TOKEN");
await page.locator(".push").click();
await lacks("ページに番号を出さない", "47");
await lacks("ページにシークレットの名前を出さない", "NPM_TOKEN");
for (const fact of ["シークレットの値を表示", "Windows の Chrome", "今日 14:17"]) await has(`${fact}を出す`, fact);
await press("4");
await lacks("1 桁目では始めない", "指紋か顔で答えてください");
await press("7");
await has("2 桁目で始まる", "指紋か顔で答えてください");
await press("（モック）始まらなかった");
await press("指紋か顔で確かめる");
await press("（モック）指紋で答えた");
await has("1 回押しても答えられる", "確かめました");

// 4. 違う番号と、断ったとき。キーボードの数字でも入れられる
await open("enter");
await page.keyboard.type("46");
await press("（モック）指紋で答えた");
await has("違う番号は通らない", "番号が違いました");
await open("enter");
await press("身に覚えがない（断る）");
await has("断ると止まる", "PC の操作を止めました");

await browser.close();
console.log(failed || errors.length ? "NG" : "OK", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
