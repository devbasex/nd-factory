// SaaS 管理のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/feature-toggles/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;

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
const status = () => page.locator("#message").innerText();
const overflow = async (label) => {
  const over = await page.evaluate(() => {
    const wide = document.documentElement.clientWidth;
    return [...document.querySelectorAll("body *")]
      .filter((el) => el.checkVisibility() && !el.closest(".tools") && !el.closest("nav.areas") && el.getBoundingClientRect().right > wide + 1)
      .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`);
  });
  check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
  if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png`, fullPage: true });
};

// 1. どの幅・配色・項目でも、横にはみ出さない
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const item of ["flags", "owners", "history"]) {
      await open(`item=${item}&color=${color}&view=${width < 640 ? "phone" : "pc"}`);
      await overflow(`${width} ${color} ${item}`);
    }
  }
}

// 2. SaaS オーナーでない人には、区分を出さない
await page.setViewportSize({ width: 1280, height: 800 });
await open("role=member");
check("SaaS オーナーでない人に区分が無い", (await page.locator("nav.areas").innerText()).includes("SaaS 管理") === false);

// 3. 全体の切り替えは、確認を出さずにすぐ変わり、記録に残る
await open("item=flags");
let dialogs = 0;
page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
const push = page.getByRole("switch", { name: "Web Push の通知を送る（全体）" });
check("初めは On", (await push.getAttribute("aria-checked")) === "true");
await push.click();
check("押すとすぐ Off", (await push.getAttribute("aria-checked")) === "false");
check("確認を出さない", dialogs === 0);
check("運用のトグルに取り消せないことを書く", (await page.locator('[data-flag="notice.web_push"] .warn').count()) === 1);
check("環境の種類を出す", (await page.locator(".kind").innerText()).includes("開発"));

// 4. 利用者を指して足し、当たらなければ理由を出す
await page.locator('[data-flag="notice.slack"]').getByRole("button", { name: "利用者ごとの設定" }).click();
await page.locator("#who1").fill("nobody@example.com");
await page.locator("#who1").press("Enter");
check("当たらなければ理由", (await status()).includes("見つかりません"), await status());
await page.locator("#who1").fill("alice@example.com");
await page.locator("#who1").press("Enter");
check("メールアドレスで足せる", (await page.locator('[data-flag="notice.slack"] .list').innerText()).includes("Alice: On"));

// 5. SaaS オーナーを外す。最後の 1 人は外せない
await page.getByRole("button", { name: "SaaS オーナー", exact: true }).click();
await page.locator('[data-remove="usr_bob"]').click();
await page.locator('[data-remove="usr_me"]').click();
check("最後の 1 人は外せない", (await status()).includes("最後の SaaS オーナーは外せません"), await status());

// 6. 操作の記録に、した操作が並ぶ
await page.getByRole("button", { name: "操作の記録", exact: true }).click();
const records = await page.locator(".history").innerText();
check("記録に残る", records.includes("notice.web_push: 全体を Off にした") && records.includes("Bob を外した"), records);

console.log(failed === 0 ? "OK" : "NG", failed, "errors", errors);
await browser.close();
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
