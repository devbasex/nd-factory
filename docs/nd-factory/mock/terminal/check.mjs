// ターミナルパネルのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/terminal/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["panel", "paste", "reconnect", "ended", "stopped", "offline", "pcoffline", "denied"];
const CONNECT_SCENES = ["menu", "menu-stopped", "menu-offline", "menu-pcoffline", "menu-noentry", "menu-resume"];
const ATTACH = "tmux -L ndf-lanes attach -t session";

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
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp` });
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

// 5. 「⋯」のターミナルに接続は、2 つのタブに分け、コンテナのシェルから会話に入る順に案内する
const connect = page.getByRole("dialog", { name: "ターミナルに接続" });
const connectTabs = connect.getByRole("tab");
const selected = () => connect.getByRole("tab", { selected: true }).innerText();
await open("scene=menu&view=pc");
check("タブが 2 つ出る", (await connectTabs.allInnerTexts()).join() === "ターミナルパネル,PC のターミナル");
check("初めはターミナルパネル", (await selected()) === "ターミナルパネル");
const inPanel = await connect.innerText();
check("パネルのタブに docker と実行する PC を出さない", !inPanel.includes("docker") && !inPanel.includes("実行する PC"), inPanel);
check("パネルのタブで、閉じる前にコピーすると分かる", ["このダイアログは閉じます", "先に下のコマンドをコピー", "貼り付けられます"].every((part) => inPanel.includes(part)), inPanel);
await connectTabs.first().focus();
for (const [key, name] of [["ArrowRight", "PC のターミナル"], ["ArrowRight", "ターミナルパネル"], ["End", "PC のターミナル"], ["Home", "ターミナルパネル"], ["ArrowLeft", "PC のターミナル"]]) {
  await page.keyboard.press(key);
  check(`キーでタブを移る ${key} → ${name}`, (await selected()) === name && (await connect.locator("[role=tab]:focus").innerText()) === name);
}
const inPc = await connect.innerText();
const order = ["実行する PC: acme-pc", "1. コンテナのシェルを開く", "docker exec -it", "2. そのシェルから会話に入る", ATTACH].map((part) => inPc.indexOf(part));
check("PC のタブは 1、2 の順", order.every((at, index) => at > (order[index - 1] ?? -1)), order.join());
for (const [name, body] of [["パネル", inPanel], ["PC", inPc]]) {
  check(`${name}のタブに、会話に入るコマンド・戻り方・文字の選び方・シークレットの案内`, [ATTACH, "Ctrl+B の後に D", "Windows と Linux では Shift、macOS では Option", "渡したシークレットを使えます"].every((part) => body.includes(part)), body);
  check(`${name}のタブに F8 と、会話へ直に入る docker exec を出さない`, !body.includes("F8") && !/docker exec[^\n]*tmux/.test(body), body);
}
for (const [scene, reason] of [["menu-stopped", "再開すると開けます"], ["menu-offline", "オンラインになると開けます"], ["menu-pcoffline", "PC と接続すると開けます"]]) {
  await open(`scene=${scene}&view=pc`);
  const body = await connect.innerText();
  check(`ボタンの代わりに理由を出す ${scene}`, body.includes(reason) && body.includes(ATTACH) && !body.includes("ターミナルパネルで開く"), body);
}
await open("scene=menu-noentry&view=pc");
check("入口が無い会話は PC の中身だけ", (await connectTabs.count()) === 0 && (await connect.innerText()).includes("1. コンテナのシェルを開く"));
await open("scene=menu-resume&view=pc");
check("自分で作った開発コンテナは claude --resume だけ", (await connectTabs.count()) === 0 && (await connect.innerText()).includes("claude --resume") && !(await connect.innerText()).includes("tmux"));
await open("scene=menu&view=pc");
await connect.getByRole("button", { name: "ターミナルパネルで開く" }).click();
check("開くとダイアログが閉じる", (await connect.count()) === 0 && (await page.getByLabel("ターミナルの出力").count()) === 1);

// どちらのタブも、日本語と英語の両方で、ダイアログの中にはみ出しと重なりが無い
await Promise.all([[390, 844], [1280, 800]].map(async ([width, height]) => {
  const sized = await newPage(width, height);
  const view = width < 640 ? "phone" : "pc";
  for (const color of ["light", "dark"]) for (const lang of ["ja", "en"]) for (const scene of CONNECT_SCENES) for (const tab of ["panel", "pc"]) {
    await sized.goto(`${base}?color=${color}&lang=${lang}&scene=${scene}&tab=${tab}&view=${view}`);
    const broken = await sized.locator(".connect").evaluate((dialog) => {
      const box = dialog.getBoundingClientRect();
      const parts = [...dialog.querySelectorAll("h2, h3, p, small, pre, button")].map((el) => ({ el, rect: el.getBoundingClientRect() }));
      const name = ({ el }) => el.textContent.slice(0, 20);
      const over = parts.filter(({ el, rect }) => rect.left < box.left || rect.right > box.right || el.scrollWidth > el.clientWidth + 1).map((part) => `はみ出し ${name(part)}`);
      const overlaps = parts.flatMap((a, index) => parts.slice(index + 1)
        .filter(({ rect }) => a.rect.left < rect.right && rect.left < a.rect.right && a.rect.top < rect.bottom && rect.top < a.rect.bottom)
        .map((b) => `重なり ${name(a)} と ${name(b)}`));
      return [...over, ...overlaps, ...(box.left < 0 || box.right > document.documentElement.clientWidth ? ["ダイアログのはみ出し"] : [])];
    });
    const label = `${width} ${color} ${lang} ${scene} ${tab}`;
    check(`はみ出しと重なりが無い ${label}`, broken.length === 0, broken.join(" / "));
    if (shots) await sized.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp` });
  }
}));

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
