// システムメッセージの履歴のモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/system-message-history/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const SCENES = ["toasts", "history", "problem", "cleared", "moved", "command", "menu", "empty", "none", "loading", "unsaved", "off"];
// README.md に載せる写し
const SHOTS = {
  1280: ["toasts", "history", "problem", "cleared", "moved", "command", "none"],
  800: ["history"],
  390: ["toasts", "menu", "history", "cleared", "empty", "loading", "unsaved"],
};

const browser = await chromium.launch();
const errors = [];
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const newPage = async (width, height = 800) => {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
};
const open = (page, scene, rest = "") => page.goto(`${base}?bare&scene=${scene}${rest}`);

// 1. どの幅・配色・言語・場面でも横にはみ出さず、390 px では押す所が 44 px 以上ある
for (const width of [360, 390, 640, 800, 1024, 1280]) {
  const page = await newPage(width);
  for (const color of ["light", "dark"]) for (const lang of ["ja", "en"]) for (const scene of SCENES) {
    await open(page, scene, `&color=${color}&lang=${lang}`);
    const found = await page.evaluate((phone) => {
      const box = (el) => el.getBoundingClientRect();
      const right = document.documentElement.clientWidth + 1;
      return {
        over: [...document.querySelectorAll("#frame *")].filter((el) => box(el).right > right).length,
        cut: [...document.querySelectorAll(".hbar, .kinds, .undo, .phead")].filter((el) => el.scrollWidth > el.clientWidth + 1).length,
        small: phone ? [...document.querySelectorAll("#frame button, #frame a")].filter((el) => box(el).height < 44 || box(el).width < 44).map((el) => el.textContent) : [],
      };
    }, width < 640);
    const label = `${width} ${color} ${lang} ${scene}`;
    check(`はみ出さない・押せる大きさ ${label}`, found.over === 0 && found.cut === 0 && found.small.length === 0, JSON.stringify(found));
    if (shots && color === "light" && lang === "ja" && SHOTS[width]?.includes(scene)) await page.screenshot({ path: `${shots}/issue-2783-${width}-${scene}.png` });
  }
  await page.close();
}

// 2. 640 px 以上は、3 つの入口が同じ 1 つのパネルを開き、件数が消える
const wide = await newPage(1280);
const tabs = wide.locator(".tab", { hasText: "システムメッセージの履歴" });
const bar = wide.locator("[data-part=bar]");
await open(wide, "toasts");
check("件数がアイコンの読み上げの名前に入る", (await bar.getAttribute("aria-label")).includes("5 件") && (await bar.innerText()).trim() === "5");
await wide.locator("[data-part=more]").click();
check("「ほか N 件」でサブペインに開く", (await wide.locator("[data-pane=sub] .hist").count()) === 1);
check("開くと件数が消える", (await bar.innerText()).trim() === "" && !(await bar.getAttribute("aria-label")).includes("件"));
check("「ほか N 件」はトーストを閉じ、一覧を隠さない", (await wide.locator(".toast").count()) === 0);
await open(wide, "toasts");
await bar.click();
check("アイコンから開くとトーストは残る", (await wide.locator(".toast").count()) === 3);
check("最後の行まで送ると、トーストに隠れない", await wide.evaluate(() => {
  const scroll = document.querySelector(".scroll");
  scroll.scrollTop = scroll.scrollHeight;
  return [...document.querySelectorAll(".item")].at(-1).getBoundingClientRect().bottom <= document.querySelector(".toasts").getBoundingClientRect().top;
}));
await wide.locator("[data-tab=progress]").click();
await bar.click();
check("アイコンで開き直しても 1 つだけ", (await tabs.count()) === 1 && (await wide.locator(".hist").count()) === 1);
await wide.locator("[data-do=find]").click();
await wide.locator("[data-part=command]").click();
check("検索・コマンドからも同じパネル", (await tabs.count()) === 1 && (await wide.locator(".hist").count()) === 1);

// 3. 動かすと、次もそこに開く
await wide.locator("[data-do=pmenu]").click();
await wide.locator("[data-do=move]").click();
await wide.locator("[data-do=shut]").click();
await bar.click();
check("動かしたペインに開く", (await wide.locator("[data-pane=main] .hist").count()) === 1);

// 4. 絞る・まとめて消す・元に戻す
await open(wide, "history");
const ids = () => wide.locator(".item").evaluateAll((rows) => rows.map((row) => row.dataset.id).join(" "));
const all = await ids();
await wide.locator("[data-kind=action]").click();
check("種類で絞る", (await ids()) === "docker newer offline quota", await ids());
await wide.locator("[data-do=clear]").click();
check("見えている行のうち、直ったものだけ消す", (await ids()) === "docker newer", await ids());
await wide.locator("[data-kind=all]").click();
check("隠れていた行は消さない", (await ids()) === "docker newer fetching extended office older", await ids());
await wide.locator("[data-do=undo]").click();
check("元に戻す", (await ids()) === all);

// 5. 履歴のボタンで直すと「解消」になる
await wide.locator("[data-id=newer] [data-do=update]").click();
check("直ると「解消」と時刻", (await wide.locator("[data-id=newer]").innerText()).includes("解消 14:40") && (await wide.locator("[data-id=newer] .act").count()) === 0);
await wide.locator("[data-id=updating]", { hasText: "更新しました" }).waitFor();
check("進行は同じ行のまま結果に替わる", (await wide.locator("[data-id=updating]").count()) === 1);
check("同じ知らせの続きは回数と最後の時刻", (await wide.locator("[data-id=docker]").innerText()).includes("3 回（最初 11:05・最後 14:38）"));

// 6. 640 px 未満は、人のマークのメニューと「ほか N 件」からページを開き、「戻る」で戻る
const phone = await newPage(390);
await open(phone, "toasts");
check("390 px は状態の帯のアイコンが無い", (await phone.locator("[data-part=bar]").count()) === 0);
await phone.locator("[data-do=menu]").click();
await phone.locator("[data-part=menu]").click();
check("メニューからページを開く", (await phone.locator("[data-pane=page] .hist").count()) === 1);
check("トーストが見出しと絞り込みを隠さない", await phone.evaluate(() => document.querySelector(".toasts").getBoundingClientRect().bottom <= document.querySelector(".phead").getBoundingClientRect().top));
await phone.locator("[data-do=shut]").click();
await phone.locator("[data-part=more]").click();
check("「ほか N 件」でもページを開き、トーストを閉じる", (await phone.locator("[data-pane=page] .hist").count()) === 1 && (await phone.locator(".toast").count()) === 0);

// 7. トグルが Off なら入口が無く、トーストは今までどおりその場で広がる
for (const page of [wide, phone]) {
  await open(page, "off");
  await page.locator("[data-part=more]").click();
  check("Off は「ほか N 件」でその場に広がる", (await page.locator(".toast").count()) === 5 && (await page.locator(".hist").count()) === 0);
  await page.locator("[data-do=find]").click();
  check("Off は入口が無い", (await page.locator("[data-part=bar], [data-part=command]").count()) === 0);
}
await open(phone, "off");
await phone.locator("[data-do=menu]").click();
check("Off はメニューにも無い", (await phone.locator("[data-part=menu]").count()) === 0);

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
