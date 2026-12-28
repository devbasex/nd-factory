// 役のアイコンのモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/role-icons/index.html [画像を書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process, NodeFilter */
import { createRequire } from "node:module";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;
const SCENES = ["icons", "plans", "talk", "run", "waiting", "detail", "progress"];

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
page.setDefaultTimeout(5000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const outside = [];
page.on("request", (request) => {
  if (new URL(request.url()).origin !== new URL(base).origin) outside.push(request.url());
});
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};

// 1. 場面 × PC と 390 px × 明暗で、はみ出さず、アイコンが文字と重ならず、押す所が 44 px 以上あり、axe の違反が無い
for (const [view, width, height] of [["pc", 1280, 800], ["phone", 390, 844]]) for (const color of ["light", "dark"]) for (const scene of SCENES) {
  await page.setViewportSize({ width, height });
  await page.goto(`${base}?shot=1&view=${view}&color=${color}&scene=${scene}`);
  const found = await page.evaluate(() => {
    const app = document.querySelector("#app");
    const right = app.getBoundingClientRect().right;
    const texts = [];
    const walker = document.createTreeWalker(app, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.data.trim() === "" || node.parentElement.closest("svg")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) texts.push({ rect, text: node.data.trim().slice(0, 20) });
    }
    const icons = [...app.querySelectorAll(".role")].map((el) => el.getBoundingClientRect());
    const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    return [
      ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
      ...[...app.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().right > right + 1).map((el) => `はみ出し ${el.tagName}`),
      ...texts.filter(({ rect }) => icons.some((one) => hit(one, rect))).map(({ text }) => `文字と重なる ${text}`),
      ...[...app.querySelectorAll("button")].filter((el) => el.offsetHeight < 44 || el.offsetWidth < 44).map((el) => `小さい ${el.textContent.trim().slice(0, 20)}`),
    ];
  });
  const axe = await new AxeBuilder({ page }).include("#app").analyze();
  const problems = [...found, ...axe.violations.map(({ id, nodes }) => `axe ${id} ${nodes[0].html.slice(0, 80)}`)];
  check(`崩れない ${view} ${color} ${scene}`, problems.length === 0, problems.slice(0, 3).join(" / "));
  if (shots) await page.screenshot({ path: `${shots}/issue-1963-${view}-${color}-${scene}.png`, fullPage: true });
}

const open = (scene, rest = "") => page.goto(`${base}?view=phone&scene=${scene}${rest}`);
const count = (selector) => page.locator(selector).count();

// 2. 会話では、AI の発言のまとまりの頭にだけ出て、人の発言と仕組みが組んだ文には出ない
for (const [scene, role, groups] of [["talk", "organizer", 3], ["run", "worker", 1]]) {
  await open(scene);
  check(`${scene}: まとまりごとに 1 つ`, (await count(".role")) === groups && (await count(`[data-by=ai] [data-role=${role}]`)) === groups);
  check(`${scene}: 人の発言と仕組みの文に出ない`, (await count("[data-by=human] .role, [data-by=request] .role")) === 0);
}

// 3. 390 px の本文の幅が、アイコンを出さないときと同じ
const widths = () => page.locator("[data-by=ai] > .body").evaluateAll((all) => all.map((el) => el.getBoundingClientRect().width).join());
await open("talk");
const shown = await widths();
await open("talk", "&icons=0");
check("本文の幅が変わらない", shown === (await widths()), shown);

// 4. 一覧・詳細・進捗の役。役の分からない行には出ず、文は残る
const rolesIn = (selector) => page.locator(selector).evaluateAll((all) => all.map((el) => el.querySelector(".role")?.dataset.role ?? "-").join());
await open("waiting");
check("一覧の役", (await rolesIn(".row")) === "worker,referee,organizer,butler,-", await rolesIn(".row"));
check("一覧は行の頭に出る", (await count(".row > .role:first-child")) === 4);
await page.locator(".row").first().click();
check("行から詳細が開き、出した役とまとめた役が出る", (await rolesIn(".head, .from")) === "worker,organizer");
await open("progress");
check("進捗の役", (await rolesIn(".now")) === "referee,butler,-,organizer,-,-,-", await rolesIn(".now"));

// 5. 名前は 1 度だけ読み上げる。隣に名前の文があれば絵を読まず、無ければ絵が名前を持つ。どちらも載せると名前が出る
for (const scene of SCENES) {
  await open(scene);
  const wrong = await page.locator(".role").evaluateAll((all) => all.filter((el) => {
    const hidden = el.getAttribute("aria-hidden") === "true";
    if (el.title === "" || hidden === el.hasAttribute("aria-label")) return true;
    return hidden && !el.parentElement.textContent.includes(el.title);
  }).length);
  check(`${scene}: 読み上げと説明`, wrong === 0, `${wrong} 件`);
}
check("外から読み込まない", outside.length === 0, outside.join());

await browser.close();
const passed = failed === 0 && errors.length === 0;
console.log(passed ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(passed ? 0 : 1);
