// ミッションシナリオのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/mission-scenarios/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global Buffer, URL, console, document, localStorage, location, process, sessionStorage */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;

const browser = await chromium.launch();
const errors = [];
const newPage = async (viewport) => {
  const created = await browser.newPage({ viewport });
  created.setDefaultTimeout(5000);
  created.on("pageerror", (error) => errors.push(error.message));
  return created;
};
const page = await newPage({ width: 390, height: 844 });
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = async (query, on = page) => {
  await on.goto(`${base}?${query}`);
  await on.locator("#main > *").first().waitFor();
};
const card = (name) => page.getByRole("region", { name, exact: true });
const press = (name) => page.getByRole("button", { name, exact: true }).first().click();
const pick = (label) => page.locator(".choices button").filter({ hasText: label }).first().click();
// スマートフォンの幅で、「⋯」から一覧を開いて選ぶ
const pickScenario = async (label) => {
  await page.locator("[data-act=menu]").click();
  await page.locator("[data-start]").filter({ hasText: label }).click();
};
const text = () => page.locator("#main").innerText();

// 1. どの幅・配色・場面・段でも、横にはみ出さない
const STEPS = { start: 1, setup: 6, project: 11, secret: 4 };
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const own = await newPage({ width, height });
  for (const color of ["light", "dark"]) {
    for (const [scenario, count] of Object.entries(STEPS)) {
      for (let step = 0; step < count; step += 1) {
        await open(`scenario=${scenario}&step=${step}&color=${color}`, own);
        const over = await own.evaluate(() => {
          const wide = document.documentElement.clientWidth;
          return [...document.querySelectorAll("body *")].filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > wide + 1).map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
        });
        check(`はみ出さない ${width} ${color} ${scenario} ${step}`, over.length === 0, over.slice(0, 3).join(" / "));
        if (shots) await own.screenshot({ path: `${shots}/${width}-${color}-${scenario}-${step}.png`, fullPage: true });
      }
    }
  }
  await own.close();
}));

// 2. サブパネルに、作るもののシナリオと、設定のミッションシナリオが並び、メインパネルには出ない。「作りたいもの」の欄は、行を選んだときにだけ出る
const pc = await newPage({ width: 1280, height: 800 });
await open("", pc);
check("サブパネルに 2 つの一覧が並ぶ", (await pc.getByRole("region", { name: "設定を進める", exact: true }).locator("[data-start]").count()) === 3 && (await pc.getByRole("region", { name: "新しく作成", exact: true }).locator("[data-make]").count()) === 3);
check("メインパネルに一覧が無い", (await pc.locator("#main").locator("[data-start], [data-make]").count()) === 0);
check("選ぶ前は、作りたいものの欄が無い", (await pc.locator("#sub textarea").count()) === 0);
await pc.locator("[data-make]").first().click();
check("選ぶと、作りたいものの欄が出る", (await pc.locator("#sub textarea").count()) === 1);
await pc.close();
await open("");
check("スマートフォンの幅では、初めは一覧を出さない", !(await page.locator("#sub").isVisible()));
await pickScenario("初期設定");
check("スマートフォンの幅でも「⋯」から始められ、会話へ戻る", !(await page.locator("#sub").isVisible()) && (await text()).includes("/nd-factory:setup"));
await open("");

// 3. シークレットの登録とテスト。値は、登録した後にどこにも残らない
const VALUE = "sample-value-2116";
const register = async () => {
  await page.locator("#secretValue").fill(VALUE);
  await page.locator("[data-act=register]").click();
};
const left = () => page.evaluate((value) => {
  const fields = [...document.querySelectorAll("input, textarea")].map((el) => el.value);
  return [document.documentElement.outerHTML, ...fields, JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href].some((part) => part.includes(value));
}, VALUE);
await pickScenario("シークレットの登録とテスト");
await pick("npm");
await pick("acme-web");
check("値が空なら登録できない", await page.locator("[data-act=register]").isDisabled());
await page.locator("#secretValue").fill(VALUE);
await press("値を表示");
check("目のボタンで、入力した値を見せる", (await page.locator("#secretValue").getAttribute("type")) === "text");
await register();
check("登録して接続を確認し、終わる", (await text()).includes("NPM_TOKEN: 登録済み・接続できました") && (await card("終わり").count()) === 1);
check("値が、ページ・端末の保存・URL に残らない", !(await left()));

