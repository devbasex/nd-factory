// セッションの一時停止のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/session-pause/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["running", "paused", "list", "progress", "failed", "reboot"];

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

// 1. どの幅・配色・場面でも、「⋯」を開いても、横にはみ出さない
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const scene of SCENES) for (const opened of [false, true]) {
    await page.goto(`${base}?color=${color}&scene=${scene}`);
    if (opened && scene !== "list") await page.locator("[data-menu]").click();
    const over = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    const label = `${width} ${color} ${scene}${opened ? " menu" : ""}`;
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp`, fullPage: true });
  }
}));

const page = await newPage(390, 800);
let dialogs = 0;
page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
const open = (query) => page.goto(`${base}?${query}`);
const text = () => page.locator("main").innerText();
const menuItems = async () => (await page.locator(".menu button").allInnerTexts()).map((t) => t.trim());
const headState = () => page.locator("[data-head-state]").innerText();

// 2. 動いているときの「⋯」の「セッション」に一時停止があり、押すと確認を出さずに一時停止中になる
await open("scene=running");
await page.locator("[data-menu]").click();
const running = await menuItems();
check("動いているときに一時停止を出す", running.includes("一時停止") && !running.includes("再開"), running.join(","));
check("再起動・一時停止・停止の順に並ぶ", running.indexOf("再起動") < running.indexOf("一時停止") && running.indexOf("一時停止") < running.indexOf("停止"), running.join(","));
check("長く止めるなら停止と添える", (await text()).includes("長く止めるなら停止"));
await page.locator(".menu").getByRole("button", { name: "一時停止" }).click();
check("一時停止に確認を出さない", dialogs === 0 && (await page.locator("dialog[open]").count()) === 0);
check("状態が一時停止中と出る", (await headState()).includes("一時停止中"), await headState());
check("停止中と取り違えない", (await page.locator("[data-head-state] .state").getAttribute("data-kind")) === "paused" && !(await headState()).includes("■"));

// 3. 一時停止中の「⋯」は再開・停止・削除で、一時停止・シークレットを渡すを出さない
await page.locator("[data-menu]").click();
const paused = await menuItems();
check("一時停止中に再開・停止・削除を出す", ["再開", "停止", "削除"].every((name) => paused.includes(name)), paused.join(","));
check("一時停止中に一時停止とシークレットを渡すを出さない", !paused.includes("一時停止") && !paused.includes("シークレットを渡す"), paused.join(","));
await page.locator("[data-menu]").click();

// 4. 一時停止中に送った文と承認の答えは待たせ、再開すると渡す（黙って消さない）
await page.locator("[data-send]").click();
await page.locator("[data-approve]").click();
check("送った文と答えを待たせると出す", (await page.locator("[data-held]").count()) === 2);
await page.locator("[data-later]").click();
check("30 分を超えたら停止を案内する", (await text()).includes("30 分を超える"));
await page.locator(".head").getByRole("button", { name: "再開" }).click();
check("再開すると動いている", (await headState()).includes("動いています"));
check("待たせていたものを渡したと出す", (await text()).includes("待たせていた 2 件を渡しました"), await text());

// 5. 一時停止から停止すると、再開してから区切って停止する
await open("scene=paused");
await page.locator("[data-menu]").click();
await page.locator(".menu").getByRole("button", { name: "停止", exact: true }).click();
check("一時停止から停止できる", (await text()).includes("再開してから、区切って停止します"), await text());

// 6. 一覧で、一時停止中を停止中・失敗・切断と見分ける
await open("scene=list");
const kinds = await page.locator(".rows .state").evaluateAll((els) => els.map((el) => `${el.dataset.kind}:${el.textContent}`));
check("一覧に一時停止中を出す", kinds.some((k) => k.startsWith("paused:") && k.includes("一時停止中")), kinds.join(","));
check("一時停止中の印と言葉がほかと違う", new Set(kinds.map((k) => k.split(":")[1])).size === kinds.length, kinds.join(","));

// 7. 進捗は止めた時点の値だと添える。片方だけ失敗したら戻して知らせる。再起動の後は停止中から再開する
await open("scene=progress");
check("進捗に止めた時点の値と添える", (await page.locator("[data-frozen]").count()) === 1);
await open("scene=failed");
check("片方の失敗で戻したと出す", (await text()).includes("動かし直しました"));
await open("scene=reboot");
check("再起動の後は停止中と出す", (await headState()).includes("停止中"));
await page.locator("main").getByRole("button", { name: "再開" }).click();
check("停止中から再開できる", (await headState()).includes("動いています"));

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
