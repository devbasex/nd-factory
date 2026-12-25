// 人の確認の一覧のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/human-checks/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["start", "list", "detail", "noguide", "different", "done", "failed", "stopped", "many", "empty"];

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

// 1. どの幅・配色・場面でも、横にはみ出さない
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&scene=${scene}`);
    const over = await page.evaluate(() => [...document.querySelectorAll(".frame, .frame *")]
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    const label = `${width} ${color} ${scene}`;
    check(`モックが描けている ${label}`, (await page.locator(".frame button:visible").count()) > 0);
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png` });
  }
}));

for (const [width, height] of [[390, 800], [1280, 800]]) {
  const page = await newPage(width, height);
  let dialogs = 0;
  page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
  const ok = (label, passed, detail) => check(`${width} ${label}`, passed, detail);
  const open = (scene) => page.goto(`${base}?scene=${scene}`);
  const press = (name) => page.locator(".frame").getByRole("button", { name }).first().click();
  const tab = () => page.getByRole("tab", { name: /^人の確認/ });
  const list = page.locator("#list");
  const main = page.locator("#main");
  const rows = list.locator("[data-item]");
  const said = (part) => main.locator(part).innerText();

  // 2. 会話からベルと切り替えの 2 回で一覧に着き、件数はベルに混ざらない
  await open("start");
  await page.locator("#bell").click();
  ok("ベルは答え待ちから始まる", (await page.getByRole("tab", { name: /^答え待ち/ }).getAttribute("aria-selected")) === "true");
  await tab().click();
  ok("2 回で人の確認が全部出る", (await rows.count()) === 7, String(await rows.count()));
  ok("ベルの件数に混ざらない", (await page.locator("#bell .num").innerText()) === "2" && (await tab().innerText()).endsWith("7"));

  // 3. 行える場所で絞れる
  await page.locator("#place").selectOption("スマートフォン");
  ok("行える場所で絞れる", (await rows.count()) === 2 && (await rows.allInnerTexts()).every((t) => t.includes("スマートフォン")));

  // 4. 手順を読み、よいと答えると確認を出さずに反映中になり、反映すると一覧から消える
  await rows.first().click();
  for (const part of ["開く所", "すること", "よい状態"]) ok(`${part}を読める`, (await main.innerText()).includes(part));
  await press(/^よい$/);
  ok("確認のダイアログを出さない", dialogs === 0);
  ok("反映中と出す", (await said("[role=status]")).includes("反映しています"));
  await press(/反映を終える/);
  ok("反映した結果を出す", (await said("[role=status]")).includes("残りは 1 件"), await said("[role=status]"));
  await press("次の 1 件へ");
  ok("押したときだけ次へ進む", (await said("h2")).includes("音声"));
  await press(/^もう要らない$/);
  await press(/反映を終える/);
  ok("最後の 1 件で Issue を閉じたと出す", (await said("[role=status]")).includes("閉じました"));
  if (width < 640) await press("一覧へ戻る");
  await page.locator("#place").selectOption("");
  ok("答えた行が一覧から消える", (await rows.count()) === 5 && (await tab().innerText()).endsWith("5"));

  // 5. だめは、見えたことを書くまで答えられない
  await open("detail");
  await press(/^だめ$/);
  const send = main.getByRole("button", { name: "だめと答える" });
  ok("書く前は答えられない", await send.isDisabled());
  await page.locator("#seen").fill("一覧が開いた");
  await send.click();
  await press(/反映を終える/);
  ok("不具合を起票したと出す", (await said("[role=status]")).includes("起票"));

  // 6. 手順の無い行・反映できないとき・セッションの停止中・上限・残りが無いとき
  await open("noguide");
  ok("手順が無いと出す", (await main.innerText()).includes("この行には手順がありません"));
  await open("failed");
  ok("理由を出し、答え直せる", (await said("[role=alert]")).includes("書き換わっていました") && (await main.getByRole("button", { name: /^よい$/ }).isEnabled()));
  await open("stopped");
  ok("停止中は再開すると反映すると出す", (await said("[role=status]")).includes("再開すると反映します"));
  await open("many");
  ok("上限で残りの数と全部を読む先を出す", (await rows.count()) === 200 && (await list.locator(".more").innerText()).includes("40 件") && (await list.locator("[data-more]").count()) === 1);
  await open("empty");
  ok("残りが無いと出す", (await list.innerText()).includes("残っていません"));

  // 7. 進捗の「マージ後の確認」からも開ける
  await open("start");
  await press(/^人の確認をすべて見る/);
  ok("進捗から開ける", (await rows.count()) === 7);
}

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
