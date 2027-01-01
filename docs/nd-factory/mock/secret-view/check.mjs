// 登録したシークレットの値を見るモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/secret-view/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["hidden", "confirm", "shown", "file", "copied", "edit", "covered", "member", "team", "limit", "error", "fetching", "offline", "empty", "loading", "off"];
// 設計書に載せる写し。場面と幅の組
const KEPT = { pc: ["hidden", "confirm", "shown", "file", "edit", "team", "member"], phone: ["hidden", "confirm", "shown", "file", "edit", "covered", "team", "limit", "error", "offline"] };
const VALUE = "EXAMPLE_ONLY_npm_token_value";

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
const open = (scene, color = "light") => page.goto(`${base}?scene=${scene}&color=${color}`);
const html = () => page.locator("#main").innerHTML();
const has = async (label, word) => check(label, (await html()).includes(word), word);
const lacks = async (label, word) => check(label, !(await html()).includes(word), word);
const press = (name) => page.locator("#main").getByRole("button", { name, exact: true }).first().click();
const count = (name) => page.locator("#main").getByRole("button", { name }).count();

// 1. どの幅・配色・場面でも、はみ出さず、押せる部品が 44 px 以上ある
for (const [name, width, height] of [["small", 360, 740], ["phone", 390, 844], ["tablet", 768, 1024], ["pc", 1280, 800]]) {
  await page.setViewportSize({ width, height });
  for (const color of ["light", "dark"]) {
    for (const scene of SCENES) {
      await open(scene, color);
      const found = await page.evaluate(() => {
        const wide = document.documentElement.clientWidth;
        const seen = [...document.querySelectorAll("#main *")].filter((el) => el.checkVisibility());
        const over = seen.filter((el) => el.getBoundingClientRect().right > wide + 1 || (el.matches("button, p, h1, h2, h3, li") && el.scrollWidth > el.clientWidth + 1));
        const small = seen.filter((el) => el.matches("button, textarea") && (el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44));
        return [...over, ...small].map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
      });
      check(`はみ出さず押せる ${name} ${color} ${scene}`, found.length === 0, found.slice(0, 3).join(" / "));
      if (shots && color === "light" && KEPT[name]?.includes(scene)) {
        // 上端の帯は、実際のフロントに無いので写さない
        await page.addStyleTag({ content: ".mocknote { display: none !important }" });
        await page.screenshot({ path: `${shots}/issue-3500-${name}-${scene}.webp` });
      }
    }
  }
}

// 2. 伏せた形から、追加認証を通すと見え、もう一度押すと伏せる。続けて別の値を見るときは求めない
await open("hidden");
await lacks("確かめる前は値が無い", VALUE);
const mask = () => page.locator("#value").evaluate((el) => [el.textContent, el.getBoundingClientRect().height].join());
const short = await mask();
await press("NPM_TOKEN の値を表示");
await lacks("確かめている間も値が無い", VALUE);
await press("（モック）指紋で答えた");
await has("確かめると見える", VALUE);
await press("NPM_TOKEN の値を隠す");
await lacks("もう一度押すと伏せる", VALUE);
await page.locator("[data-id=aws]").click();
check("伏せた形は、値の長さと行数によらず同じ", (await mask()) === short);
await press("AWS_CONFIG_FILE の値を表示");
check("別の値では求めない", (await page.getByRole("dialog").count()) === 0);
await has("別の値も見える", "sso_start_url");

// 3. 値を見せずにコピーするときも、先に確かめる
await open("hidden");
await press("コピー");
check("コピーの前に確かめる", (await page.getByRole("dialog").count()) === 1);
await press("（モック）指紋で答えた");
await has("コピーした", "コピーしました");
await lacks("コピーでは値を見せない", VALUE);

// 4. 入れ替えは空の欄で始まり、今の値を選んだときだけ確かめる
await open("hidden");
await press("値を入れ替える");
check("空の欄で始まる", (await page.locator("#text").inputValue()) === "");
check("空の欄では確かめない", (await page.getByRole("dialog").count()) === 0);
await press("今の値を入れて直す");
await press("（モック）指紋で答えた");
check("今の値が入る", (await page.locator("#text").inputValue()) === VALUE);
check("変えるまで入れ替えられない", await page.getByRole("button", { name: "入れ替える", exact: true }).isDisabled());
await page.locator("#text").fill(`${VALUE}_2`);
check("変えると入れ替えられる", await page.getByRole("button", { name: "入れ替える", exact: true }).isEnabled());

// 5. 1 分で伏せる
await page.clock.install();
await open("hidden");
await press("NPM_TOKEN の値を表示");
await press("（モック）指紋で答えた");
await page.clock.runFor(59_000);
await has("59 秒では見えている", VALUE);
await page.clock.runFor(2_000);
await lacks("1 分で伏せる", VALUE);

// 6. 見られない人とトグルが Off の間は、目のアイコンも「コピー」も無い
for (const scene of ["member", "off"]) {
  await open(scene);
  check(`${scene}: 目のアイコンとコピーが無い`, (await count(/の値を表示/)) + (await count(/コピー/)) === 0);
}
await open("offline");
check("オフラインでは押せない", await page.getByRole("button", { name: "NPM_TOKEN の値を表示" }).isDisabled());

await browser.close();
console.log(failed || errors.length ? "NG" : "OK", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