// 4. 接続できないときは、理由と次にすることを出し、やり直せる
for (const [result, title] of [["invalid", "値が違うか、無効になっています"], ["expired", "期限が切れています"], ["forbidden", "権限が足りません"], ["network", "接続先に届きませんでした"]]) {
  await open(`scenario=secret&step=2&result=${result}`);
  await register();
  const again = result === "invalid" || result === "expired";
  check(`${result}: 理由を出し、${again ? "値を入れ直せる" : "値の入れ直しを勧めない"}`, (await card("接続の確認").innerText()).includes(title) && (await page.getByRole("button", { name: "値を入れ直す" }).count()) === (again ? 1 : 0));
  await press(again ? "値を入れ直す" : "もう一度確認");
  if (again) await register();
  check(`${result}: やり直すと終わる`, (await text()).includes("接続できました") && !(await left()));
}

// 5. 種類ごとの違い
await open("scenario=secret");
await pick("Kubernetes");
await pick("acme-web");
check("ファイルの値は、複数行の欄とファイルの選択で受ける", (await page.locator("textarea#secretValue").count()) === 1 && (await page.locator("#secretFile").count()) === 1);
await page.locator("#secretFile").setInputFiles({ name: "config", mimeType: "text/plain", buffer: Buffer.from(VALUE) });
await page.locator("[data-act=register]:enabled").click();
check("ファイルの値も、登録して接続を確認する", (await text()).includes("KUBECONFIG: 登録済み・接続できました") && !(await left()));
await open("scenario=secret");
await pick("AWS");
await pick("acme-web");
await page.locator("#secretValue").fill(VALUE);
check("AWS は、開始 URL とリージョンの 2 つがそろうまで登録できない", await page.locator("[data-act=register]").isDisabled());
await page.locator("#secretRegion").fill("us-west-2");
await page.locator("[data-act=register]:enabled").click();
await press("セッションを開いてログイン");
check("AWS は、ログインの後に確認する", (await text()).includes("AWS_CONFIG_FILE: 登録済み・接続できました") && !(await left()));
await open("scenario=secret");
await pick("PyPI");
await pick("acme-web");
await register();
check("確認の方法が無い種類は、未確認と出す", (await text()).includes("接続は未確認") && !(await text()).includes("接続できました"));
await open("scenario=secret");
await pick("npm");
await pick("acme-api");
await register();
check("動いているセッションが無ければ、登録だけで終わる", (await text()).includes("NPM_TOKEN を登録しました") && !(await text()).includes("接続できました"));

// 6. プロジェクトの追加を終わりまで
await open("");
await pickScenario("プロジェクトの追加");
await pick("新しいチームを作る");
await pick("acme/acme-shop");
await pick("acme/acme-docs");
await page.locator("#project").fill("shop <b>");
await press("確定して作成");
await pick("登録する");
await pick("npm");
await register();
await pick("今は決めない");
await pick("この文で始める");
const added = await text();
check("プロジェクトの追加が、セッションの開始と接続の確認まで進む", added.includes("プロジェクト shop <b> を作成しました") && added.includes("NPM_TOKEN: 登録済み・接続できました") && (await card("終わり").count()) === 1, added.slice(-300));

// 7. 初期設定は、済んだものを飛ばし、途中でやめても残りから続ける
await open("");
await pickScenario("初期設定");
check("済んだものは問わない", (await card("残っている設定").getByRole("checkbox").count()) === 3);
await press("始める");
await pick("Asia/Tokyo");
await press("ここでやめる");
await pickScenario("初期設定");
check("やめた後は、残りだけを出す", (await card("残っている設定").getByRole("checkbox").count()) === 2);
await press("始める");
await press("通知の設定を開く");
await pick("Slack");
await register();
check("初期設定が終わりまで進む", (await card("終わり").count()) === 1);
// 会話の途中でも選べる
await pickScenario("初期設定");
check("すべて済んだら、残りが無いと出す", (await text()).includes("残っている設定はありません"));

await browser.close();
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
