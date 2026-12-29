// つながらない PC の診断を渡すのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/pc-diagnosis/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["list", "guide", "terminal", "pasted", "code", "broken", "sent", "nosession", "offline", "old", "online", "rested"];
const GUIDE = '[data-part="pc-diagnosis"]';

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

// 1. どの幅・配色・場面でも、横にはみ出さず、押せる部品が 44 px 以上ある
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&scene=${scene}`);
    const bad = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => {
        const { right, height } = el.getBoundingClientRect();
        return right > document.documentElement.clientWidth + 1 || (el.matches("a, button, select, textarea") && height < 44);
      })
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    check(`${width} ${color} ${scene}`, bad.length === 0, bad.join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${scene}-${width}-${color}.webp`, fullPage: true });
  }
}));

const page = await newPage(1280, 800);
const open = (scene, os = "macos") => page.goto(`${base}?scene=${scene}&os=${os}`);

// 2. 案内は、受信が途絶えた PC の行にだけ出る
for (const [scene, count] of [["guide", 1], ["online", 0], ["rested", 0], ["old", 0]]) {
  await open(scene);
  check(`案内の数 ${scene}`, (await page.locator(GUIDE).count()) === count);
}
await open("list");
check("一覧の入口は、受信が途絶えた PC にだけある", (await page.locator('[data-row="offline"] [data-open]').count()) === 1 && (await page.locator('[data-row="online"] [data-open]').count()) === 0);

// 3. 一覧から案内へ移り、コマンドは 1 つだけ出る。OS が分からなければ、選んでから出る
await page.click("[data-open]");
check("コマンドは 1 つ", (await page.locator("[data-command]").count()) === 1);
check("貼り付けるまで渡せない", await page.locator("[data-send]").isDisabled());
await open("guide", "unknown");
check("OS を選ぶまでコマンドを出さない", (await page.locator("[data-command]").count()) === 0);
await page.click('[data-os="linux"]');
check("選んだ OS のコマンドを出す", (await page.locator("[data-command]").textContent()).includes(".local/state"));

// 4. 貼り付けた文のうち、診断の範囲だけを渡す
await open("terminal");
await page.click("[data-paste]");
const preview = await page.locator("[data-preview]").textContent();
check("範囲の外の行（名前の入ったプロンプト）を渡さない", !preview.includes("taro") && preview.includes("PC-11"));
await page.click("[data-send]");
const sent = await page.locator("main").textContent();
check("渡した文に、名前が無く原因がある", !sent.includes("taro") && sent.includes("PC-11"));

// 5. 番号だけでも渡せる。読めない貼り付け・渡せるセッションが無いとき・オフラインでは渡せない
await open("guide");
await page.fill("#paste", "pc-21");
check("番号だけで渡せる", await page.locator("[data-send]").isEnabled());
for (const scene of ["broken", "offline"]) {
  await open(scene);
  check(`渡せない ${scene}`, await page.locator("[data-send]").isDisabled());
}
await open("nosession");
check("渡せるセッションが無ければ、直し方で直すと出す", (await page.locator("[data-send]").count()) === 0 && (await page.locator(GUIDE).textContent()).includes("直し方"));

await browser.close();
console.log(failed === 0 && errors.length === 0 ? "OK" : "NG", failed + errors.length, "errors", errors);
process.exitCode = failed === 0 && errors.length === 0 ? 0 : 1;
