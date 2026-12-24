// 音声入力のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/voice-input/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const STATES = ["idle", "draft", "unsupported", "denied", "offline"];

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
const open = async (query) => {
  await page.goto("about:blank");
  await page.goto(`${base}?${query}`);
};
const box = () => page.locator("#text").inputValue();
const line = () => page.locator("#line").innerText();
const button = (name) => page.getByRole("button", { name, exact: true });
const sent = () => page.locator(".me").allInnerTexts();
const overflow = async (label) => {
  const over = await page.evaluate(() => {
    const wide = document.documentElement.clientWidth;
    return [...document.querySelectorAll("body *")]
      .filter((el) => el.checkVisibility() && !el.closest(".tools") && el.getBoundingClientRect().right > wide + 1)
      .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`);
  });
  check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
  if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png` });
};

// 1. どの幅・配色・状態でも、横にはみ出さない。録音中も
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const state of STATES) {
      await open(`state=${state}&color=${color}&view=${width < 640 ? "phone" : "pc"}`);
      await overflow(`${width} ${color} ${state}`);
    }
    await open(`color=${color}`);
    await button("音声入力を始める").click();
    await page.waitForTimeout(800);
    await overflow(`${width} ${color} recording`);
  }
}

// 2. 話して入れ、直してから送る。自動では送らない
await page.setViewportSize({ width: 390, height: 800 });
await open("state=draft");
await button("音声入力を始める").click();
check("録音中だと分かる", (await line()).includes("録音中"), await line());
check("送り先を出す", (await line()).includes("ブラウザーの音声認識へ送られます"), await line());
await page.waitForTimeout(2500);
check("話しても送らない", (await sent()).length === 0);
await button("入力する").click();
check("書きかけの後ろに入る", (await box()).startsWith("テストの名前は README"), await box());
await page.locator("#text").press("End");
await page.locator("#text").pressSequentially("。");
await page.locator("#text").press("Enter");
const after = await sent();
check("直してから送れる", after.length === 1 && after[0].endsWith("。"), after.join(" / "));

// 3. 取り消すと、録音の前の文へ戻る。Esc でも取り消せる
await open("state=draft");
await button("音声入力を始める").click();
await page.waitForTimeout(1000);
await button("取り消す").click();
check("取り消すと戻る", (await box()) === "テストの名前は ", await box());
await page.locator("#text").focus();
await page.keyboard.press("Tab");
await page.keyboard.press("Enter");
await page.waitForTimeout(1000);
await page.keyboard.press("Escape");
check("キーボードで始めて Esc で取り消せる", (await box()) === "テストの名前は ", await box());

// 4. 使えないときは理由を出し、文字の入力はそのまま使える
for (const [state, word] of [["unsupported", "対応していません"], ["denied", "許可されていません"]]) {
  await open(`state=${state}`);
  await button("音声入力を始める").click();
  check(`理由を出す ${state}`, (await line()).includes(word), await line());
  await page.locator("#text").fill("手で書いた文");
  await page.locator("#text").press("Enter");
  check(`文字で送れる ${state}`, (await sent()).length === 1);
}

console.log(failed === 0 ? "OK" : "NG", failed, "errors", errors);
await browser.close();
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
