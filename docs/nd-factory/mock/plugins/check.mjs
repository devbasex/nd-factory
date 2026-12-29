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
      if (shots && color === "light") await app.screenshot({ path: `${shots}/issue-2941-${view === "390" ? "phone" : "pc"}-${name}.webp` });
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
await press("プラグインとシークレット");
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
await press("プラグインとシークレット");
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
await press("プラグインとシークレット");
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
// 6. 1 つのページの 2 つの表示の両方に、違いの 1 文がある。どちらの URL でも、同じ項目が開く
for (const [url, words] of [[LIST, "コネクタのログインの値は、AI に渡りません"], ["/me?item=secrets", "渡した値は AI からも読めます"]]) {
  await open({ scene: "used", url });
  check(`案内 ${url}`, (await text()).includes(words));
  same(`項目は 1 つ ${url}`, [await ids("data-item"), await app.locator('[data-item="plugins"]').getAttribute("data-open")], [["plugins"], "true"]);
}

// 7. AI が足したものは印が付き、本人が広げるまで、これから作るプロジェクトで使わない
await open({ scene: "used", url: LIST });
same("AI が追加の印", await app.locator(".row", { hasText: "AI が追加" }).evaluateAll((els) => els.map((el) => el.dataset.id)), ["release-notes"]);
await press("release-notesのほかの操作");
const later = app.getByRole("checkbox", { name: "これから作るプロジェクトでも使う" });
same("初めは広げない", await later.isChecked(), false);
await later.click();
same("本人が広げる", await later.isChecked(), true);

// 8. アカウントグループが 1 つだけなら、「アカウントグループを追加」のほかに語も欄も出ない（docs/nd-factory/work-teams.md）
const NEW = "/chat?new=1";
const SECRETS = "/me?item=secrets";
const pick = (label, option) => app.getByLabel(label, { exact: true }).selectOption({ label: option });
for (const url of ["/chat", LIST, SECRETS, ADD, NEW]) {
  await open({ scene: "used", groups: "1", url });
  same(`1 つだけ ${url}`, (await text()).split("\n").filter((line) => /グループ|default/.test(line)), [LIST, SECRETS].includes(url) ? ["アカウントグループを追加"] : []);
}
// 名前を決めるだけで足せ、足した後は選べる
await open({ scene: "used", groups: "1", url: SECRETS });
await press("アカウントグループを追加");
await app.getByLabel("名前", { exact: true }).fill("取引先 B");
await press("追加");
same("足すまでに押す数", await count(), 2);
same("足したものを選んでいる", await app.locator('[data-pick="group"] option:checked').innerText(), "取引先 B");
same("今あるものは動かない", await app.locator("[data-secret]").count(), 0);
await pick("アカウントグループ", "default");
same("初めのものに残る", await ids("data-secret"), ["AWS_CONFIG_FILE", "OPENAI_API_KEY"]);

// 9. 始めるダイアログ。前に使ったものが入り、初めてのプロジェクトとミッションは、選ぶまで始められない
const start = app.getByRole("button", { name: "開始", exact: true });
const given = () => app.locator('[data-part="given"] code').allInnerTexts();
await open({ scene: "used", groups: "2" });
await press("新しいセッション");
await pick("プロジェクト", "shop-b");
same("取引先 B のものだけが渡る", await given(), ["AWS_CONFIG_FILE", "SHOP_DB_URL", "NPM_TOKEN"]);
await start.click();
same("前に使ったプロジェクトへ移る", [await count(), (await app.locator('[data-part="head"]').innerText()).split(" ・ ")[0]], [3, "取引先 B"]);
await open({ scene: "used", groups: "2" });
await press("新しいセッション");
await pick("プロジェクト", "new-app");
same("初めてのプロジェクトは選ぶまで始められない", await start.isDisabled(), true);
await pick("アカウントグループ", "取引先 B");
await start.click();
same("初めてのプロジェクトで始める", await count(), 4);
await open({ scene: "used", groups: "2" });
await press("新しいセッション");
await press("ミッションモード");
same("ミッションは選ぶまで始められない", await start.isDisabled(), true);
await pick("アカウントグループ", "default");
await start.click();
same("ミッションを始める", await count(), 4);

// 10. 2 つの人のページと始めるダイアログが崩れない
const GROUP_SHOTS = [
  ["one-plugins", { groups: "1", url: LIST }, async () => {}],
  ["one-secrets", { groups: "1", url: SECRETS }, async () => {}],
  ["one-start", { groups: "1", url: NEW }, async () => {}],
  ["add", { groups: "1", url: SECRETS }, () => press("アカウントグループを追加")],
  ["two-plugins", { groups: "2", group: "1", url: LIST }, async () => {}],
  ["two-secrets", { groups: "2", group: "1", url: SECRETS }, async () => {}],
  ["two-move", { groups: "2", group: "1", url: SECRETS }, () => press("SHOP_DB_URLのほかの操作")],
  ["two-start", { groups: "2", url: NEW }, () => pick("プロジェクト", "shop-b")],
  ["two-start-first", { groups: "2", url: NEW }, () => pick("プロジェクト", "new-app")],
  ["two-start-mission", { groups: "2", url: NEW }, () => press("ミッションモード")],
];
for (const [view, height] of [["1280", 800], ["390", 844]]) {
  await page.setViewportSize({ width: Number(view), height });
  for (const color of ["light", "dark"]) {
    const found = [];
    for (const [name, query, step] of GROUP_SHOTS) {
      await open({ scene: "used", view, color, ...query });
      await step();
      for (const line of await broken()) found.push(`${name}: ${line}`);
      if (shots && color === "light") await app.screenshot({ path: `${shots}/issue-3187-${view === "390" ? "phone" : "pc"}-${name}.webp` });
    }
    check(`アカウントグループが崩れない ${view} ${color}`, found.length === 0, `${found.length} 件: ${found.slice(0, 5).join(" / ")}`);
  }
}

console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
await browser.close();
process.exitCode = failed || errors.length ? 1 : 0;
