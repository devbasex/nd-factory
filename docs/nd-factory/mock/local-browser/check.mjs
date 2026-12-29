// 手元の Chrome のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/local-browser/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;

const browser = await chromium.launch();
const errors = [];
const page = await browser.newPage();
page.setDefaultTimeout(5000);
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = async (query) => {
  await page.goto(`${base}?${query}`);
  await page.locator("#main > *").first().waitFor();
};
const press = (name) => page.getByRole("button", { name, exact: true }).first().click();
const text = () => page.locator("#main").innerText();
const bar = page.getByRole("status");

// 1. どの幅・配色・場面でも、横にはみ出さない
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const scene of ["first", "pick", "saved", "on", "lost", "settings", "admin"]) {
      for (const dev of ["off", "on"]) {
        await open(`scene=${scene}&dev=${dev}&color=${color}`);
        const over = await page.evaluate(() => {
          const wide = document.documentElement.clientWidth;
          return [...document.querySelectorAll("body *")].filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > wide + 1).map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
        });
        check(`はみ出さない ${width} ${color} ${scene} ${dev}`, over.length === 0, over.slice(0, 3).join(" / "));
        if (shots) await page.screenshot({ path: `${shots}/${width}-${color}-${scene}-${dev}.webp`, fullPage: true });
      }
    }
  }
}

// 2. 初めてのとき、拡張機能を入れる案内からつながるまで進む
await open("scene=first");
await press("Chrome ウェブストアを開く");
await press("範囲を選ぶ");
await page.getByRole("checkbox", { name: /Acme の資料/ }).check();
await press("許可してつなぐ");
check("初めての接続が、範囲を選んで終わりまで進む", (await bar.innerText()).includes("docs.example.com") && (await bar.innerText()).includes("タブ 2"));
await open("scene=first");
await press("拡張機能を使わずにつなぐ");
check("拡張機能を使わない道がある", (await text()).includes("会話で順に案内します"));

// 3. nd-factory と GitHub のタブは、開発者モードのほかでは選べない
for (const dev of ["off", "on"]) {
  await open(`scene=pick&dev=${dev}`);
  const locked = await page.locator("input[value=nd]:disabled, input[value=github]:disabled").count();
  check(`開発者モード ${dev}: nd-factory と GitHub のタブ`, locked === (dev === "off" ? 2 : 0) && (await text()).includes("開発者モード") === (dev === "on"));
}

// 4. 保存した Chrome は 1 回でつながり、1 回で切れる
await open("scene=saved");
check("フロントが開いていない PC は選べない", await page.getByRole("button", { name: "つなぐ", exact: true }).nth(1).isDisabled());
await press("つなぐ");
check("1 回でつながり、印が出る", (await bar.innerText()).includes("AI が Chrome を操作できます"));
await press("自分で操作する");
check("自分で操作する間は、AI の操作を止める", (await bar.innerText()).includes("AI の操作を止めています"));
await press("切断");
check("1 回で切れ、印もカードもトーストも残らない", (await bar.count()) === 0 && (await page.locator(".card, .toast").count()) === 0);
await open("scene=lost");
check("途中で切れたら、カードでなくトーストを出す", (await page.locator(".toast").innerText()).includes("接続が切れました") && (await page.locator(".card").count()) === 0);
await press("再接続");
check("1 回でつなぎ直せる", (await bar.count()) === 1 && (await page.locator(".toast").count()) === 0);
await open("scene=lost");
await press("閉じる");
check("トーストは「×」で消える", (await page.locator(".toast").count()) === 0);
await open("scene=lost");
await page.locator(".toast").waitFor({ state: "detached", timeout: 10_000 });
check("トーストは自動で消える", (await bar.count()) === 0);
await open("scene=on&dev=on");
check("つないでいる間の印に、開発者モードと出す", (await bar.innerText()).includes("開発者モード"));
await press("切断");
check("開発者モードの接続を切ると、取り出された token への備えを出す", (await page.locator(".toast").innerText()).includes("サインアウトしてください"));
await press("閉じる");
check("開発者モードの案内は「×」で消える", (await page.locator(".toast").count()) === 0);

// 5. 設定の一覧と、SaaS 管理の切り替え
await open("scene=settings");
await press("macOS の Chrome を削除");
await press("Windows の Chrome を削除");
check("保存した Chrome を、確認なしで削除できる", (await text()).includes("登録した Chrome はありません"));
await open("scene=admin");
await page.getByRole("switch", { name: "nd-factory の開発者モード" }).click();
check("開発者モードの切り替えがすぐ効き、監査ログに並ぶ", (await page.getByRole("switch", { name: "nd-factory の開発者モード" }).getAttribute("aria-checked")) === "true" && (await text()).includes("Off → On"));

await browser.close();
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
