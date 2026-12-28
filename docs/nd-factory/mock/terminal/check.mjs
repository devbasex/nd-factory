// ターミナルパネルのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/terminal/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["panel", "menu", "paste", "reconnect", "ended", "stopped", "offline", "pcoffline", "denied"];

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

// 1. どの幅・配色・場面でも、窓の横にはみ出さない（端末の中の横のスクロールは除く）
await Promise.all([[390, 800], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  const view = width < 640 ? "phone" : "pc";
  for (const color of ["light", "dark"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&scene=${scene}&view=${view}`);
    const over = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => !el.closest(".term, .tabs, .keys, pre") && el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    const label = `${width} ${color} ${scene}`;
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png` });
  }
}));

const page = await newPage(1280, 800);
let dialogs = 0;
page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
const open = (query) => page.goto(`${base}?${query}`);
const text = () => page.locator("main").innerText();

// 2. 開いたターミナルは会話の下の組にタブで並び、日本語と色の出力が見える
await open("scene=panel&view=pc");
check("タブが 2 つ並ぶ", (await page.getByRole("tab").count()) === 2);
check("日本語の出力が見える", (await text()).includes("日本語の見出し.tsx"));

// 3. 閉じるに確認を出さない
await page.getByRole("button", { name: "ターミナル 2を閉じる" }).click();
check("閉じるに確認を出さない", dialogs === 0 && (await page.getByRole("tab").count()) === 1);

// 4. 出力のリンクは、行き先を出してから開く
await open("scene=panel&view=pc");
await page.locator("[data-url]").click();
check("リンクは行き先を確かめてから開く", (await page.locator("dialog#link[open]").innerText()).includes("https://example.com/report/42"));

// 5. 「⋯」のターミナルに接続は、先頭にターミナルパネルで開くを出し、PC のコマンドも残す
await open("scene=menu&view=pc");
const first = await page.locator(".menu button").first().innerText();
check("先頭がターミナルパネルで開く", first === "ターミナルパネルで開く", first);
check("PC のコマンドを残す", (await text()).includes("docker exec -it"));

// 6. 複数行の貼り付けは、パネルの中の帯で確かめ、ダイアログにしない
await open("scene=paste&view=pc");
check("貼り付けの帯を出す", (await page.locator("[data-paste]").count()) === 1 && (await page.locator("dialog[open]").count()) === 0);
await page.getByRole("button", { name: "1 行にする" }).click();
check("1 行にして貼る", (await text()).includes("echo 1 && echo 2 && echo 3"));

// 7. 開けない理由と、次にすることを 1 つ出す
for (const [scene, reason] of [["stopped", "再開すると開けます"], ["offline", "オンラインになると開けます"], ["pcoffline", "PC と接続していません"], ["denied", "PC のオーナーだけ"], ["ended", "シェルが終わりました"]]) {
  await open(`scene=${scene}&view=pc`);
  check(`理由を出す ${scene}`, (await text()).includes(reason), await text());
}
await open("scene=reconnect&view=pc");
check("つなぎ直している間も出力を残す", (await text()).includes("接続し直しています") && (await text()).includes("npm test"));

// 8. 390 px では 1 つずつ出し、足りないキーの列を置く
const phone = await newPage(390, 800);
await phone.goto(`${base}?scene=panel&view=phone`);
check("390 px でキーの列を出す", await phone.getByRole("button", { name: "Esc" }).isVisible());
check("390 px で進捗の列を出さない", !(await phone.locator("aside").isVisible()));
await phone.getByRole("button", { name: "Ctrl" }).click();
check("Ctrl は押した印を付ける", (await phone.getByRole("button", { name: "Ctrl" }).getAttribute("aria-pressed")) === "true");

check("ページの誤りが無い", errors.length === 0, errors.join(" / "));
await browser.close();
process.exit(failed === 0 ? 0 : 1);
