// ビギナーモードのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/beginner-mode/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["choose", "setup", "plan", "guard", "failure", "pr", "review", "settings"];

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};

// 1. どの幅・配色・モード・場面でも、横にはみ出さない。幅ごとに別のページで並べて見る
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const mode of ["beginner", "standard"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&mode=${mode}&scene=${scene}`);
    const over = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => !el.closest("pre") && el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    const label = `${width} ${color} ${mode} ${scene}`;
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp`, fullPage: true });
  }
}));

const page = await newPage(390, 800);
const open = (query) => page.goto(`${base}?${query}`);
const text = () => page.locator("main").innerText();
const press = (name) => page.locator("main").getByRole("button", { name }).first().click();

// 2. 進め方を選ぶと用意するものが出て、セットアップを 1 つずつ最後まで進める
await open("scene=choose");
check("選ぶ前は用意するものを出さない", !(await text()).includes("用意するもの"));
await press(/^ビギナーモード/);
check("年齢の条件を始める前に出す", /13 歳以上[\s\S]*18 歳以上/.test(await text()), await text());
await press("セットアップへ進む");
const now = page.locator("[aria-current=step]");
for (const [name, done] of [["チームを作成", "作成する"], ["GitHub のアカウントを用意", "アカウントを持っている"], ["最初のリポジトリを作成", "作った"], ["GitHub と接続", "GitHub App をインストール"], ["マシンを登録", "コピーした"], ["NDF の認証を設定", "許可を始める"], ["最初のセッションを開始", "始める"]]) {
  check(`1 つだけ開く ${name}`, (await now.count()) === 1 && (await now.innerText()).includes(name), await text());
  if (name.startsWith("GitHub のアカウント")) {
    await press("これから作る");
    check("アカウントの作り方を出す", (await now.innerText()).includes("2 段階認証"));
  }
  await now.getByRole("button", { name: done, exact: true }).click();
}
check("セットアップの後に要件の整理へ続く", (await text()).includes("要件の整理"));

// 3. 学ぶ問いは 1 つだけで、答えなくても進め、答えると起きることが出る
for (const scene of ["plan", "pr", "review"]) {
  await open(`scene=${scene}`);
  check(`学ぶ問いは 1 つ ${scene}`, (await page.locator(".learn").count()) === 1);
  check(`答えなくても進む ${scene}`, (await text()).includes("答えなくても、開発は進みます"));
  await page.locator(".learn .choices button").first().click();
  const reply = await page.locator(".learn [role=status]").innerText();
  check(`答えると説明が出る ${scene}`, reply !== "" && !/不正解|間違/.test(reply), reply);
  await press("あとで");
  check(`あとでを押すと畳む ${scene}`, (await page.locator(".learn .choices").count()) === 0);
  await open(`scene=${scene}&mode=standard`);
  check(`通常モードには出さない ${scene}`, (await page.locator(".learn").count()) === 0);
}

// 4. 語の説明が開き、もう一度押すと閉じる
await open("scene=pr");
await press("変更の提案（プルリクエスト）");
check("語の説明が開く", (await page.locator(".meaning").count()) === 1);
await press("変更の提案（プルリクエスト）");
check("語の説明が閉じる", (await page.locator(".meaning").count()) === 0);

// 5. 守りは両方のモードで止まり、どれにも理由と別の道と次の一歩がある
for (const mode of ["beginner", "standard"]) {
  await open(`scene=guard&mode=${mode}`);
  const kinds = await page.locator("#wish option").evaluateAll((options) => options.map((option) => option.value));
  check(`守りの種類が 7 つ ${mode}`, kinds.length === 7);
  for (const kind of kinds) {
    await page.locator("#wish").selectOption(kind);
    const parts = await page.locator("[data-part]").allInnerTexts();
    const way = page.locator("[data-way]").first();
    check(`受け止めと理由がある ${mode} ${kind}`, parts.length === 2 && parts.every((part) => part.length > 10), parts.join(" / "));
    await way.click();
    check(`別の道で続けられる ${mode} ${kind}`, (await page.locator(".stop [role=status]").innerText()).includes("で続けます"));
  }
}

// 6. 失敗は次にすることを先に出し、記録は畳む
await open("scene=failure");
check("次にすることを出す", (await text()).includes("次にすること"));
check("記録は畳む", (await page.locator("details[open]").count()) === 0);

// 7. 設定で確認なしに切り替わり、戻せる
let dialogs = 0;
page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
await open("scene=settings");
await page.getByRole("radio", { name: /^通常モード/ }).check();
check("通常モードへ切り替わる", (await text()).includes("通常モードに切り替えました"));
await page.getByRole("radio", { name: /^ビギナーモード/ }).check();
check("ビギナーモードへ戻せる", (await text()).includes("ビギナーモードに切り替えました"));
check("確認のダイアログを出さない", dialogs === 0 && (await page.locator("dialog").count()) === 0);

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
