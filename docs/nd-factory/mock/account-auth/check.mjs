// NDF の認証のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/account-auth/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const STATES = ["newpc", "first", "ready", "relogin", "away", "offline"];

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
const main = () => page.locator("#main").innerText();
const has = async (label, word) => {
  const found = await main();
  check(label, found.includes(word), `| ${word} | ${found.slice(0, 300)}`);
};
const press = (name) => page.getByRole("button", { name, exact: true }).first().click();
const overflow = async (label) => {
  const over = await page.evaluate(() => {
    const wide = document.documentElement.clientWidth;
    return [...document.querySelectorAll("body *")]
      .filter((el) => el.checkVisibility() && (el.getBoundingClientRect().right > wide + 1 || (el.matches("button, p, h1, h2, small") && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)))
      .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`);
  });
  check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
  if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png`, fullPage: true });
};

// 1. どの幅・配色・状態でも、横にはみ出さない
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const state of STATES) {
      for (const tab of ["account", "pc"]) {
        await open(`state=${state}&color=${color}`, `#${tab}`);
        await overflow(`${width} ${color} ${state} ${tab}`);
      }
    }
    await open(`state=newpc&color=${color}`);
    await press("5 件を続けて許可");
    await overflow(`${width} ${color} step`);
  }
}

// 2. 2 台目の PC: 1 回押すと、5 件を順に許可してそろう
await open("state=newpc");
await press("5 件を続けて許可");
for (const [i, name] of ["GitHub", "Claude アカウント main", "Claude アカウント sub", "Codex", "Kiro"].entries()) {
  await has(`${i + 1} 件目の番号`, `（${i + 1} / 5）`);
  check(`${i + 1} 件目は ${name}`, (await page.locator(".card h2").innerText()) === name);
  if (name === "GitHub") check("GitHub には「使わない」を出さない", !(await main()).includes("この PC では使わない"));
  await press("モックの操作: 許可した");
}
await has("5 件でそろう", "認証がそろいました");

// 3. 途中で閉じる・飛ばす・使わない・期限切れでも、残りから続く
await open("state=newpc");
await press("5 件を続けて許可");
await press("モックの操作: 期限が切れた");
await press("やり直す");
await press("モックの操作: 許可した");
await press("飛ばす");
await press("この PC では使わない");
await press("あとで続ける");
await has("飛ばした分は残り、使わない分は数えない", "3 件を続けて許可");
await press("3 件を続けて許可");
check("飛ばした認証から続く", (await page.locator(".card h2").innerText()) === "Claude アカウント main");

// 4. 1 台目の PC では、必須の 2 件だけを求め、Claude アカウントの名前を入力する
await open("state=first");
await press("2 件を続けて許可");
await press("モックの操作: 許可した");
await has("名前を入力する", "アカウントの名前");
await press("次へ");
await press("モックの操作: 許可した");
await has("2 件でそろう", "認証がそろいました");

// 5. 失効と削除は、その PC だけに効く
await open("state=relogin");
await has("失効した PC だけを直す", "ほかの PC はそのまま使えます");
await open("state=ready", "#pc");
await press("削除");
await press("削除");
await has("削除した認証だけが足りない", "1 件を続けて許可");
await press("アカウント");
await has("ほかの PC は変わらない", "5 件を設定済み");

// 6. 区分の名前は「アカウント」で、つながらない間は始められない
await has("区分の名前", "アカウント");
check("区分に「自分」を出さない", !(await page.locator(".tabs").innerText()).includes("自分"));
await open("state=away", "#pc");
check("PC がつながらない間は押せない", await page.getByRole("button", { name: "5 件を続けて許可" }).isDisabled());
await open("state=offline");
check("オフラインでは認証の操作を出さない", (await page.locator("#main button").count()) === 2);

await browser.close();
console.log("NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
