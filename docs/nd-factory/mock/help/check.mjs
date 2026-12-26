// ヘルプのモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/help/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["talk", "toc", "search", "none", "doc", "ndf", "signin"];

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(30000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};

// 1. どの幅・配色・言語・場面でも、中身が出て、横にはみ出さず、ボタンの高さが 44 px 以上ある
await Promise.all([[360, 860], [390, 860], [640, 860], [1024, 860], [1280, 860]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const lang of ["ja", "en"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&lang=${lang}&scene=${scene}`);
    const found = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("#main *")].filter((el) => el.checkVisibility());
      return {
        empty: shown.length === 0,
        over: shown.filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((el) => el.textContent.slice(0, 20)).slice(0, 3),
        small: shown.filter((el) => el.localName === "button" && el.getBoundingClientRect().height < 44).map((el) => el.textContent.slice(0, 20)).slice(0, 3),
      };
    });
    const label = `${width} ${color} ${lang} ${scene}`;
    check(`はみ出さず押しやすい ${label}`, !found.empty && found.over.length === 0 && found.small.length === 0, JSON.stringify(found));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png` });
  }
}));

// 2. 書きかけの文を残したまま、1 回の操作で開き、文書を読み、目次へ戻り、閉じる
for (const width of [390, 1280]) {
  const page = await newPage(width, 860);
  const heading = () => page.locator(".hbody h1").innerText();
  await page.goto(`${base}?scene=talk`);
  await page.locator("#draft").fill("書きかけの文");
  await page.locator("#help").click();
  check(`${width}: 1 回の操作で目次が開く`, (await heading()) === "ヘルプ");
  await page.locator(".first").click();
  check(`${width}: 最初に読む 1 本を、同じパネルで読める`, (await heading()) === "セットアップマニュアル" && (await page.locator(".panel").count()) === 1);
  await page.locator('[data-link="development-flow"]').click();
  check(`${width}: 文書の中のリンクも、同じパネルで開く`, (await heading()) === "開発の流れ");
  await page.locator("#back").click();
  check(`${width}: 目次へ戻れる`, (await heading()) === "ヘルプ");
  await (width < 640 ? page.locator(".close") : page.locator(".tabs .on .x")).click();
  check(`${width}: 閉じると、会話と書きかけの文が残っている`, (await page.locator("#draft").inputValue()) === "書きかけの文" && (await page.locator(".hbody").count()) === 0);
}

// 3. 検索。題・見出し・本文に当たり、全角と半角・大文字と小文字を区別せず、2 つのリポジトリの文書が出る
const page = await newPage(1280, 860);
await page.goto(`${base}?scene=toc`);
const results = async (q) => {
  await page.locator("#q").fill(q);
  return await page.locator("#results [data-doc]").evaluateAll((rows) => rows.map((row) => row.dataset.doc));
};
const approval = await results("承認");
check("題に当たる文書が先頭に並ぶ", approval[0] === "approvals", approval.join());
check("使う人の文書が、設置・運用する人の文書より先に並ぶ", approval.indexOf("development-flow") < approval.indexOf("pipeline-approval"), approval.join());
check("nd-factory と ai-plugins の両方が当たる", approval.includes("development-flow") && approval.includes("ndf-plan-and-run"), approval.join());
check("見出しに当たる", (await results("声で入力する")).join() === "conversation");
check("本文だけにある語に当たる", (await results("マイク")).join() === "conversation");
check("全角の英字でも当たる", (await results("ＮＤＦ　ＲＵＮ")).includes("ndf-plan-and-run"));
check("2 つの語は、両方を含む文書だけにする", (await results("承認 却下 AI")).every((id) => approval.includes(id)));
check("当たりが無ければ、そう出す", (await results("請求書の印刷")).length === 0 && (await page.locator("#count").innerText()).includes("「請求書の印刷」に当たる文書がありません"));
await results("別の PC");
await page.locator('#results [data-doc="sessions"]').click();
check("結果から、当たった見出しへ移る", await page.locator("[data-heading]").first().evaluate((el) => el === document.activeElement));
await page.locator("#back").click();
check("目次へ戻っても、検索の語が残っている", (await page.locator("#q").inputValue()) === "別の PC");
await page.locator("#q").fill("<img src=x>");
check("入れた語を HTML として読まない", (await page.locator(".hbody img").count()) === 0);

// 4. サインインの前でも、目次のすべての文書を開ける。外部の資料は別のタブで開く
await page.goto(`${base}?scene=signin`);
await page.locator("#help").click();
const ids = await page.locator(".rows [data-doc]").evaluateAll((rows) => rows.map((row) => row.dataset.doc));
let read = 0;
for (const id of ids) {
  await page.locator(`.rows [data-doc="${id}"]`).click();
  read += (await page.locator(".doc h2").count()) > 0 ? 1 : 0;
  await page.locator("#back").click();
}
check(`サインインの前に、${ids.length} 本のすべてを読める`, ids.length > 20 && read === ids.length, String(read));
check("外部の資料は別のタブで開く", await page.locator("a.row").evaluateAll((links) => links.length > 0 && links.every((link) => link.target === "_blank" && link.rel.includes("noopener"))));

// 5. 英語では、日本語だけの文書にそう出す。入口をメニューに置くと 2 回かかる
await page.goto(`${base}?scene=doc&lang=en`);
check("英語の表示で、日本語だけの文書と分かる", await page.locator("#japanese").isVisible());
await page.goto(`${base}?scene=talk&entry=menu`);
check("メニューの案では、1 回目では入口が見えない", (await page.locator("#help").count()) === 0);
await page.locator("#account").click();
await page.locator("#help").click();
check("メニューの案は、2 回で開く", (await page.locator(".hbody h1").innerText()) === "ヘルプ");

await browser.close();
console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed === 0 && errors.length === 0 ? 0 : 1;
