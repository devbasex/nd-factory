// ndf-home とミッションのセッションのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/ndf-home/index.html [写しを書くディレクトリ]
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
const open = async (query, hash) => {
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

// 1. どの幅・配色・場面でも、横にはみ出さない（会話は全部の返事を出した後）
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const home of ["new", "marked", "other"]) {
      await open(`home=${home}&color=${color}`, "#setup");
      await overflow(`${width} ${color} setup ${home}`);
    }
    await open(`color=${color}`, "#new");
    await overflow(`${width} ${color} new`);
    await open(`color=${color}`, "#chat");
    for (const name of ["設定の案を書いた", "確定なしで変えた", "権限の無い依頼", "書き込み先を頼んだ", "公開へ出す文を書いた", "PC の追加を案内"]) await press(name);
    await overflow(`${width} ${color} chat`);
  }
}

// 2. セットアップで ndf-home を作る。初めの名前は ndf-home で、飛ばせる
await open("home=new", "#setup");
check("初めの名前は ndf-home", (await page.locator("#name").inputValue()) === "ndf-home");
await press("あとで作る");
await has("飛ばしても後から作れる", "あとで、設定の「アカウント」");
await press("モックの操作: 作って戻った");
await has("作った後は App のインストールへ進む", "次へ: GitHub App インストール");

// 3. 印のある ndf-home はつないで取り込み、印の無いものには書かない
await open("home=marked", "#setup");
await has("秘密の値は控えに無い", "値は控えに無く");
await page.locator(".list input").nth(0).uncheck();
check("選んだ数がボタンに出る", (await page.getByRole("button", { name: "選んだ 2 件を取り込む" }).count()) === 1);
await open("home=other", "#setup");
check("印の無い同じ名前があれば別の名前を出す", (await page.locator("#name").inputValue()) === "ndf-home-2");

// 4. 新しいセッションでミッションモードを選ぶと、リポジトリとブランチを出さず、2 つ以上持てる
await open("", "#new");
check("ミッションモードでリポジトリを選ばせない", (await page.locator("#repo").count()) === 0 && (await page.locator("#branch").count()) === 0);
await press("開始");
await press("開始");
check("ミッションのセッションを 2 つ持てる", (await page.locator(".row", { hasText: "ミッションモード" }).count()) === 2);
await press("プロジェクト（リポジトリの開発）");
await page.locator("#project").selectOption("acme-web");
check("ふつうのプロジェクトではリポジトリとブランチを選ぶ", (await page.locator("#repo").count()) === 1 && (await page.locator("#branch").count()) === 1);

// 5. 会話から設定を変える: 案はフロントで確定し、戻せる変更は「元に戻す」、権限の無いものは変えない
await open("", "#chat");
await press("設定の案を書いた");
await has("確定までは何も変わらない", "確定するまで何も変わりません");
await has("割り当ては AI が変えない", "AI は変えません");
await press("確定する（2 件）");
await has("確定すると変わる", "2 件を変えました");
await press("確定なしで変えた");
await press("元に戻す");
await has("戻せる変更は元に戻せる", "日本語に戻しました");
await press("権限の無い依頼");
await has("権限の無いものは変えない", "権限がありません");

// 6. ほかのリポジトリへの書き込みは許可が要り、公開の宛先へは読んだ文だけを出す
await press("書き込み先を頼んだ");
await press("許可する");
await has("書き込み先を許可できる", "許可しました");
await press("公開へ出す文を書いた");
check("読む前は出せない", await page.getByRole("button", { name: "この文で出す" }).isDisabled());
await page.locator("#read").check();
await page.locator("#ptext").fill("直した文");
check("文を直すと読んだ印が外れる", await page.getByRole("button", { name: "この文で出す" }).isDisabled());
await page.locator("#read").check();
await press("この文で出す");
await has("読んだ文を出せる", "出しました");

// 7. PC の追加を 1 手ずつ案内し、つながったら次へ進む
await press("PC の追加を案内");
await press("Linux");
await press("モックの操作: PC がつながった");
await has("つながったら次へ進む", "次は NDF の認証です");
await has("仕組みの文は人の文と分ける", "人が書いた文ではない");

await browser.close();
console.log("NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
