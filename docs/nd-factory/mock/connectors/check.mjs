// コネクタのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/connectors/index.html [写しを書くディレクトリ]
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
const open = (query) => page.goto(`${base}?${new URLSearchParams(query)}`);
const app = page.locator("#app");
const press = (name) => app.getByRole("button", { name, exact: true }).first().click();
const text = () => app.innerText();
const stateOf = (id) => app.locator(`[data-svc="${id}"]`).getAttribute("data-state");
const count = async () => Number(await page.locator("#count").innerText());
const PLACES = { me: "/me", projects: "/p/acme-web/settings", team: "/t/acme" };

// 1. 3 か所 × 4 つの様子 × PC とスマートフォンの幅 × 明暗で、はみ出さず、押す所が 44 px 以上あり、axe の違反が無い
const broken = () => page.evaluate(() => {
  const box = document.querySelector("#app").getBoundingClientRect();
  const seen = [...document.querySelectorAll("#app *")].filter((el) => el.checkVisibility());
  const name = (el) => `${el.tagName}.${el.className}: ${el.textContent.trim().slice(0, 40)}`;
  return [
    ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
    ...seen.filter((el) => el.getBoundingClientRect().right > box.right + 1).map((el) => `はみ出し ${name(el)}`),
    ...seen.filter((el) => el.tagName === "BUTTON" && el.getBoundingClientRect().height < 43.5).map((el) => `低いボタン ${name(el)}`),
  ];
});
for (const [view, height] of [["1280", 800], ["390", 844]]) {
  await page.setViewportSize({ width: Number(view), height });
  for (const color of ["light", "dark"]) {
    const found = [];
    for (const scene of ["none", "ready", "reauth", "stopped"]) {
      for (const [place, url] of Object.entries(PLACES)) {
        for (const item of ["connectors", "secrets"]) {
          await open({ scene, view, color, url: `${url}?item=${item}` });
          const label = `${place}-${item}-${scene}`;
          for (const line of await broken()) found.push(`${label}: ${line}`);
          const axe = await new AxeBuilder({ page }).include("#app").analyze();
          for (const { id, nodes } of axe.violations) found.push(`${label}: axe ${id} ${nodes[0].html.slice(0, 80)}`);
          if (shots) await page.screenshot({ path: `${shots}/${view}-${color}-${label}.png`, fullPage: true });
        }
      }
    }
    check(`崩れない ${view} ${color}`, found.length === 0, `${found.length} 件: ${found.slice(0, 4).join(" / ")}`);
  }
}
await page.setViewportSize({ width: 1280, height: 800 });

// 2. 4 つの様子が、アカウントとチームで見分けられる
for (const [scene, slack] of [["none", "none"], ["ready", "ready"], ["reauth", "reauth"], ["stopped", "stopped"]]) {
  for (const url of [PLACES.me, PLACES.team]) {
    await open({ scene, url: `${url}?item=connectors` });
    same(`様子 ${scene} ${url}`, await stateOf("slack"), slack);
    same(`9 種類が並ぶ ${scene} ${url}`, await app.locator("[data-svc]").count(), 9);
  }
}
await open({ scene: "stopped", url: "/me?item=connectors" });
same("止められた種類には、つなぐボタンを出さない", await app.locator('[data-svc="slack"] button').count(), 0);
await open({ scene: "ready", role: "member", url: "/t/acme?item=connectors" });
same("メンバーには、チームの上限を変える操作を出さない", await app.locator("[data-svc] button").count(), 0);

// 3. 会話からの押す回数（設計書の「押す回数」の表）
await open({ scene: "none" });
await press("OT アカウントと設定");
await press("コネクタ");
await press("Notionをつなぐ");
await press("許可した");
same("つなぐ", [await count(), await stateOf("notion")], [4, "ready"]);
await open({ scene: "reauth" });
await press("OT アカウントと設定");
await press("コネクタ");
await press("Slackをつなぎ直す");
await press("許可した");
same("つなぎ直す", [await count(), await stateOf("slack")], [4, "ready"]);
await open({ scene: "none" });
await press("OT アカウントと設定");
await press("シークレット");
same("シークレットのページは今と同じ 2 回で開く", [await count(), await page.locator("#url").innerText()], [2, "/me?item=secrets"]);

// 4. サービスの名前から、使える方法と勧める方へ着ける
for (const [word, ways] of [["slack", ["コネクタ", "シークレット"]], ["aws", ["コネクタ", "クラウドの連携", "シークレット"]], ["openai", ["シークレット"]]]) {
  await open({ scene: "none", url: "/me" });
  await page.locator("#find").fill(word);
  const rows = app.locator('[data-part="ways"] > li');
  same(`探す ${word}`, await rows.locator("strong").allInnerTexts(), ways);
  check(`先頭を勧める ${word}`, (await rows.first().innerText()).includes("おすすめ"));
  await rows.first().getByRole("button").click();
  check(`開く ${word}`, (await app.locator('[data-open="true"]').innerText()).startsWith(ways[0]));
}
await open({ scene: "none", url: "/me" });
await page.locator("#find").fill("redmine-x");
check("一覧に無いものは、シークレットへ案内する", (await text()).includes("シークレットに登録できます"));

// 5. 「コネクタ」と「シークレット」の両方に 1 文の案内があり、互いに移れる
for (const url of Object.values(PLACES)) {
  await open({ scene: "ready", url: `${url}?item=connectors` });
  check(`案内 コネクタ ${url}`, (await text()).includes("nd-factory がログインを保ち、AI が道具として使います"));
  await app.locator('[data-part="guide"] button').click();
  check(`案内 シークレット ${url}`, (await text()).includes("渡した値は AI からも読めます"));
  same(`移る ${url}`, await page.locator("#url").innerText(), `${url}?item=secrets`);
}

// 6. ログインの型は、Google のログインを渡さないと書き、切断とプロジェクトごとの使う・使わないができる
await open({ scene: "none", url: "/me?item=connectors" });
await press("バクラクをつなぐ");
check("Google のログインは渡さない", (await text()).includes("Google のログインは渡しません"));
await press("このログインを預ける");
same("預けると接続済みになる", await stateOf("bakuraku"), "ready");
await press("バクラクの設定を変更");
await press("切断する");
same("切断できる", await stateOf("bakuraku"), "none");
await open({ scene: "ready", url: "/p/acme-web/settings?item=connectors" });
await app.getByLabel("Slack", { exact: true }).uncheck();
check("プロジェクトで外せる", (await text()).includes("次の呼び出しから効きます"));

console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
await browser.close();
process.exitCode = failed || errors.length ? 1 : 0;
