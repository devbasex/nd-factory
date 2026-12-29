// PC を休ませる・終了する・切り離すのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/pc-stop/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["running", "stopping", "rested", "quit", "docker", "detach", "lost", "terminal"];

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
    const over = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => !el.closest("pre") && el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    const label = `${width} ${color} ${scene}`;
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp`, fullPage: true });
  }
}));

const page = await newPage(390, 800);
let dialogs = 0;
page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
const open = (query) => page.goto(`${base}?${query}`);
const text = () => page.locator("main").innerText();
const press = (name) => page.locator("main").getByRole("button", { name }).first().click();
const stateOf = (id) => page.locator(`[data-session=${id}]`).innerText();
const modalOpen = () => page.locator("dialog[open]").count();

// 2. 休ませるは確認を出さずに始まり、段階・待っているもの・見込み時間と、今すぐ止めて失われうるものを先に出す
await open("scene=running");
await press(/^この PC を休ませる/);
check("休ませるに確認を出さない", dialogs === 0 && (await modalOpen()) === 0);
check("止める順の段階を出す", (await page.locator(".steps li").count()) === 6);
check("見込み時間を出す", /残り 最長 \d+ 分/.test(await text()), await text());
await press("（モック）次の段へ進める");
check("Git の書き込みを待っていると出す", (await text()).includes("git push"), await text());
check("今すぐ止める前に失われうるものを出す", /失われうるもの[\s\S]*push していないコミット/.test(await text()));
for (let i = 0; i < 5; i += 1) await press("（モック）次の段へ進める");
check("休止中と時刻と戻し方を出す", /休止中（12:30 から）[\s\S]*戻す/.test(await text()), await text());
check("止めた PC をオフラインと出さない", !(await text()).includes("オフライン"));
check("動いていたものが休止中になる", (await stateOf("S3")).includes("休止中") && (await stateOf("S5")).includes("休止中"));

// 3. 戻すと、止める前に動いていたものだけが再開し、もともと止まっていたものは起きない
await press("戻す");
check("動いていたものが再開する", (await stateOf("S3")).includes("動いています") && (await stateOf("S5")).includes("動いています"));
check("止まっていたものは起きない", (await stateOf("S7")).includes("停止中"));

// 4. 今すぐ止めても休止中になり、戻すときに Git を確かめると出す
await open("scene=stopping");
await press("今すぐ止める");
check("今すぐ止めると Git を確かめると出す", (await text()).includes("Git を確かめます"));

// 5. 終了は確認を出さず、PC で打つ 1 行を出す
await open("scene=running");
await press(/^nd-factory を終了する/);
check("終了に確認を出さない", dialogs === 0 && (await modalOpen()) === 0);
check("終了した PC の戻し方を出す", (await text()).includes("nd-runtime start"));

// 6. Docker が止まっても起こさず、異常の知らせにしない
await open("scene=docker");
check("Docker を起こさないと出す", (await text()).includes("Docker を起動しません"));

// 7. 切り離すは、すべてのリポジトリを選ぶまで進めず、消す直前に 1 回だけ確認する
await open("scene=detach");
const go = page.locator("[data-detach]");
check("選ぶ前は進めない", await go.isDisabled());
await page.locator("input[name=pick0][value=export]").check();
check("1 つ選んでもまだ進めない", await go.isDisabled());
await page.locator("input[name=pick1][value=push]").check();
check("すべて選ぶと進める", !(await go.isDisabled()));
await go.click();
check("消す直前に確認を出す", (await modalOpen()) === 1);
await page.locator("dialog").getByRole("button", { name: "やめる" }).click();
check("やめると消さない", !(await text()).includes("切り離しました"));
await go.click();
await page.locator("dialog").getByRole("button", { name: "消して切り離す" }).click();
check("切り離した後に何も残らないと出す", /残っていません[\s\S]*ほかのコンテナとファイルには触れていません/.test(await text()), await text());

// 8. 無くした PC はフロントだけで切り離せ、資格情報を使えなくする手順とシークレットの名前を出す
await open("scene=lost");
await press("この PC を切り離す");
check("無くした PC の残りの手順を出す", /Claude[\s\S]*GitHub[\s\S]*シークレットの値を替える/.test(await text()), await text());

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
