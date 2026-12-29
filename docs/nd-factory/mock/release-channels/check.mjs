// リリースチャンネルのモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/release-channels/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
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
const app = page.locator("#app");
const open = (scene, view, color = "light") => page.goto(`${base}?scene=${scene}&view=${view}&color=${color}`);
const button = (name) => app.getByRole("button", { name, exact: true });
const text = () => app.innerText();

// はみ出し・44 px に足りない押す所・axe の違反を集める
const broken = async () => {
  const found = await page.evaluate(() => {
    const right = document.querySelector("#app").getBoundingClientRect().right + 1;
    const seen = [...document.querySelectorAll("#app *")].filter((el) => el.checkVisibility());
    const name = (el) => `${el.tagName}: ${el.textContent.trim().slice(0, 40)}`;
    const small = (el) => Math.min(el.getBoundingClientRect().height, el.getBoundingClientRect().width) < 43.5;
    return [
      ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["ページに横のスクロール"] : []),
      ...seen.filter((el) => el.getBoundingClientRect().right > right).map((el) => `はみ出し ${name(el)}`),
      ...seen.filter((el) => ["BUTTON", "SUMMARY"].includes(el.tagName) && small(el)).map((el) => `小さい ${name(el)}`),
    ];
  });
  const axe = await new AxeBuilder({ page }).include("#app").analyze();
  return [...found, ...axe.violations.map(({ id, nodes }) => `axe ${id} ${nodes[0].html.slice(0, 80)}`)];
};

await open("dev", "pc");
const scenes = await page.locator("#scene option").evaluateAll((els) => els.map((el) => el.value));
for (const [view, width, height] of [["pc", 1280, 800], ["phone", 390, 844]]) {
  await page.setViewportSize({ width, height });
  // 1. すべての場面と明暗で崩れない
  for (const color of ["light", "dark"]) for (const scene of scenes) {
    await open(scene, view, color);
    const found = await broken();
    check(`崩れない ${view} ${color} ${scene}`, found.length === 0, found.slice(0, 3).join(" / "));
    if (shots && color === "light") {
      await page.addStyleTag({ content: ".tools { display: none !important }" });
      await page.screenshot({ path: `${shots}/issue-2695-${view}-${scene}.webp`, fullPage: true });
    }
  }

  // 2. 替えられるときは 1 回押すだけで替わり、PC ごとの進み具合が出る
  await open("dev", view);
  await button("安定版に替える").click();
  check(`${view} 1 回で替わる`, (await text()).includes("安定版に替えています") && (await button("安定版に替える").count()) === 0);
  check(`${view} つながらない PC も出る`, (await text()).includes("次につながると替わります"));

  // 3. 安定版からは、最新版に替えられる。戻せない期間があることを先に書く
  await open("stable", view);
  check(`${view} 戻せない期間を先に書く`, (await text()).includes("安定版に戻せない期間ができることがあります"));
  await button("最新版に替える").click();
  check(`${view} 最新版に替わる`, (await button("安定版に替える").count()) === 1);

  // 4. 替えられないときは、押せない形にして、理由と次にいつ替えられるかをボタンの説明に結ぶ
  for (const [scene, word] of [["blocked", "次の安定版が出ると替えられます"], ["none", "最初の安定版が出ると選べます"], ["unsent", "送り終えると替えられます"], ["offline", "つながると替えられます"]]) {
    await open(scene, view);
    const to = button("安定版に替える");
    const why = await page.locator(`#${await to.getAttribute("aria-describedby")}`).innerText();
    check(`${view} 替えられない ${scene}`, (await to.isDisabled()) && why.includes(word), why);
  }
}

await browser.close();
console.log(failed || errors.length ? "NG" : "OK", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
