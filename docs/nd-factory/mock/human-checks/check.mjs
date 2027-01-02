// 受け入れテストの一覧のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/human-checks/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["start", "all", "release", "early", "checking", "detail", "manual", "noguide", "mismatch", "sending", "failed", "stopped", "other", "running", "turn", "front", "middle", "different", "done", "many", "empty"];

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
    check(`場面を選べている ${label}`, (await page.locator("#scene").inputValue()) === scene);
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp` });
  }
}));

for (const [width, height] of [[390, 800], [1280, 800]]) {
  const page = await newPage(width, height);
  let dialogs = 0;
  page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
  const ok = (label, passed, detail) => check(`${width} ${label}`, passed, detail);
  const open = (scene, env = "mac") => page.goto(`${base}?scene=${scene}&env=${env}`);
  const press = (name) => page.locator(".frame").getByRole("button", { name }).locator("visible=true").first().click();
  const side = page.locator("#side");
  const card = page.locator("#card");
  const rows = card.locator("[data-item]");
  const status = () => side.locator("[role=status]").first().innerText();
  const phone = width < 640;

  // 2. 会話から 2 回までで詳細が開き、件数はベルに混ざらない
  await open("start");
  if (phone) await press(/^進捗/);
  ok("進捗に受け入れテストのカードが出る", (await card.locator("summary").innerText()).startsWith("受け入れテスト"));
  ok("初めは 5 件と残りの数を出す", (await rows.count()) === 5 && (await card.locator("[data-all]").innerText()).includes("3 件"));
  ok("ベルの件数に混ざらない", (await page.locator("#bell .num").innerText()) === "2" && (await card.locator(".count").innerText()) === "8");
  await rows.first().click();
  ok("詳細に手順書とテスト開始が出る", (await side.innerText()).includes("よい状態") && (await side.getByRole("button", { name: "テスト開始" }).count()) === 1);

  // 3. 全部を開き、行える場所で絞れる
  await open("start");
  if (phone) await press(/^進捗/);
  await card.locator("[data-all]").click();
  ok("全部を読める", (await rows.count()) === 8);
  await page.locator("#place").selectOption("スマートフォン");
  ok("行える場所で絞れる", (await rows.count()) === 2 && (await rows.allInnerTexts()).every((t) => t.includes("スマートフォン")));

  // リリースが環境に届くまでは、どちらの届け方でも始められない。届いた後も、AI の確認が先
  await open("release");
  const held = (id) => side.locator(`[data-waiting=${id}]`);
  const hidden = async () => (await card.locator(".count").innerText()) === "8" && !/#2058|#2061/.test(await card.innerText());
  ok("検証環境への反映を待つ間は、待つ理由だけを出す", (await held("h9").innerText()).includes("検証環境に届くのを待っています") && (await hidden()));
  ok("プラグインは、リリースを待つ", (await held("h10").innerText()).includes("リリースを待っています"));
  await press(/リリースが出る/);
  ok("リリースが出ても、セッションに届くまでは出さない", (await held("h10").innerText()).includes("このセッションは v2.3.0 です") && (await hidden()));
  await press(/検証環境に届く/);
  await press(/セッションに届く/);
  ok("届いたら AI の確認が先", (await held("h9").innerText()).includes("AI が確認しています") && (await held("h10").innerText()).includes("AI が確認しています") && (await hidden()));
  await press(/#2061 AI の確認が済む/);
  ok("AI の確認が済んだものだけが、受け入れテストに出る", (await card.locator(".count").innerText()) === "9" && (await held("h10").count()) === 0 && (await held("h9").count()) === 1);
  await open("early");
  ok("届く前に開くと、手順書は読めて、始められない", (await side.innerText()).includes("よい状態") && (await status()).includes("まだ始められません") && (await side.locator("[data-start], [data-unneeded]").count()) === 0);

  // 受け入れテストは「マージ後の確認」の上。AI の確認が残る Issue のテストは、済むまで出さない
  await open("checking");
  const names = await side.locator(".group > summary > span:first-child").allInnerTexts();
  ok("カードの順", names.join() === "リリース,受け入れテスト,マージ後の確認,開発,着手前", names.join());
  ok("AI の確認が残る間は、マージ後の確認だけに出す", !(await card.innerText()).includes("#2058") && (await card.locator(".count").innerText()) === "8" && (await side.locator("[data-waiting]").innerText()).includes("このあと受け入れテスト"));
  await press(/AI の確認が済む/);
  ok("AI の確認が済むと、受け入れテストだけに出る", (await card.innerText()).includes("#2058") && (await card.locator(".count").innerText()) === "9" && (await side.locator("[data-waiting]").count()) === 0);

  // 4. 合わない環境では、失敗にせずに聞く。代えて始め、OK で完了まで進み、代えたことが残る
  await rows.first().click();
  await press("テスト開始");
  ok("合わないと聞く", (await side.innerText()).includes("今は macOS の Chrome です"));
  ok("まだ送らない", (await page.locator("[data-said]").count()) === 0);
  await press("実機で開く（リンクをコピー）");
  ok("リンクのコピーでは始まらない", (await status()).includes("コピーしました"));
  await press("この環境で代えて始める");
  ok("送っていると出す", (await status()).includes("送っています"));
  await press(/届く$/);
  ok("手順書と代えたことが、会話に届く", (await page.locator("[data-said]").textContent()).includes("実機の代わりに、この環境で行う") && (await page.locator("[data-said]").textContent()).includes("手順書: 開く所"));
  await press(/人の番になる/);
  ok("人の番に URL とすることを出す", (await side.innerText()).includes("https://") && (await status()).includes("すること"));
  ok("スマートフォンのテストでは Chrome を前面に出さない", !(await status()).includes("前面"));
  await press(/^OK$/);
  await press(/反映を終える/);
  ok("代えたことと残りの数を出す", (await status()).includes("代わりに macOS の Chrome で確認した") && (await status()).includes("残りは 1 件"), await status());
  ok("確認のダイアログを出さない", dialogs === 0);

  // 5. 合う環境では聞かずに始まり、最後の 1 件で Issue を完了にし、一覧から外れる
  await open("detail");
  await press("テスト開始");
  await press(/届く$/);
  await press(/人の番になる/);
  ok("PC のテストでは Chrome を前面に出し、URL も出す", (await status()).includes("前面") && (await status()).includes("https://"));
  await press(/^OK$/);
  await press(/反映を終える/);
  ok("Issue を完了にする", (await status()).includes("#2052 を完了にしました"));
  if (phone) await press("進捗へ戻る"); else await page.getByRole("tab", { name: "進捗" }).click();
  ok("一覧から外れる", (await card.locator(".count").innerText()) === "7");

  // 6. 環境の見分け。同じ問いは、見分けられないときにも出す
  for (const [scene, env, asked] of [["mismatch", "iphone", false], ["mismatch", "unknown", true], ["detail", "windows", false], ["detail", "iphone", true]]) {
    await open(scene, env);
    if (scene === "detail") await press("テスト開始");
    ok(`${scene} を ${env} で${asked ? "聞く" : "聞かない"}`, (await side.getByRole("button", { name: "この環境で代えて始める" }).count()) === (asked ? 1 : 0));
  }

  // 7. だめは、見えたことを書くまで答えられない。後では始める前に戻る
  await open("different");
  const answer = side.getByRole("button", { name: "だめと答える" });
  ok("書く前は答えられない", await answer.isDisabled());
  ok("代えたテストには、後でを勧める", (await side.innerText()).includes("実機でやり直せます"));
  await page.locator("#seen").fill("一覧が開いた");
  await answer.click();
  await press(/反映を終える/);
  ok("不具合を起票したと出す", (await status()).includes("起票"));
  await open("turn");
  await press(/^後で$/);
  ok("後では始める前に戻る", (await side.getByRole("button", { name: "テスト開始" }).count()) === 1);
  await open("middle");
  await press(/^済んだ$/);
  ok("人の操作の後に AI が続ける", (await status()).includes("AI が進めています"));
  await open("middle");
  await press(/^期待と違う$/);
  await side.locator("#seen").fill("一覧が出ない");
  await press(/^期待と違うと回答する$/);
  ok("AI が続ける依頼でも、期待と違うと答えられる", (await status()).includes("AI が進めています"));

  // 8. 手順書がある・無い、届かない、停止中、別のセッション、要らない、上限、残りが無い
  await open("manual");
  ok("テスト手順書の本文を読める", (await side.locator(".manual li").count()) === 4);
  await open("noguide");
  ok("手順書が無いと出し、始められる", (await side.innerText()).includes("手順書がありません") && (await side.getByRole("button", { name: "テスト開始" }).isEnabled()));
  await open("failed");
  ok("届かない理由と、もう一度送るを出す", (await side.locator("[role=alert]").innerText()).includes("届きませんでした") && (await side.getByRole("button", { name: "もう一度送る" }).count()) === 1);
  await open("stopped");
  ok("停止中は、再開して始めると出す", (await side.getByRole("button", { name: "セッションを再開して始める" }).count()) === 1);
  await open("other");
  ok("別のセッションで始めていれば、始められない", (await side.locator("[data-start]").count()) === 0 && (await status()).includes("S12"));
  await open("detail");
  await press("このテストは要らない");
  await press(/届く$/);
  ok("要らないテストを外す", (await status()).includes("外しました"));
  await open("many");
  ok("上限で残りの数と全部を読む先を出す", (await rows.count()) === 200 && (await card.locator(".more").innerText()).includes("40 件") && (await card.locator("[data-more]").count()) === 1);
  await open("empty");
  ok("残りが無ければカードを出さない", (await card.count()) === 0 && (await side.innerText()).includes("着手前"));
}

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
