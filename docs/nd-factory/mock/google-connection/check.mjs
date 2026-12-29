// Google につなぐページのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/google-connection/index.html [画像を書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, URLSearchParams, console, document, process */
import { createRequire } from "node:module";
import { join } from "node:path";

const fromWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { chromium } = fromWeb("@playwright/test");
const { AxeBuilder } = fromWeb("@axe-core/playwright");
const [, , base, shots] = process.argv;
const VIEWS = { pc: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
page.setDefaultTimeout(5000);
let failed = 0;
const check = (label, found) => {
  if (found.length > 0) failed += 1;
  console.log(found.length === 0 ? "OK" : "NG", label, found.join(" / "));
};
const broken = () => page.evaluate(() => [
  ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ["横のはみ出し"] : []),
  ...[...document.querySelectorAll("#app a")].filter((el) => el.getBoundingClientRect().height < 43.5).map((el) => `低い: ${el.textContent}`),
]);

await page.goto(base);
const scenes = await page.locator("#scene option").evaluateAll((options) => options.map(({ value }) => value));
for (const scene of scenes) {
  for (const [view, size] of Object.entries(VIEWS)) {
    await page.setViewportSize(size);
    for (const color of ["light", "dark"]) {
      await page.goto(`${base}?${new URLSearchParams({ scene, color })}`);
      const { violations } = await new AxeBuilder({ page }).include("#app").analyze();
      const pasted = await page.locator("#app input, #app textarea").count();
      check(`${scene} ${view} ${color}`, [...(await broken()), ...violations.map(({ id }) => id), ...(pasted > 0 ? ["貼り付ける欄がある"] : [])]);
      if (shots && color === "light") await page.screenshot({ path: join(shots, `issue-3119-${view}-${scene}.webp`) });
    }
  }
}

// 会話の URL を 1 回押し、Google で許可すれば、つながる
await page.goto(`${base}?scene=chat`);
await page.locator("#app a").first().click();
await page.getByRole("link", { name: "Google で許可した（モックの操作）" }).click();
check("URL を開いて許可するとつながる", (await page.locator("#app h1").innerText()) === "Google につながりました" ? [] : ["つながっていない"]);

await browser.close();
process.exitCode = failed > 0 ? 1 : 0;
