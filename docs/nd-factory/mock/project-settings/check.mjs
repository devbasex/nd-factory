// プロジェクトの設定のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/project-settings/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, URLSearchParams, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;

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
const same = (label, actual, expected) => check(label, JSON.stringify(actual) === JSON.stringify(expected), `${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`);
const open = (query) => page.goto(`${base}?${new URLSearchParams(query)}`);
const app = page.locator("#app");
const act = (name, arg = "") => app.locator(`[data-act="${name}"]${arg === "" ? "" : `[data-arg="${arg}"]`}`).first();
const press = async (...list) => { for (const [name, arg] of list) await act(name, arg).click(); };
const item = (id) => app.locator(`[data-item="${id}"]`);
const result = app.locator("[data-result]");
const count = async () => Number(await page.locator("#count").innerText());
const url = () => page.locator("#url").innerText();
const settings = (id, rest = "") => `/p/${id}/settings${rest}`;
const ITEMS = ["repositories", "secrets", "shared-documents", "session-image", "cloud-federation", "name", "assignment", "danger"];

// 1. 幅・配色・言語・場面のどの組でも、横にはみ出さず、文が切れず、英語に日本語が残らない
const broken = (lang) => page.evaluate((en) => {
  const box = document.querySelector("#app").getBoundingClientRect();
  const seen = [...document.querySelectorAll("#app *")].filter((el) => el.checkVisibility());
  const name = (el) => `${el.tagName}.${el.className}: ${el.textContent.trim().slice(0, 40)}`;
  return [
    ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
    ...seen.filter((el) => el.getBoundingClientRect().right > box.right + 1 || el.getBoundingClientRect().left < box.left - 1).map((el) => `はみ出し ${name(el)}`),
    ...seen.filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && !["INPUT", "TEXTAREA"].includes(el.tagName)).map((el) => `切れ ${name(el)}`),
    ...seen.filter((el) => el.tagName === "BUTTON" && el.getBoundingClientRect().height < 43.5).map((el) => `低いボタン ${name(el)}`),
    ...(en ? seen.filter((el) => el.children.length === 0 && /[ぁ-んァ-ヶ一-龠]/.test(el.textContent)).map((el) => `訳の漏れ ${name(el)}`) : []),
  ];
}, lang === "en");
const VIEWS = [
  ...["missing", "done", "member"].flatMap((scene) => ITEMS.map((id) => [`${scene} ${id}`, { scene, url: settings("acme-web", `?item=${id}`) }])),
  ["足りない・閉じた", { scene: "missing", url: settings("acme-web") }],
  ["0 件", { scene: "empty", url: "/projects" }],
  ["多い", { scene: "many", url: "/projects" }],
  ["長い名前", { scene: "many", url: settings("acme-inventory-and-order-management-with-a-very-long-name", "?item=name") }],
  ["受け入れ待ち", { scene: "incoming", url: "/projects" }],
  ["オフライン", { scene: "offline", url: settings("acme-web") }],
  ["チーム", { scene: "missing", url: "/t/acme" }],
  ["会話", { scene: "missing" }],
  ["作成", { scene: "missing", url: "/projects?new=1&team=acme" }],
];
let combos = 0;
for (const [view, height] of [["1280", 800], ["800", 1000], ["390", 844]]) {
  await page.setViewportSize({ width: Number(view), height });
  for (const color of ["light", "dark"]) {
    for (const lang of ["ja", "en"]) {
      const found = [];
      const look = async (label) => {
        combos += 1;
        for (const text of await broken(lang)) found.push(`${label}: ${text}`);
        if (shots) await page.screenshot({ path: `${shots}/${view}-${color}-${lang}-${label.replaceAll(" ", "-")}.png`, fullPage: true });
      };
      for (const [label, query] of VIEWS) {
        await open({ ...query, view, color, lang });
        await look(label);
      }
      // 候補・⋯・元に戻す・切り替えを開いた形
      await open({ scene: "done", url: settings("acme-web", "?item=repositories"), view, color, lang });
      await press(["pick", "repositories"]);
      await look("候補");
      await press(["pick", "repositories"], ["dots", "acme/api"], ["editDocs", "acme/api"]);
      await look("文書の場所");
      await press(["dots", "acme/api"], ["drop", "acme/api"]);
      await result.waitFor();
      await look("元に戻す");
      await press(["menu", "projects"]);
      await look("切り替え");
      await press(["menu", "account"]);
      await look("アカウントのメニュー");
      check(`崩れない ${view} ${color} ${lang}`, found.length === 0, `${found.length} 件: ${found.slice(0, 4).join(" / ")}`);
    }
  }
}
console.log(`見た組 ${combos}`);
await page.setViewportSize({ width: 1280, height: 800 });

