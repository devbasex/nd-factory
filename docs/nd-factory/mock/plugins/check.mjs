// プラグインのモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/plugins/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, URLSearchParams, console, document, process */
import { createRequire } from "node:module";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;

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
const same = (label, actual, expected) => check(label, JSON.stringify(actual) === JSON.stringify(expected), `${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`);
const LIST = "/me?item=plugins";
const ADD = "/me?item=plugins&add=1";
const open = (query) => page.goto(`${base}?${new URLSearchParams(query)}`);
const app = page.locator("#app");
const press = (name) => app.getByRole("button", { name, exact: true }).first().click();
const turn = (name) => app.getByRole("switch", { name: `${name}を使う`, exact: true }).click();
const text = () => app.innerText();
const count = async () => Number(await page.locator("#count").innerText());
const ids = (attribute) => app.locator(`[${attribute}]`).evaluateAll((els, a) => els.map((el) => el.getAttribute(a)), attribute);

// はみ出し・44 px に足りない押す所・axe の違反を集める
const broken = async () => {
  const found = await page.evaluate(() => {
    const box = document.querySelector("#app").getBoundingClientRect();
    const seen = [...document.querySelectorAll("#app *")].filter((el) => el.checkVisibility());
    const name = (el) => `${el.tagName}.${el.className}: ${el.textContent.trim().slice(0, 40)}`;
    return [
      ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
      ...seen.filter((el) => el.getBoundingClientRect().right > box.right + 1).map((el) => `はみ出し ${name(el)}`),
      ...seen.filter((el) => ["BUTTON", "SUMMARY"].includes(el.tagName) && (el.getBoundingClientRect().height < 43.5 || el.getBoundingClientRect().width < 43.5)).map((el) => `小さい ${name(el)}`),
    ];
  });
  const axe = await new AxeBuilder({ page }).include("#app").analyze();
  return [...found, ...axe.violations.map(({ id, nodes }) => `axe ${id} ${nodes[0].html.slice(0, 80)}`)];
};

// 1. 様子 × 2 つのページ × PC と 390 px × 明暗で崩れない
const SHOTS = [
  ["list", "used", LIST, async () => {}],
  ["list-connectors", "used", LIST, () => press("コネクタ")],
  ["list-skills", "used", LIST, () => press("Skills")],
  ["list-more", "used", LIST, () => press("sample-reviewのほかの操作")],
  ["list-ai", "used", LIST, () => press("release-notesのほかの操作")],
  ["list-disabled", "used", LIST, () => turn("sample-review")],
  ["list-empty", "empty", LIST, async () => {}],
  ["list-reauth", "reauth", LIST, async () => {}],
  ["list-loading", "loading", LIST, async () => {}],
  ["list-error", "error", LIST, async () => {}],
  ["list-offline", "offline", LIST, async () => {}],
  ["add", "used", ADD, async () => {}],
  ["add-search", "used", ADD, async () => { await page.locator("#find").fill("sample-db"); await press("sample-dbの中身を見る"); }],
  ["add-done", "used", ADD, async () => { await page.locator("#find").fill("sample-db"); await press("sample-dbを追加"); }],
  ["add-repo", "empty", ADD, async () => { await press("追加 ▾"); await press("GitHub のリポジトリから追加"); await press("中身を読む"); }],
  ["add-none", "used", ADD, () => page.locator("#find").fill("見つからない名前")],
];
for (const [view, height] of [["1280", 800], ["390", 844]]) {
  await page.setViewportSize({ width: Number(view), height });
  for (const color of ["light", "dark"]) {
    const found = [];
    for (const [name, scene, url, step] of SHOTS) {
      await open({ scene, view, color, url });
      await step();
      for (const line of await broken()) found.push(`${name}: ${line}`);
      // モックの操作の帯は写しに入れない
      if (shots && color === "light") await app.screenshot({ path: `${shots}/issue-2941-${view === "390" ? "phone" : "pc"}-${name}.png` });
    }
    check(`崩れない ${view} ${color}`, found.length === 0, `${found.length} 件: ${found.slice(0, 5).join(" / ")}`);
  }
}
await page.setViewportSize({ width: 1280, height: 800 });

