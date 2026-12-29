// ミッションモードのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/mission/index.html
// ページの写しは shots/ に書く（Git には入れない）。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const SHOTS = fileURLToPath(new URL("shots/", import.meta.url));
const base = process.argv[2];
const STATES = ["calm", "waiting", "alert", "empty", "first", "stale"];
const HASHES = ["", "#themes", "#theme/inquiry", "#judge", "#judge/release", "#runs"];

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
const text = (selector) => page.locator(selector).innerText();
const has = async (label, selector, word) => {
  const found = await text(selector);
  check(label, found.includes(word), `| ${word} | ${found.slice(0, 200)}`);
};

// 1. どの幅・配色・状態でも、横にはみ出さず、文字が切れない
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const state of STATES) {
      for (const hash of HASHES) {
        await open(`state=${state}&color=${color}`, hash);
        const over = await page.evaluate(() => {
          const wide = document.documentElement.clientWidth;
          return [...document.querySelectorAll("body *")]
            .filter((el) => el.checkVisibility() && !el.closest(".oneline span"))
            .filter((el) => el.getBoundingClientRect().right > wide + 1 || (el.matches("button, a, b, p, h1") && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && !el.matches("[class*=oneline]")))
            .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`);
        });
        if (over.length) check(`はみ出し ${width} ${color} ${state} ${hash}`, false, over.slice(0, 3).join(" / "));
        if (hash === "" || state === "waiting") await page.screenshot({ path: `${SHOTS}${width}-${color}-${state}${hash.replace(/[#/]/g, "-")}.webp`, fullPage: true });
      }
    }
  }
}
check("3 つの幅・2 つの配色・6 つの状態で横にはみ出さない", failed === 0);

// 2. 最初のページは前回の仕事の続きが主で、動いているプロジェクトは要約と割り込みだけ
await page.setViewportSize({ width: 1280, height: 800 });
await open("state=calm");
await has("順調: テーマの続きが主役に出る", ".hero", "次に考えること");
await has("順調: 用が無いと言い切る", ".aside", "今は任せて大丈夫です");
await has("順調: 1 行にまとめる", ".aside", "順調 6 件");
check("順調: 実行ごとの行・ログ・費用を最初のページに出さない", !/#\d+|\$\d|実行中|ログ/.test(await text("#main")), await text("#main"));
const area = async (selector) => { const box = await page.locator(selector).boundingBox(); return box.width; };
check("中央の幅が右の列の 2 倍以上ある", await area(".hero") >= 2 * await area(".aside"));
const top = async (selector) => (await page.locator(selector).boundingBox()).y;
for (const state of ["waiting", "alert"]) {
  await open(`state=${state}`);
  check(`${state}: テーマの続きが 1280 × 800 の最初の画面に収まる`, await top(".hero .pri") + 44 < 800);
  check(`${state}: 待つものか異常があれば「任せて大丈夫」と言わない`, !(await text("#main")).includes("任せて大丈夫"));
}
await open("state=alert");
check("異常: 右の列の一番上に出る", await top(".alert") < await top(".aside .item"));
for (const word of ["放っておくと", "推奨", "調べてもらう"]) await has(`異常: ${word}`, ".alert", word);
await page.click("[data-alert=ask]");
await page.click("[data-alert=send]");
await has("異常: 選んだ対策の結果が同じ所に出る", ".aside", "調査を頼みました");
await open("state=stale");
await has("つながらない: 最後に届いた時刻を出す", ".aside", "11:20");
check("つながらない: 「任せて大丈夫」と言わない", !(await text("#main")).includes("任せて大丈夫"));
await open("state=empty");
await has("何も無い: 動いているものが無いと出す", ".aside", "動いているものはありません");

// 3. 急ぎの判断の 3 つの見せ方
await open("state=waiting&urgent=b", "#theme/inquiry");
await has("案 B: テーマを開いていても帯が出る", ".band", "急ぎ");
await page.click(".band .pri");
await has("案 B: 帯から 1 回で材料を開く", ".detail", "v2.1.0");
await page.click(".detail .pri");
await has("答えると次の 1 件が開く", ".detail", "#101");
await has("答えると件数が減る", "#count", "2");
await open("state=waiting&urgent=a");
check("案 A: 帯を出さない", await page.locator(".band").count() === 0);
await has("案 A: 右の列で急ぎを分ける", ".aside", "急ぎ 1 件");
await open("state=waiting&urgent=c");
check("案 C: 開いたときにダイアログで止める", await page.locator("dialog[open]").count() === 1);

// 4. 登録する → テーマを開く → 相談 → 文書 → 既存のプロジェクトの Issue か、新しいプロジェクト
await open("state=first");
check("登録の前: 新しく考えはじめる欄を出さない", await page.locator("#begin").count() === 0);
await page.click("[data-open=register]");
check("登録: 公開のリポジトリは選べない", await page.locator("[value=public-blog]").isDisabled());
await has("登録: 会話の残る期間を先に伝える", "#dialog", "7 日");
await page.check("[value=my-work]");
await page.click("#register .pri");
await has("登録すると、テーマの続きが主役に出る", ".hero", "次に考えること");
await page.click("a[href='#themes']");
await has("テーマにしていないフォルダも、そのまま出る", ".page", "research/exhibition");
await page.click("[data-folder='research/exhibition']");
await has("フォルダをテーマにすると、相談が開く", ".talk", "続きの案");

await open("state=calm");
await page.click(".hero .pri");
await page.click("[data-open=where]");
await has("どこに、いつまで残るかを読める", "#dialog", "最後のやり取りから 7 日");
await page.click("#dialog .pri");
await page.click("[data-open=material]");
await page.check("[value=shop]");
await page.click("#material .pri");
await has("選んだプロジェクトだけが材料になる", ".materials", "shop の Issue・進み・文書");
check("選んでいないプロジェクトは材料にならない", !(await text(".materials")).includes("web-app"));
await page.fill("#say textarea", "最初に何から始めるか決めたい");
await page.click("#say .pri");
await has("書く前に、足す所と理由を読める", ".talk ins", "理由");
check("押すまで、文書は変わらない", !(await text("article.doc")).includes("請求書の再発行"));
await page.click("#decide");
await has("相談で決めたことが文書に残る", "article.doc", "請求書の再発行");

await page.click("[data-out=tell]");
await has("外へ渡す前に、渡す文を人が読む", "#dialog", "渡すのは上の文だけです");
await page.selectOption("[name=to]", "docs");
await has("渡す先をだれが読めるかが出る", "#readers", "だれでも読めます");
await page.click("#out .pri");
check("読んだ印が無いと渡せない", await page.locator("dialog[open]").count() === 1);
await page.check("#read");
const draft = await page.inputValue("#out textarea");
await page.fill("#out textarea", `${draft}\n詳しくは my-work の team/roles を見る。予算は 300 万円。`);
check("文を直すと、読んだ印が外れる", !(await page.isChecked("#read")));
check("ndf-home のリポジトリの名前か場所が入ると渡せない", await page.isDisabled("#out .pri"));
await has("金額を、人が読む所として出す", "#found", "300 万円");
await page.fill("#out textarea", draft);
await page.check("[name=mvv]");
await page.check("#read");
await page.click("#out .pri");
await has("既存のプロジェクトの Issue になる", ".toast", "Issue #120");
await has("渡したものがテーマに残る", "article.doc", "docs の Issue #120");
await page.click("[data-out=project]");
await page.fill("[name=name]", "inquiry-draft");
await page.check("#read");
await page.click("#out .pri");
await has("新しいプロジェクトにする", ".toast", "inquiry-draft と Issue #1");
await page.click("[data-out=slides]");
await page.check("#read");
await page.click("#out .pri");
await has("資料の案が、テーマの文書に足される", "article.doc", "説明の資料の案");
await page.click(".back");
await page.fill("#begin input", "展示会で何を見せるか");
await page.click("#begin button");
await has("新しく考えはじめると、相談が開く", ".page h1", "展示会");

// ダイアログも、狭い幅で横にはみ出さない
await page.setViewportSize({ width: 360, height: 740 });
for (const color of ["light", "dark"]) {
  for (const [name, state, hash] of [["[data-open=register]", "first", ""], ["[data-open=where]", "calm", "#theme/inquiry"], ["[data-out=tell]", "calm", "#theme/inquiry"], ["[data-out=project]", "calm", "#theme/inquiry"], ["[data-out=slides]", "calm", "#theme/inquiry"]]) {
    await open(`state=${state}&color=${color}`, hash);
    await page.click(name);
    check(`360 ${color}: ${name} が収まる`, await page.evaluate(() => { const box = document.querySelector("dialog"); return box.scrollWidth <= box.clientWidth && box.getBoundingClientRect().right <= document.documentElement.clientWidth; }));
    await page.screenshot({ path: `${SHOTS}360-${color}-dialog-${name.replace(/[^a-z]/g, "")}.webp` });
  }
}
await page.setViewportSize({ width: 1280, height: 800 });

// 5. チャットモードとの行き来。ui-v12 の側もはみ出さない
for (const [width, height] of [[360, 740], [1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    await open("state=waiting", "#theme/inquiry");
    await page.click("#chat");
    await page.waitForSelector(".ch");
    await has(`${width} ${colorScheme}: テーマの会話がチャットで開く`, ".ch", "問い合わせの対応");
    check(`${width} ${colorScheme}: チャットモードが横にはみ出さない`, await page.evaluate(() => Math.max(...[...document.querySelectorAll("header *")].filter((el) => el.checkVisibility()).map((el) => el.getBoundingClientRect().right)) <= document.documentElement.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    await page.screenshot({ path: `${SHOTS}chat-${width}-${colorScheme}.webp` });
    await page.click("#ms");
    await page.waitForSelector(".page");
    await has(`${width} ${colorScheme}: 戻ると同じテーマが出る`, ".page h1", "問い合わせの対応");
  }
}
await open("state=waiting", "#judge/release");
await page.click(".detail a");
await page.waitForSelector(".side");
await has("判断の行から、会話の該当する資料を 1 回で開く", ".side", "含まれる PR");

await page.setViewportSize({ width: 360, height: 740 });
await open("state=waiting&urgent=a");
await has("スマートフォン: 上の 1 行に判断の件数", ".oneline", "判断 3 件");
check("スマートフォン: 判断の 1 行の次がテーマ", await top(".oneline") < await top(".hero") && await top(".hero") < 220);
await open("state=waiting");
check("スマートフォン: 急ぎの帯は 60 px までに収まる", (await page.locator(".band").boundingBox()).height <= 60);
check("スマートフォン: 下のタブが 3 つ", await page.locator(".tabs a").count() === 3);

console.log("NG", failed, "errors", errors);
await browser.close();
process.exit(failed || errors.length ? 1 : 0);
