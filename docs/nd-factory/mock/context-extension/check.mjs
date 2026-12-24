// 会話の量の上限の延長のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/context-extension/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, innerHeight, innerWidth, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["waiting", "extended", "declined", "late", "failed", "several", "none"];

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

// 1. どの幅・配色・言語・場面でも、横にはみ出さず、入力欄に重ならず、ボタンの高さが 44 px 以上ある
await Promise.all([[360, 740], [639, 800], [640, 800], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const lang of ["ja", "en"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&lang=${lang}&scene=${scene}`);
    const found = await page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const input = box(document.querySelector(".input"));
      const main = box(document.querySelector("main"));
      const toast = document.querySelector(".toasts");
      return {
        over: [...document.querySelectorAll("main, main *")].filter((el) => box(el).right > document.documentElement.clientWidth + 1).length,
        covered: toast !== null && box(toast).bottom > input.top,
        // 640 px 未満は、キーボードが出ていても入力欄まで届かない高さ（ui.css の nd-toasts と同じ、見えている高さの 4 割）に収める
        tall: toast !== null && innerWidth < 640 && box(toast).height > innerHeight * 0.4,
        small: [...document.querySelectorAll(".toasts button")].filter((el) => box(el).height < 44).length,
        top: toast === null ? null : box(toast).top - main.top < input.top - box(toast).bottom,
      };
    });
    const label = `${width} ${color} ${lang} ${scene}`;
    check(`はみ出さず入力欄に重ならない ${label}`, found.over === 0 && !found.covered && !found.tall && found.small === 0, JSON.stringify(found));
    if (found.top !== null) check(`640 px 未満は上、以上は下に出す ${label}`, found.top === width < 640);
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png` });
  }
}));

const page = await newPage(390, 800);
const open = (scene) => page.goto(`${base}?scene=${scene}`);
const ask = page.locator("[data-ask]");
const button = (name) => page.getByRole("button", { name, exact: true });
const result = (kind) => page.locator(`[data-result=${kind}]`);

// 2. 文・ボタン・残り時間が出て、残りが減る
await open("waiting");
const text = await ask.innerText();
check("文が出る", text.includes("会話の量が上限に近づきました。10 万トークン延長しますか？"), text);
check("ボタンが出る", (await button("延長する").count()) === 1 && (await button("延長しない").count()) === 1);
check("残り時間が出る", /残り (3:00|2:5\d)/.test(text), text);
const before = await page.locator("[data-left]").innerText();
await page.waitForFunction((old) => document.querySelector("[data-left]").textContent !== old, before);
check("残りが減る", true);

// 3. キーボードだけで延長でき、フォーカスは出た時に奪わない
await open("waiting");
check("出た時にフォーカスを奪わない", await page.evaluate(() => document.activeElement === document.body));
await page.locator("#text").focus();
await page.keyboard.press("Tab");
await page.keyboard.press("Tab");
check("Tab で「延長する」に着く", await button("延長する").evaluate((el) => el === document.activeElement));
await page.keyboard.press("Enter");
check("送っている間は押せない", await button("延長する").isDisabled());
await result("extended").waitFor();
check("延ばせたことを出す", (await result("extended").innerText()).includes("延長しました"));

// 4. 延長しない・期限の後・送れなかったとき
await open("waiting");
await button("延長しない").click();
await result("declined").waitFor();
check("延長しないと再起動を始めたと出す", (await result("declined").innerText()).includes("再起動を始めました"));
await open("late");
await button("延長する").click();
await result("late").waitFor();
check("期限の後は延長せず、もう始めたと出す", (await result("late").innerText()).includes("もう再起動を始めました"));
await open("failed");
await button("延長する").click();
await page.locator(".error").waitFor();
await button("延長する").click();
await result("extended").waitFor();
check("送れなければ、もう一度押せる", true);

// 5. 期限・ほかの端末の答え・閉じるで消える
await open("waiting");
await page.locator("#soon").click();
await ask.waitFor({ state: "detached" });
check("期限で消える", (await page.locator(".toast").count()) === 0);
await open("waiting");
await page.locator("#other").click();
check("ほかの端末で答えると消える", (await page.locator(".toast").count()) === 0);
await open("waiting");
await button("延長する").focus();
await page.keyboard.press("Escape");
check("Esc で閉じ、フォーカスを入力欄へ戻す", (await page.locator(".toast").count()) === 0 && (await page.locator("#text").evaluate((el) => el === document.activeElement)));

// 6. ほかの知らせと重なっても、期限のある問いを先に出す
await open("several");
check("1 件だけ見せる幅で、問いを先に出す", (await ask.count()) === 1 && (await page.locator("[data-other]").count()) === 0 && (await button("ほか 1 件").count()) === 1);

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