// 2. 切り替えで、並ぶものが変わる
await open({ scene: "used", url: LIST });
same("すべて", (await ids("data-id")).toSorted(), ["ndf", "notion", "release-notes", "sample-review", "team-kit"]);
await press("コネクタ");
same("コネクタだけ", await ids("data-id"), ["notion"]);
await press("Skills");
same("Skills だけ", await ids("data-id"), ["release-notes", "ndf"]);
await open({ scene: "used", url: ADD });
await press("Skills");
check("追加のページも切り替わる", (await ids("data-offer")).every((id) => ["sample-slides", "release-notes"].includes(id)));

// 3. 押す回数（設計書の「押す回数」の表）。検索の文字の入力は数えない
await open({ scene: "used" });
await press("OT アカウントと設定");
await press("プラグイン");
await press("その他のプラグインを検索して追加 →");
await page.locator("#find").fill("sample-slides");
await press("sample-slidesを追加");
same("会話から 1 つ入れる", await count(), 4);
await open({ scene: "used", url: LIST });
await press("その他のプラグインを検索して追加 →");
await page.locator("#find").fill("sample-slides");
await press("sample-slidesを追加");
same("「プラグイン」のページから 1 つ入れる", await count(), 2);
await open({ scene: "used" });
await press("OT アカウントと設定");
await press("プラグイン");
await turn("sample-review");
same("会話から無効にする", [await count(), await app.locator('[data-id="sample-review"]').getAttribute("data-on")], [3, "false"]);
await press("元に戻す");
same("元に戻す", await app.locator('[data-id="sample-review"]').getAttribute("data-on"), "true");
await open({ scene: "used", url: LIST });
await turn("sample-review");
same("「プラグイン」のページから無効にする", await count(), 1);
await open({ scene: "used", url: LIST });
await press("sample-reviewのほかの操作");
await press("削除する");
same("「プラグイン」のページから削除する", [await count(), await app.locator('[data-id="sample-review"]').count()], [2, 0]);
await open({ scene: "empty" });
await press("OT アカウントと設定");
await press("プラグイン");
await press("その他のプラグインを検索して追加 →");
await press("Notionをつなぐ");
await press("許可した");
same("会話からコネクタをつなぐ（相手の許可を除いて 4 回）", await count(), 5);

// 4. NDF は止められず、消せない。プラグインの削除とコネクタの切断は別の操作
await open({ scene: "used", url: LIST });
await app.locator("summary").click();
same("NDF に操作を出さない", await app.locator('[data-id="ndf"] button').count(), 0);
await press("Notionのほかの操作");
check("コネクタは切断で、削除と書かない", (await text()).includes("切断する") && !(await text()).includes("削除する"));

// 5. サービスの名前から、シークレットのほうへも着ける
for (const [word, offers] of [["slack", ["slack"]], ["openai", []]]) {
  await open({ scene: "used", url: ADD });
  await page.locator("#find").fill(word);
  same(`探す ${word}`, [await ids("data-offer"), await app.locator('[data-part="secret"]').count()], [offers, 1]);
}
// 6. プラグインとシークレットの両方に、違いの 1 文がある
for (const [url, words] of [[LIST, "コネクタのログインの値は、AI に渡りません"], ["/me?item=secrets", "渡した値は AI からも読めます"]]) {
  await open({ scene: "used", url });
  check(`案内 ${url}`, (await text()).includes(words));
}

// 7. AI が足したものは印が付き、本人が広げるまで、これから作るプロジェクトで使わない
await open({ scene: "used", url: LIST });
same("AI が追加の印", await app.locator(".row", { hasText: "AI が追加" }).evaluateAll((els) => els.map((el) => el.dataset.id)), ["release-notes"]);
await press("release-notesのほかの操作");
const later = app.getByRole("checkbox", { name: "これから作るプロジェクトでも使う" });
same("初めは広げない", await later.isChecked(), false);
await later.click();
same("本人が広げる", await later.isChecked(), true);

console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
await browser.close();
process.exitCode = failed || errors.length ? 1 : 0;
