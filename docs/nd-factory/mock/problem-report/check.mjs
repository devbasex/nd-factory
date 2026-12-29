// 問題を伝えるのモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/problem-report/index.html [画像を書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;
const SCENES = ["menu", "error", "report", "report-error", "other", "loading", "none", "offline", "failed", "sent", "result"];

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};

// 1. 場面 × PC と 390 px × 明暗で、はみ出さず、押す所が 44 px 以上あり、axe の違反が無い
for (const [view, width, height] of [["pc", 1280, 800], ["phone", 390, 844]]) for (const color of ["light", "dark"]) for (const scene of SCENES) {
  await page.setViewportSize({ width, height });
  await page.goto(`${base}?shot=1&view=${view}&color=${color}&scene=${scene}`);
  const found = await page.evaluate(() => {
    const right = document.querySelector("#app").getBoundingClientRect().right;
    const seen = [...document.querySelectorAll("#app *")].filter((el) => el.checkVisibility() && !el.matches("option, optgroup"));
    const name = (el) => `${el.tagName}: ${el.textContent.trim().slice(0, 30)}`;
    // チェックボックスは隣のラベルでも押せるので、行の大きさで見る
    const pressed = seen.filter((el) => el.matches("button, summary, select, textarea, .pick"));
    return [
      ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
      ...seen.filter((el) => el.getBoundingClientRect().right > right + 1).map((el) => `はみ出し ${name(el)}`),
      ...pressed.filter((el) => el.getBoundingClientRect().height < 43.5 || el.getBoundingClientRect().width < 43.5).map((el) => `小さい ${name(el)}`),
    ];
  });
  const axe = await new AxeBuilder({ page }).include("#app").analyze();
  const problems = [...found, ...axe.violations.map(({ id, nodes }) => `axe ${id} ${nodes[0].html.slice(0, 80)}`)];
  check(`崩れない ${view} ${color} ${scene}`, problems.length === 0, problems.slice(0, 3).join(" / "));
  if (shots && color === "light") await page.screenshot({ path: `${shots}/issue-2817-${view}-${scene}.webp`, fullPage: true });
}

const open = (scene) => page.goto(`${base}?view=phone&scene=${scene}`);
const app = page.locator("#app");
const press = (name) => app.getByRole("button", { name, exact: true }).click();
const raw = () => page.locator("#raw").textContent();
const box = (name) => app.getByRole("checkbox", { name });
const dialog = app.getByRole("dialog", { name: "問題を伝える" });
const send = page.locator("#send");

// 2. メニューからもエラーの横からも、同じダイアログが開く
await open("menu");
await press("問題を伝える");
check("メニューから開く", await dialog.isVisible());
check("メニューからは、書くまで送れない", await send.isDisabled());
await page.locator("#text").fill("プロジェクトが一覧に出ない");
check("書くと送れる", await send.isEnabled());
await open("error");
await press("問題を伝える");
check("エラーの横から開く", await dialog.isVisible());
check("エラーがあれば、書かなくても送れる", await send.isEnabled());

// 3. 添えるものがそろい、外したものは渡す文から消える
for (const [name, key] of [["開いているページ", "page"], ["プロジェクトとリポジトリの名前", "place"], ["出ているエラー", "errors"], ["直前の API の失敗", "api_failures"], ["バージョン", "versions"]]) {
  check(`${name}を初めは添える`, (await raw()).includes(`"${key}":`), await raw());
  await box(name).uncheck();
  check(`${name}を外すと渡さない`, !(await raw()).includes(`"${key}":`), await raw());
}

// 4. 違うプロジェクトのセッションを選ぶと、名前が外れる。戻すと添える
await open("report-error");
await page.locator("#to").selectOption("S12");
check("違うプロジェクトなら名前を外す", !(await box("プロジェクトとリポジトリの名前").isChecked()) && !(await raw()).includes("acme/web"), await raw());
await page.locator("#to").selectOption("S9");
check("同じプロジェクトなら名前を添える", await box("プロジェクトとリポジトリの名前").isChecked());

// 5. 送れないときは理由を出し、送った後は会話を開いて結果を読める
for (const [scene, words] of [["none", "動いているセッションがありません"], ["offline", "オフラインです"]]) {
  await open(scene);
  check(`送れない理由を出す ${scene}`, (await app.innerText()).includes(words) && (await send.isDisabled()));
}
await open("failed");
check("送れなくても文が残る", (await page.locator("#text").inputValue()) !== "");
await press("伝える");
check("伝えた先を出す", (await app.innerText()).includes("S4 ログインの改善 に伝えました"));
await press("会話を開く");
check("結果を会話で読める", (await app.innerText()).includes("伝えてもらった問題の結果"));

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