// 2. よくする操作のアクションの数（設計書の「押す回数」の表）。始まりは会話を開いている所
const FROM = {
  会話: () => press(["go", settings("acme-web")]),
  メニュー: async (scene) => { await press(["menu", "account"], ["go", scene === "single" ? settings("acme-web") : "/projects"]); if (scene !== "single") await press(["go", settings("acme-web")]); },
};
const TASKS = {
  リポジトリを足す: { run: () => press(["pick", "repositories"], ["addRepo", "acme/batch"]), counts: [2, 3, 4], done: "acme/batch を追加しました" },
  シークレットを渡す: { run: async () => { await press(["register", "secrets"], ["tool", "Sentry"]); await page.locator("#f-secret").fill("dummy"); await press(["saveSecret"]); }, counts: [5, 6, 7], done: "SENTRY_TOKEN を登録しました" },
  置き場を決める: { run: () => press(["pick", "shared-documents"], ["choosePlace", "acme/reports"], ["savePlace", "acme/reports"]), counts: [3, 4, 5], done: "acme/reports にしました" },
};
for (const [name, { run, counts, done }] of Object.entries(TASKS)) {
  const actual = [];
  for (const [from, scene] of [["会話", "single"], ["メニュー", "single"], ["メニュー", "missing"]]) {
    await open({ scene });
    await FROM[from](scene);
    await run();
    await result.filter({ hasText: done }).waitFor();
    actual.push(await count());
  }
  same(`数 ${name}`, actual, counts);
}
await open({ scene: "missing" });
await press(["menu", "teams"], ["go", "/projects?team=labs&new=1"], ["main", "acme/api"], ["create"]);
same("数 新しく作る", [await count(), await url()], [4, settings("api")]);
await open({ scene: "empty" });
await press(["menu", "account"], ["go", "/projects"], ["main", "acme/web"], ["create"]);
same("数 新しく作る（0 件）", [await count(), await url()], [4, settings("web")]);

// 3. 入口。会話の見出しと新しいセッションから 1 回で開く
await open({ scene: "missing" });
await press(["session"]);
await page.locator("[data-settings]").click();
same("新しいセッションから開く", [await count(), await url()], [2, settings("acme-web")]);

// 4. 前の URL は新しい置き場へ移る。見えないプロジェクトは、無いものと同じに出す
for (const [from, to] of [
  ["/t/acme?item=projects", "/projects?team=acme"],
  ["/t/acme?item=projects&project=acme-web", settings("acme-web")],
  ["/t/acme?item=projects&project=acme-web&notice=ntc_1", settings("acme-web", "?notice=ntc_1")],
  ["/t/acme?item=projects&new=1", "/projects?team=acme&new=1"],
  ["/t/acme/projects/new", "/projects?team=acme&new=1"],
  [settings("acme-web"), settings("acme-web")],
  ["/t/acme?item=projects&project=hidden", settings("hidden")],
  ["/t/acme?item=members", "/t/acme?item=members"],
]) {
  await open({ url: from });
  same(`URL ${from}`, await url(), to);
}

const unseen = [];
for (const id of ["hidden", "nothing"]) {
  await open({ url: settings(id) });
  unseen.push(await app.locator('[data-part="unseen"]').innerText());
}
same("見えないものと無いものが同じ", unseen[0], unseen[1]);

// 5. 足りないものが先頭に出て、押すと直す所が開く。全部済みなら出さない
await open({ scene: "missing", url: settings("acme-web") });
check("足りないものが項目より先", await page.evaluate(() => (document.querySelector('[data-part="need"]').compareDocumentPosition(document.querySelector('[data-part="items"]')) & 4) !== 0));
await press(["openItem", "secrets"], ["fill", "SLACK_BOT_TOKEN"]);
await page.locator("#f-secret").fill("dummy");
await press(["saveSecret"]);
await result.waitFor();
same("直すと要対応が消える", await item("secrets").getAttribute("data-state"), "done");
await open({ scene: "done", url: settings("acme-web") });
check("全部済み", (await app.locator('[data-part="need"]').innerText()).includes("足りないものはありません"));
same("すべての項目が並ぶ", await app.locator('[data-part="items"] > li').evaluateAll((rows) => rows.map((row) => row.dataset.item)), ITEMS);
await press(["toggle", "name"], ["toggle", "assignment"]);
same("開くのは 1 つだけ", await app.locator('[data-open="true"]').count(), 1);

