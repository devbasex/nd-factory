// Google アカウント連携のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/google-account/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const STATES = ["none", "ready", "relogin", "away", "offline"];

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
  if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp`, fullPage: true });
};

// 1. どの幅・配色・状態でも、横にはみ出さない。追加の 4 段も同じ
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const state of STATES) {
      for (const tab of ["account", "project"]) {
        await open(`state=${state}&color=${color}`, `#${tab}`);
        await overflow(`${width} ${color} ${state} ${tab}`);
      }
    }
    await open(`state=ready&color=${color}`, "#project");
    await page.getByLabel("使う", { exact: true }).last().check().catch(() => {});
    await overflow(`${width} ${color} project-services`);
    await open(`state=none&color=${color}`);
    await press("Google アカウントを追加");
    for (let step = 1; step <= 4; step += 1) {
      await overflow(`${width} ${color} add-${step}`);
      if (step === 2) await press("モックの操作: ファイルを選んだ");
      if (step < 4) await press(step === 3 ? "許可へ進む" : "次へ");
    }
  }
}

// 2. 追加は 4 段で済み、どのプロジェクトでも初めは使わない
await open("state=none");
await has("まだつないでいない", "まだつないでいません");
await press("Google アカウントを追加");
await has("1 段目は PC と名前", "アカウントの名前");
await press("次へ");
check("クライアントを選ぶまで次へ進めない", await page.getByRole("button", { name: "次へ", exact: true }).isDisabled());
await press("モックの操作: ファイルを選んだ");
await press("次へ");
await has("Gmail は読むだけ", "読むだけ");
await has("送信と削除はできない", "メールの送信と削除はできません");
await has("ドライブを読む権限も求めると書く", "ドライブのすべてのファイルを読む権限");
await press("許可へ進む");
check("URL を貼るまで送れない", await page.getByRole("button", { name: "送る", exact: true }).isDisabled());
await has("戻り先の URL を貼る案内", "アドレス欄の URL");
await press("モックの操作: 5 分を過ぎた");
await press("やり直す");
await press("モックの操作: URL を貼った");
await press("送る");
await has("つないだ", "をつなぎました");
await has("初めは使わない", "初めはどのプロジェクトでも使いません");
await press("閉じる");
await has("アカウントの行が出る", "設定済み");

// 3. プロジェクトの設定: 初めは使わない。Gmail を使うならラベルが要る。ログインに無いサービスは権限を足す
await open("state=none", "#project");
check("アカウントが無ければ使えない", await page.getByRole("button", { name: "使う", exact: true }).isDisabled());
await open("state=ready", "#project");
await has("自分にだけ効く", "チームのほかの人には見えません");
await has("Gmail はラベルが要る", "ラベルを入れるまで、Gmail は使えません");
await page.getByLabel("読めるメールのラベル（必須）").fill("dev-notify");
await page.getByLabel("読めるメールのラベル（必須）").dispatchEvent("change");
check("ラベルを入れると注意が消える", !(await main()).includes("ラベルを入れるまで"));
await has("ログインに無いサービス", "権限を足す");
await press("使わない");
await has("使わないに戻せる", "使いません");

// 4. 失効・つながらない・オフライン
await open("state=relogin");
await has("再ログインを出す", "ログインし直す");
await open("state=relogin", "#project");
check("失効したアカウントは選べない", await page.getByRole("button", { name: "使う", exact: true }).isDisabled());
await open("state=away");
check("PC がつながらない間は押せない", await page.getByRole("button", { name: "削除", exact: true }).isDisabled());
await open("state=offline");
check("オフラインでは操作を出さない", (await page.locator("#main button").count()) === 2);
await open("state=ready");
await has("token を AI が読めないと書く", "セッションの AI は token を読めず");

await browser.close();
console.log("NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
