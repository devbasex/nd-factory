// ローカル検証環境のモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/local-environment/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["running", "preparing", "stopped", "failed", "offline", "none", "remote"];

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};

// 1. どの幅・配色・場面でも、横にはみ出さず、押せる部品は 44 px 以上
await Promise.all([[360, 740, "phone"], [390, 844, "phone"], [768, 1024, "pc"], [1280, 800, "pc"]].map(async ([width, height, view]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const scene of SCENES) {
    await page.goto(`${base}?view=${view}&color=${color}&scene=${scene}`);
    const bad = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("main *")].filter((el) => el.checkVisibility());
      const over = shown.filter((el) => !el.closest("pre") && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1);
      const small = shown.filter((el) => el.matches("button, summary") && (el.getBoundingClientRect().width < 44 || el.getBoundingClientRect().height < 44));
      return [...over, ...small].map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
    });
    const label = `${width}-${color}-${scene}`;
    check(`はみ出さず 44 px 以上 ${label}`, bad.length === 0, bad.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label}.png`, fullPage: true });
  }
}));

// 2. どちらの幅でも、状態の表示と、開く・止める・消すがあり、押すと変わる
for (const [view, width] of [["pc", 1280], ["phone", 390]]) {
  const page = await newPage(width, 844);
  const card = page.getByRole("region", { name: "検証環境" });
  const press = (name) => card.getByRole("button", { name, exact: true }).click();
  const said = () => page.locator("#said").innerText();
  const state = () => card.locator("[data-label]").innerText();
  await page.goto(`${base}?view=${view}&scene=running`);
  check(`${view} 状態を文字で出す`, (await state()).includes("動作中"));
  await press("アプリを開く");
  if (view === "pc") {
    await page.getByRole("button", { name: "この PC で動いている" }).click();
    check("pc 同じ PC では localhost を開く", (await said()).includes("http://shop.localhost:"), await said());
    await press("アプリを開く");
    check("pc 2 回目は聞かない", (await page.locator("dialog[open]").count()) === 0 && (await said()).includes("shop.localhost"));
  } else {
    check("phone 聞かずに Tailscale の URL を開く", (await page.locator("dialog[open]").count()) === 0 && (await said()).includes(".ts.net:"), await said());
  }
  await press("止める");
  check(`${view} 止めるに確認を出さない`, (await page.locator("dialog[open]").count()) === 0 && (await state()).includes("停止中"));
  await press("動かす");
  check(`${view} 動かすと戻る`, (await state()).includes("動作中"));
  await press("消す");
  check(`${view} 消すときだけ確認を出す`, (await page.locator("dialog[open]").innerText()).includes("元に戻せません"));
  await page.locator("dialog[open]").getByRole("button", { name: "やめる" }).click();
  check(`${view} やめると消さない`, (await state()).includes("動作中"));
  await press("消す");
  await page.locator("dialog[open]").getByRole("button", { name: "消す", exact: true }).click();
  check(`${view} 消すと、まだ無い状態に戻る`, (await card.getByRole("button", { name: "AI に作ってもらう" }).count()) === 1);
  await page.close();
}

// 3. 開けないときは押せず、理由と次にすることを出す
const page = await newPage(1280, 800);
for (const [scene, reason] of [["preparing", "組み立てています"], ["stopped", "動かす"], ["failed", "直して"], ["offline", "つながると操作できます"]]) {
  await page.goto(`${base}?scene=${scene}`);
  check(`${scene} では開けず、理由を出す`, (await page.getByRole("button", { name: "アプリを開く" }).isDisabled()) && (await page.locator("main").innerText()).includes(reason));
}
await page.goto(`${base}?scene=remote`);
check("Tailscale の手順と、PC の名前が公開されることを出す", /同じアカウントにログイン[\s\S]*公開の台帳/.test(await page.locator("main").innerText()));

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