// 6. その場で保存し、元に戻せる。1 人で戻せないときだけ確認を出す
const repos = () => app.locator("[data-repo]").evaluateAll((rows) => rows.map((row) => row.dataset.repo));
await open({ scene: "done", url: settings("acme-web", "?item=repositories") });
await press(["dots", "acme/api"], ["drop", "acme/api"], ["undo"]);
same("削除を元に戻す", await repos(), ["acme/web", "acme/api", "acme/legacy"]);
await press(["dots", "acme/legacy"], ["drop", "acme/legacy"]);
check("戻せない削除は確認を出す", await page.locator("dialog[open]").isVisible());
await page.locator("[data-yes]").click();
await result.waitFor();
same("戻せない削除に「元に戻す」を出さない", await act("undo").count(), 0);
await press(["dots", "acme/web"]);
same("メインは削除できない", await act("drop", "acme/web").count(), 0);
await press(["editName", "name"]);
await page.locator("#f-name").fill("renamed");
await press(["saveName"], ["undo"]);
check("名前を元に戻す", (await item("name").innerText()).includes("acme-web"));

// 7. 保存の失敗と重なり
await open({ scene: "failed", url: settings("acme-web") });
await press(["editName", "name"]);
await page.locator("#f-name").fill("renamed");
await press(["saveName"]);
await app.getByRole("alert").waitFor();
same("失敗しても入力が残る", await page.locator("#f-name").inputValue(), "renamed");
await press(["again"]);
await result.filter({ hasText: "名前を変更しました" }).waitFor();
await open({ scene: "conflict", url: settings("acme-web") });
await press(["editName", "name"]);
await page.locator("#f-name").fill("renamed");
await press(["saveName"]);
await app.getByRole("alert").waitFor();
check("重なったら今の状態を出し、入力も残す", (await item("name").innerText()).includes("acme-web-2") && (await page.locator("#f-name").inputValue()) === "renamed");

// 8. 権限が無い人は読めるだけ。0 件・多いとき
await open({ scene: "member", url: settings("acme-web", "?item=repositories") });
same("メンバーに変える操作を出さない", await app.locator('[data-act="pick"], [data-act="register"], [data-act="editName"], [data-act="dots"], [data-act="openItem"]').count(), 0);
same("メンバーに出す項目", await app.locator('[data-part="items"] > li').evaluateAll((rows) => rows.map((row) => row.dataset.item)), ITEMS.filter((id) => !["session-image", "danger"].includes(id)));
await open({ scene: "many", url: "/projects" });
same("20 件が並ぶ", await app.locator("[data-project]").count(), 20);
await page.locator("#filter").fill("batch");
same("絞れる", await app.locator("[data-project]").count(), 1);
await open({ scene: "incoming", url: "/projects" });
await press(["accept", "partner-app"]);
await page.locator("[data-yes]").click();
same("受け入れると一覧に入る", await app.locator('[data-project="partner-app"]').count(), 1);

// 9. キーボードだけで、名前を変えられる
await open({ scene: "done", url: settings("acme-web") });
await act("editName", "name").focus();
await page.keyboard.press("Enter");
same("欄へフォーカスが移る", await page.evaluate(() => document.activeElement.id), "f-name");

