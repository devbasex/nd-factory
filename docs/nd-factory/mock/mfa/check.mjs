// 多要素認証と追加認証のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/mfa/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["confirm", "code", "wrong", "locked", "connected", "first", "app", "codes", "lost", "redo", "none", "ready", "moved", "alert", "loading", "error", "offline"];
// 設計書に載せる写し。場面と幅の組
const KEPT = { pc: ["confirm", "first", "app", "ready", "lost"], phone: ["confirm", "code", "locked", "connected", "first", "app", "codes", "ready", "none", "lost", "moved"] };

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
const dialogs = () => page.getByRole("dialog").count();

// 1. どの幅・配色・場面でも、はみ出さず、押せる部品が 44 px 以上ある
for (const [name, width, height] of [["small", 360, 740], ["phone", 390, 844], ["tablet", 768, 1024], ["pc", 1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const scene of SCENES) {
      await open(scene, color);
      const found = await page.evaluate(() => {
        const wide = document.documentElement.clientWidth;
        const seen = [...document.querySelectorAll("#main *")].filter((el) => el.checkVisibility());
        const over = seen.filter((el) => el.getBoundingClientRect().right > wide + 1 || (el.matches("button, p, h1, h2, li") && el.scrollWidth > el.clientWidth + 1));
        const small = seen.filter((el) => el.matches("button, input") && (el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44));
        return [...over, ...small].map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
      });
      check(`はみ出さず押せる ${name} ${color} ${scene}`, found.length === 0, found.slice(0, 3).join(" / "));
      if (shots && color === "light" && KEPT[name]?.includes(scene)) {
        // 上端の帯は、実際のフロントに無いので写さない
        await page.addStyleTag({ content: ".mocknote { display: none !important }" });
        await page.screenshot({ path: `${shots}/issue-3499-${name}-${scene}.webp` });
      }
    }
  }
}

// 2. 1 回確かめると、同じブラウザーでは続けて求めない
await open("confirm");
await lacks("確かめる前は値が出ない", "npm_EXAMPLE_ONLY");
await press("（モック）指紋で答えた");
await has("確かめると元の操作が進む", "npm_EXAMPLE_ONLY");
await press("隠す");
await press("値を表示");
check("2 回目は求めない", (await dialogs()) === 0);
await has("2 回目も値が出る", "npm_EXAMPLE_ONLY");

// 3. コードの間違いと、続けての失敗
await open("code");
for (let n = 1; n <= 5; n += 1) {
  await page.locator("#otp").fill("000000");
  await press("確かめる");
  if (n === 1) await has("違うコードを伝える", "コードが違います");
}
await has("5 回で止める", "14:32 まで受け付けません");
await press("パスキーを使う");
await press("（モック）指紋で答えた");
await has("止めた後もパスキーは通る", "npm_EXAMPLE_ONLY");

// 4. 手段が無い人は、その場で登録して続けられる
for (const how of ["パスキーを登録する", "認証アプリを使う"]) {
  await open("first");
  await press(how);
  if (how === "認証アプリを使う") await press("登録する");
  await lacks(`${how}: 控えのコードの前は値が出ない`, "npm_EXAMPLE_ONLY");
  check(`${how}: 保存するまで続けられない`, await page.getByRole("button", { name: "続ける", exact: true }).isDisabled());
  await press("コピー");
  await press("続ける");
  await has(`${how}: 元の操作が進む`, "npm_EXAMPLE_ONLY");
}

// 5. 手段を失ったときは、控えのコードだけでは値が出ず、登録し直すと進む
await open("confirm");
await press("どの手段も使えない");
await press("次へ");
await lacks("控えのコードだけでは値が出ない", "npm_EXAMPLE_ONLY");
await has("前の手段が使えなくなると伝える", "前の手段はすべて使えなくなります");
await press("キャンセル");
await lacks("途中でやめても値が出ない", "npm_EXAMPLE_ONLY");
await open("lost");
await press("次へ");
await press("パスキーを登録する");
await press("コピー");
await press("続ける");
await has("登録し直すと進む", "npm_EXAMPLE_ONLY");

// 6. 設定の追加・削除は確かめてから。削除に確認のダイアログを重ねない
await open("ready");
await press("削除");
await has("削除の前に確かめる", "手段を削除する前に");
await press("（モック）指紋で答えた");
await has("削除した", "「Mac の Chrome」を削除しました");
check("削除の後にダイアログが無い", (await dialogs()) === 0);
await open("moved");
await press("パスキーを追加");
check("前の URL のパスキーを、確かめる手段に出さない", (await page.getByRole("button", { name: "パスキーを使う", exact: true }).count()) === 0);
await open("offline");
check("オフラインでは追加できない", await page.getByRole("button", { name: "パスキーを追加", exact: true }).isDisabled());
await open("connected");
check("AI が使っている間は、確かめる欄を出さない", (await page.getByRole("button", { name: "（モック）指紋で答えた", exact: true }).count()) === 0);

await browser.close();
console.log(failed || errors.length ? "NG" : "OK", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
