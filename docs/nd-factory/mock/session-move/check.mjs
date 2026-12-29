// 停止中のセッションを別の PC で再開するモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/session-move/index.html [スクリーンショットを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["stopped", "offline", "nocopy", "single", "moving", "running", "failed", "leftover"];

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
    if (scene === "running") await page.locator("summary").click();
    const over = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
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
const press = (name) => page.locator("main").getByRole("button", { name, exact: true }).click();
const noAsk = async () => dialogs === 0 && (await page.locator("dialog[open]").count()) === 0;
const pc = page.getByLabel("再開する PC");

// 2. 停止中は元の PC を選んでおき、使えない PC は理由を添えて選べない
await open("scene=stopped");
check("元の PC を選んでおく", (await pc.inputValue()) === "会社の MacBook", await pc.inputValue());
const disabled = await pc.locator("option:disabled").allTextContents();
check("使えない PC を理由つきで選べなくする", disabled.length === 1 && disabled[0].includes("GitHub の認証が要ります"), disabled.join(","));

// 3. 別の PC を選んで再開すると、確認を出さずに段階が進み、再開する
await pc.selectOption("家の Mac mini");
await press("再開");
check("別の PC での再開に確認を出さない", await noAsk());
check("段階を出す", (await page.locator("[aria-current=step]").innerText()).includes("コピーを受け取っています"));
await press("取りやめる");
check("取りやめると元の PC で再開できる", (await text()).includes("元の PC で再開できます") && (await pc.inputValue()) === "会社の MacBook", await text());
await pc.selectOption("家の Mac mini");
await press("再開");
for (let i = 0; i < 3; i += 1) await page.locator("[data-next]").click();
check("別の PC で再開したと出す", (await text()).includes("家の Mac mini で再開しました"), await text());

// 4. 引き継がなかったものを、名前・大きさ・理由つきで出す。後の分を待たずに会話を続けられる
await page.locator("summary").click();
const left = await page.getByRole("list", { name: "引き継がなかったもの" }).getByRole("listitem").allInnerTexts();
check("引き継がなかったものに理由を出す", left.length === 3 && left.some((row) => row.includes("180 MB") && row.includes("上限")), left.join(" / "));
check("後の分を待たずに続けられると出す", (await page.locator("[data-later]").innerText()).includes("会話は続けられます"));

// 5. 元の PC が切れていれば、使える別の PC を選んでおく。コピーも無ければ、失うものを先に出す
await open("scene=offline");
check("切れていれば使える PC を選んでおく", (await pc.inputValue()) === "家の Mac mini", await pc.inputValue());
await open("scene=nocopy");
check("コピーが無ければ再開を出さない", (await page.getByRole("button", { name: "再開", exact: true }).count()) === 0);
check("失うものを先に出す", (await page.locator("[data-lost]").innerText()).includes("push していない変更"));

// 6. 所有PC が 1 台なら、PC の選択を出さない
await open("scene=single");
check("1 台なら選択を出さない", (await pc.count()) === 0 && (await page.getByRole("button", { name: "再開", exact: true }).count()) === 1);

// 7. 失敗したら、元の PC で再開できる
await open("scene=failed");
await press("元の PC で再開する");
check("失敗しても元の PC で再開できる", (await text()).includes("再開しています") && (await noAsk()));

// 8. 元の PC の分の削除だけは確認を出す。受け取り終えるまで押せない
await open("scene=leftover");
await page.locator("[data-toggle]").click();
check("受け取りの途中は削除できない", await page.locator("[data-delete]").isDisabled());
await page.locator("[data-toggle]").click();
await page.locator("[data-delete]").click();
check("削除の確認に引き継がなかったものを出す", (await page.locator("dialog[open]").innerText()).includes("apps/web/.env.local"));
await page.locator("[data-sure]").click();
check("確認の後に削除する", (await text()).includes("削除しました"));

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