// 10. サブの巡回（#2684）。どの状態でも崩れず、選んで Pull Request にでき、開き直すと同じ値が出る
const patrol = (name) => app.locator(`[data-patrol="${name}"]`);
const mode = (value) => app.locator(`[data-act="patrolMode"][data-arg="${value}"]`);
const repositories = (query = {}) => open({ scene: "done", url: settings("acme-web", "?item=repositories"), ...query });
const change = () => act("patrol", "acme/api").click();
const FIGURES = [
  ["set"], ["same-open", "set", change], ["pick", "pick"], ["pick-open", "pick", change],
  ["choose-debt", "set", async () => { await change(); await mode("pick").click(); await act("patrolKind", "debt").click(); }],
  ["none-chosen", "set", async () => { await change(); await mode("pick").click(); await act("savePatrol", "acme/api").click(); }],
  ["created", "set", async () => { await act("patrol", "acme/legacy").click(); await mode("same").click(); await act("savePatrol", "acme/legacy").click(); await result.waitFor(); }],
  ["waiting", "waiting"], ["unset", "unset"], ["idle", "idle"], ["stopped", "stopped"], ["old", "old"], ["loading", "loading"], ["unread", "unread"],
  ["member", "set", change, "member"],
  ["failed", "set", async () => { await change(); await mode("none").click(); await act("savePatrol", "acme/api").click(); await app.getByRole("alert").waitFor(); }, "failed"],
];
// README に載せる画像。390 はどの状態も、1280 は配置の変わるものだけ
const WIDE = ["set", "same-open", "pick-open", "created", "unset", "member"];
for (const [view, height] of [["1280", 800], ["800", 1000], ["390", 844]]) {
  await page.setViewportSize({ width: Number(view), height });
  for (const color of ["light", "dark"]) {
    for (const lang of ["ja", "en"]) {
      const found = [];
      for (const [name, state = name, steps = async () => {}, scene = "done"] of FIGURES) {
        await repositories({ scene, patrol: state, view, color, lang });
        await steps();
        for (const text of await broken(lang)) found.push(`${name}: ${text}`);
        if (process.env.FIGURES && (view === "390" || (view === "1280" && WIDE.includes(name))) && color === "light" && lang === "ja") {
          await page.addStyleTag({ content: ".tools { display: none !important }" });
          await item("repositories").screenshot({ path: `${process.env.FIGURES}/issue-2684-${view}-${name}.png` });
        }
      }
      check(`巡回が崩れない ${view} ${color} ${lang}`, found.length === 0, `${found.length} 件: ${found.slice(0, 4).join(" / ")}`);
    }
  }
}
await repositories();
same("メインに巡回の行を出さない", await patrol("acme/web").count(), 0);
check("今の値と次の時期", /メインと同じ[^]*次: 健全さの見張り 12\/28 15:00/.test(await patrol("acme/api").innerText()));
await change();
same("「メインと同じ」では種類の欄が出ない", await app.locator('[data-part="kinds"]').count(), 0);
await mode("none").click();
same("「巡回しない」では種類の欄が出ない", await app.locator('[data-part="kinds"]').count(), 0);
await mode("pick").click();
same("「選ぶ」で種類が 5 つ出る", await app.locator("[data-kind]").count(), 5);
await act("savePatrol", "acme/api").click();
check("種類が無ければ止める", (await app.getByRole("alert").innerText()).includes("1 つ以上"));
await act("patrolKind", "discover").click();
await page.locator("#f-discover-interval_seconds").fill("14");
await act("savePatrol", "acme/api").click();
await result.waitFor();
check("変更中の値と今の値", /メインと同じ[^]*変更中: 課題発見（/.test(await patrol("acme/api").innerText()));
await change();
same("開き直しても同じ種類と頻度", [await mode("pick").isChecked(), await act("patrolKind", "discover").isChecked(), await page.locator("#f-discover-interval_seconds").inputValue()], [true, true, "14"]);
await repositories();
await press(["patrol", "acme/legacy"], ["patrolMode", "same"], ["savePatrol", "acme/legacy"], ["undo"]);
check("巡回を元に戻す", !(await patrol("acme/legacy").innerText()).includes("変更中"));
await press(["pick", "repositories"], ["addRepo", "acme/batch"]);
await result.waitFor();
check("追加したサブは「巡回しない」", (await patrol("acme/batch").innerText()).includes("巡回しない"));
for (const [state, text] of [["unset", "巡回しない"], ["old", "今までどおり"]]) {
  await repositories({ patrol: state });
  check(`${state} の値`, (await patrol("acme/api").innerText()).includes(text));
}
for (const state of ["old", "stopped", "loading", "unread"]) {
  await repositories({ patrol: state });
  same(`${state} では変えられない`, await act("patrol", "acme/api").count(), 0);
}
await repositories({ scene: "member" });
await change();
same("メンバーは時期だけを読める", await app.locator('[data-act="patrolMode"], [data-act="savePatrol"]').count(), 0);

console.log(failed === 0 ? "OK" : "NG", failed, "errors", errors);
await browser.close();
process.exit(failed === 0 && errors.length === 0 ? 0 : 1);
