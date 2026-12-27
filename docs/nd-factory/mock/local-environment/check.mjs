// ローカル検証環境のモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/local-environment/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["running", "shared", "preparing", "stopped", "idle", "linked", "rested", "storage", "nospace", "failed", "offline", "none", "remote"];
const PAGES = ["project", "machine"];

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
  for (const at of PAGES) for (const color of ["light", "dark"]) for (const scene of SCENES) {
    await page.goto(`${base}?page=${at}&view=${view}&color=${color}&scene=${scene}`);
    const bad = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("main *")].filter((el) => el.checkVisibility());
      const over = shown.filter((el) => !el.closest("pre") && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1);
      const small = shown.filter((el) => el.matches("button, summary") && (el.getBoundingClientRect().width < 44 || el.getBoundingClientRect().height < 44));
      return [...over, ...small].map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`);
    });
    const label = `${width}-${at}-${color}-${scene}`;
    check(`はみ出さず 44 px 以上 ${label}`, bad.length === 0, bad.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label}.png`, fullPage: true });
  }
}));

// 2. どちらの幅でも、プロジェクトのカードと所有PC のページの両方に、状態・開く・止める・動かす・消すとメモリがあり、押すと変わる
const REASONS = { stopped: /^止めました。/, idle: /^1 時間使わなかったので、止めました。/, linked: /^最後のセッションが止まったので、止めました。/ };
for (const at of PAGES) for (const [view, width] of [["pc", 1280], ["phone", 390]]) {
  const where = `${at} ${view}`;
  const page = await newPage(width, 844);
  const card = page.getByRole("region", { name: "検証環境", exact: true });
  const press = (name) => card.getByRole("button", { name, exact: true }).click();
  const said = () => page.locator("#said").innerText();
  const state = () => card.locator("[data-label]").innerText();
  const dialogs = () => page.locator("dialog[open]").count();
  // メモリの行の次の要素が、そのボタンの並びであること
  const memoryBy = (name) => card.locator("[data-memory] + .acts").getByRole("button", { name, exact: true }).count();
  await page.goto(`${base}?page=${at}&view=${view}&scene=running`);
  check(`${where} 状態を文字で出す`, (await state()).includes("動作中"));
  check(`${where} 止めるのそばに使用中のメモリ`, (await memoryBy("止める")) === 1 && /メモリ [\d.]+ GB を使っています/.test(await card.innerText()));
  await press("アプリを開く");
  if (view === "pc") {
    await page.getByRole("button", { name: "この PC で動いている" }).click();
    // ダイアログの close は、押した後に遅れて届く
    await page.locator("#said:not([hidden])").waitFor();
    check(`${where} 同じ PC では localhost を開く`, (await said()).includes("http://shop.localhost:"), await said());
    await press("アプリを開く");
    check(`${where} 2 回目は聞かない`, (await dialogs()) === 0 && (await said()).includes("shop.localhost"));
  } else {
    check(`${where} 聞かずに Tailscale の URL を開く`, (await dialogs()) === 0 && (await said()).includes(".ts.net:"), await said());
  }
  await press("止める");
  check(`${where} 止めるに確認を出さない`, (await dialogs()) === 0 && (await state()).includes("停止中"));
  check(`${where} 本人が止めたら、使わなかったとは出さない`, REASONS.stopped.test(await card.locator("[data-reason]").innerText()));
  check(`${where} 動かすのそばにメモリ`, (await memoryBy("動かす")) === 1);
  await press("動かす");
  check(`${where} 動かすと戻る`, (await state()).includes("動作中"));
  await press("消す");
  check(`${where} 消すときだけ確認を出す`, (await page.locator("dialog[open]").innerText()).includes("元に戻せません"));
  await page.locator("dialog[open]").getByRole("button", { name: "やめる" }).click();
  check(`${where} やめると消さない`, (await state()).includes("動作中"));
  await press("消す");
  await page.locator("dialog[open]").getByRole("button", { name: "消す", exact: true }).click();
  await card.locator("[data-label]").waitFor({ state: "detached" });
  check(`${where} 消すと、まだ無い状態に戻る`, (await card.getByRole("button", { name: "AI に作ってもらう" }).count()) === 1);
  const texts = [];
  for (const [scene, reason] of Object.entries(REASONS)) {
    await page.goto(`${base}?page=${at}&view=${view}&scene=${scene}`);
    const text = await card.locator("[data-reason]").innerText();
    texts.push(text);
    check(`${where} ${scene} の理由と、データが残ること`, reason.test(text) && text.includes("データは残っています"), text);
  }
  check(`${where} 3 つの理由は違う文`, new Set(texts).size === 3, texts.join(" / "));
  await page.close();
}

// セッションの停止に連れて止まるのは、最後のセッションのときだけ
for (const [view, width] of [["pc", 1280], ["phone", 390]]) {
  const page = await newPage(width, 844);
  for (const [scene, said, state] of [["running", "セッションを止めました。検証環境も止めました。", "停止中"], ["shared", "セッションを止めました。", "動作中"]]) {
    await page.goto(`${base}?view=${view}&scene=${scene}`);
    await page.getByRole("button", { name: "セッションを止める" }).click();
    const card = page.getByRole("region", { name: "検証環境", exact: true });
    check(`${view} ${scene} でセッションを止める`, (await page.locator("#said").innerText()) === said && (await card.locator("[data-label]").innerText()).includes(state) && (await page.locator("dialog[open]").count()) === 0);
  }
  await page.close();
}

// 3. 開けないときは押せず、理由と次にすることを出す
const page = await newPage(1280, 800);
for (const [scene, reason] of [["preparing", "組み立てています"], ["stopped", "動かす"], ["nospace", "あと 3 GB"], ["failed", "直して"], ["offline", "つながると操作できます"]]) {
  await page.goto(`${base}?scene=${scene}`);
  check(`${scene} では開けず、理由を出す`, (await page.getByRole("button", { name: "アプリを開く" }).isDisabled()) && (await page.locator("main").innerText()).includes(reason));
}
await page.goto(`${base}?scene=nospace`);
check("空きが足りないときは動かせない", await page.getByRole("button", { name: "動かす", exact: true }).isDisabled());
await page.goto(`${base}?scene=remote`);
check("Tailscale の手順と、PC の名前が公開されることを出す", /同じアカウントにログイン[\s\S]*公開の台帳/.test(await page.locator("main").innerText()));

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
