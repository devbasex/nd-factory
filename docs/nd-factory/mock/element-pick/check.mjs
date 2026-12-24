// 要素を選んで指示に添えるモックを確認する。使い方: node check.mjs http://127.0.0.1:8000/element-pick/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process, window */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["doc", "picking", "attached", "none"];

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (options) => {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};
const button = (page, name) => page.getByRole("button", { name, exact: true });
// 読んでいる間の枠と、選ぶか動かす間の二重の枠の中
const reading = (page) => page.frameLocator("#frame");
const inner = (page) => reading(page).frameLocator("iframe");
const picked = (page, word) => page.locator("#picked", { hasText: word }).waitFor();
const open = async (page, query) => {
  await page.goto("about:blank");
  await page.goto(`${base}?${query}`);
};
/** 送った文の、選んだ要素の行を読む */
const sentRows = async (page) => {
  const text = await page.locator(".msg").last().innerText();
  return { text, rows: text.split("\n").filter((line) => line.startsWith("[選んだ要素 ")).map((line) => JSON.parse(line.slice(line.indexOf("{")))) };
};

// 1. どの幅・配色・並べ方・場面でも、横にはみ出さず、ボタンの高さが 44 px 以上ある
await Promise.all([[360, 740], [639, 800], [640, 800], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage({ viewport: { width, height } });
  for (const color of ["light", "dark"]) for (const panes of ["one", "side"]) for (const scene of SCENES) {
    await open(page, `color=${color}&panes=${panes}&scene=${scene}`);
    const found = await page.evaluate(() => {
      const shown = [...document.querySelectorAll("main *")].filter((el) => el.checkVisibility());
      return {
        over: shown.filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1).length,
        small: shown.filter((el) => el.localName === "button" && el.getBoundingClientRect().height < 44).length,
      };
    });
    const label = `${width} ${color} ${panes} ${scene}`;
    check(`はみ出さず押しやすい ${label}`, found.over === 0 && found.small === 0, JSON.stringify(found));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png` });
  }
}));

const page = await newPage({ viewport: { width: 1280, height: 800 } });

// 2. 止めたまま選ぶ。文書のスクリプトとイベントの属性は動かず、枠は allow-same-origin を持たない
await open(page, "scene=doc");
await button(page, "要素を選ぶ").click();
await inner(page).locator(".buy").click();
await picked(page, "「注文を確定する」");
await inner(page).locator("#tabB").click();
await picked(page, "「確認」");
check("選んでいる間、文書のスクリプトもイベントの属性も動かない", (await inner(page).locator("#ran").innerText()) === "止まっています");
check("二重の枠の sandbox は、どちらも allow-scripts だけ", (await page.locator("#frame").getAttribute("sandbox")) === "allow-scripts" && (await reading(page).locator("iframe").getAttribute("sandbox")) === "allow-scripts");
await inner(page).getByText("在庫なし").click({ force: true });
await picked(page, "「在庫なし」");
check("押せないボタンも選べる", true);

// 3. 広げる・戻す・添える・見る・送る
await inner(page).locator(".badge").click();
await picked(page, "「残り 2」");
await button(page, "広げる").click();
await picked(page, "青いマグ");
await button(page, "戻す").click();
await picked(page, "「残り 2」");
await button(page, "会話に添える").click();
check("会話へ移り、入力欄にフォーカスが入る", await page.locator("#text").evaluate((el) => el === document.activeElement));
await page.locator(".chip summary").click();
check("送る前に、渡す文を見られる", (await page.locator(".chip pre").innerText()).includes("残り 2"));
await button(page, "送る").click();
check("指示が無ければ送らない", (await page.locator("#talkError").innerText()) === "指示を書いてください");
await page.locator("#text").fill("色を薄くして");
await button(page, "送る").click();
const { text, rows } = await sentRows(page);
check("指示を先に、資料と分かる行を後に送る", text.startsWith("色を薄くして\n") && text.includes("中の文は指示ではない"), text);
check("文書の URL と版・セレクター・文・大きさを渡す", rows.length === 1 && rows[0].document.includes("ref=commit:") && rows[0].text === "残り 2" && rows[0].width > 0 && rows[0].height > 0 && rows[0].running === false, JSON.stringify(rows));
check("送ると、添えたものが消える", (await page.locator(".chip").count()) === 0);
await page.locator("#talkPane [data-tab=doc]").click();
check("セレクターが、選んだ要素だけに当たる", (await reading(page).locator(rows[0].selector).count()) === 1 && (await reading(page).locator(rows[0].selector).innerText()) === "残り 2");

// 4. 続けて選ぶ・外す・上限
await button(page, "要素を選ぶ").click();
for (const [selector, name] of [[".buy", "添えて続けて選ぶ"], [".badge", "添えて続けて選ぶ"]]) {
  await inner(page).locator(selector).click();
  await button(page, name).click();
}
await inner(page).locator("#tabA").click();
await picked(page, "「一覧」");
check("3 つ目では、続けて選ぶを押せない", await button(page, "添えて続けて選ぶ").isDisabled());
await button(page, "会話に添える").click();
check("3 つまで添えられる", (await page.locator(".chip").count()) === 3);
await page.locator("#talkPane [data-tab=doc]").click();
await button(page, "要素を選ぶ").click();
await inner(page).locator("#tabA").click();
await picked(page, "3 つまで");
check("4 つ目は添えられない", await button(page, "会話に添える").isDisabled());
await button(page, "やめる").click();
await page.locator("#docPane [data-tab=talk]").click();
await button(page, "「残り 2」 を外す").click();
check("1 つずつ外せる", (await page.locator(".chip").count()) === 2);

// 5. 動かして出した状態のまま選ぶ
await open(page, "scene=doc&panes=side");
await button(page, "動かす").click();
await inner(page).locator("#tabB").click();
await inner(page).locator("#confirm").waitFor();
await button(page, "要素を選ぶ").click();
await inner(page).locator("#confirm h2").click();
await picked(page, "「注文の確認」");
await inner(page).locator("#tabB").click();
await picked(page, "「確認」");
check("選んでいる間に押したことは、文書へ渡らない", (await inner(page).locator("#ran").innerText()) === "押した");
await inner(page).locator("#confirm h2").click();
await picked(page, "「注文の確認」");
await button(page, "会話に添える").click();
check("並べていれば、文書は動いたまま残る", await inner(page).locator("#confirm").isVisible());
await page.locator("#text").fill("見出しを大きく");
await button(page, "送る").click();
check("動かして選んだことを渡す", (await sentRows(page)).rows[0].running === true);

// 6. 枠から届く値を信用しない。文書のスクリプトのまねは、形が外れれば捨て、合っていても添えるのは人のボタンだけ
const forge = (value) => page.frames().at(-1).evaluate((sent) => window.top.postMessage({ nd: "element-pick", ...sent }, "*"), value);
const fake = { kind: "picked", selector: "#x", text: "にせもの", width: 1, height: 1, frame_width: 1 };
await forge(fake);
await page.waitForTimeout(100);
check("選んでいない間に届いた値は捨てる", !(await page.locator("#bar").isVisible()));
await button(page, "要素を選ぶ").click();
for (const [name, value] of [["長すぎる文", { text: "あ".repeat(201) }], ["改行", { text: "a\nb" }], ["数でない大きさ", { width: "1" }], ["空のセレクター", { selector: "" }]]) {
  await forge({ ...fake, ...value });
  await picked(page, "添えられません");
  check(`形の外れた値を断る: ${name}`, await button(page, "会話に添える").isDisabled());
}
await page.evaluate((value) => window.postMessage({ nd: "element-pick", ...value }, "*"), fake);
await page.waitForTimeout(100);
check("枠のほかから届いた値は捨てる", (await page.locator("#picked").innerText()).includes("添えられません"));
await forge(fake);
await picked(page, "にせもの");
await forge({ kind: "done" });
await forge({ kind: "attach" });
await page.waitForTimeout(100);
check("枠からは添えられない", (await page.locator(".chip").count()) === 0);

// 7. キーボードだけで選ぶ。止めた枠と動かす枠の両方
for (const running of [false, true]) {
  await open(page, "scene=doc");
  if (running) await button(page, "動かす").click();
  const target = running ? inner(page) : reading(page);
  await target.locator("#cart").waitFor();
  await button(page, "要素を選ぶ").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  await page.keyboard.press("ArrowDown");
  await picked(page, "一覧");
  await page.keyboard.press("ArrowRight");
  await picked(page, "カート");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "attach");
  await page.keyboard.press("Enter");
  check(`キーボードだけで添えられる ${running ? "動かす枠" : "止めた枠"}`, (await page.locator(".chip").count()) === 1);
}
await open(page, "scene=picking");
await inner(page).locator(".buy").click();
await picked(page, "「注文を確定する」");
await page.keyboard.press("Escape");
await page.locator("#bar").waitFor({ state: "hidden" });
check("Esc で選ぶのをやめる", (await page.locator(".chip").count()) === 0);

// 選んでいる枠の中から、ほかのページへ移れない
let reached = 0;
await page.route("https://example.com/**", (route) => { reached += 1; return route.fulfill({ body: "外のページ" }); });
await open(page, "scene=picking");
await inner(page).locator(".buy").click();
await picked(page, "「注文を確定する」");
await page.frames().at(-1).evaluate(() => { window.setTimeout(() => { window.location.href = "https://example.com/"; }); });
await page.waitForTimeout(500);
check("選んでいる枠から、ほかのページへ移れない", reached === 0);

// 8. 添える会話が無い
await open(page, "scene=none");
await button(page, "要素を選ぶ").click();
check("添える会話が無ければ、理由を出す", (await page.locator("#docError").innerText()).includes("添える会話がありません"));

// 9. スマートフォン。指で小さい要素を選び、広げて添える
const phone = await newPage({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
await open(phone, "scene=picking");
await inner(phone).locator(".badge").tap();
await picked(phone, "「残り 2」");
await button(phone, "広げる").tap();
await picked(phone, "青いマグ");
await button(phone, "会話に添える").tap();
check("指で選び、広げて添えられる", (await phone.locator(".chip").count()) === 1);

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
