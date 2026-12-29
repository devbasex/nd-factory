// キッズモードのモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/kids-mode/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process, window, NodeFilter */
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const KIDS = ["connect", "home", "chat", "stop", "wait", "time", "error", "play"];
const SCENES = ["team", "watch", ...KIDS];
const GRADES = ["2", "3", "4", "5", "6", "jf"];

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

// 1. どの幅・配色・段・場面でも、横にはみ出さない。幅ごとに別のページで並べて見る
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const page = await newPage(width, height);
  for (const color of ["light", "dark"]) for (const grade of ["2", "6", "jx"]) for (const scene of SCENES) {
    await page.goto(`${base}?color=${color}&grade=${grade}&scene=${scene}`);
    const over = await page.evaluate(() => [...document.querySelectorAll("main, main *")]
      .filter((el) => !el.closest("pre") && el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .map((el) => `${el.tagName}: ${el.textContent.slice(0, 30)}`));
    const label = `${width} ${color} ${grade} ${scene}`;
    check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
    if (shots) await page.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.webp`, fullPage: true });
  }
}));

const page = await newPage(390, 800);
const open = (query) => page.goto(`${base}?${query}`);
const text = () => page.locator("main").innerText();
const press = (name) => page.locator("main").getByRole("button", { name }).first().click();

// main の中で、ふりがなの外にある漢字と、ふりがなの付いた漢字を分けて返す
const kanjiIn = () => page.evaluate(() => {
  const bare = [], ruby = [];
  const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement.closest("rt")) continue;
    const chars = [...node.textContent].filter((ch) => /\p{Script=Han}/u.test(ch));
    (node.parentElement.closest("ruby") ? ruby : bare).push(...chars);
  }
  return { bare, ruby };
});

// 2. 漢字の表の字の数が、学年別漢字配当表と同じ
await open("scene=home");
const table = await page.evaluate(() => window.KANJI);
check("学年ごとの字の数", JSON.stringify(table.map((g) => [...g].length)) === "[80,160,200,202,193,191]", JSON.stringify(table.map((g) => [...g].length)));
check("字が重ならない", new Set(table.join("")).size === 1026);

// 3. 子どもの場面では、どの段でも、ふりがなの外に段の表に無い漢字を出さない
for (const grade of GRADES) {
  const ok = new Set(table.slice(0, grade === "jf" ? 6 : Number(grade)).join(""));
  for (const scene of KIDS) {
    await open(`scene=${scene}&grade=${grade}`);
    const { bare } = await kanjiIn();
    const out = bare.filter((ch) => !ok.has(ch));
    check(`習っていない字にふりがな ${grade} ${scene}`, out.length === 0, out.join(""));
  }
}

// 4. 「すべての漢字」ではふりがなの外に漢字が無く、「なし」ではふりがなを付けない
for (const scene of KIDS) {
  await open(`scene=${scene}&grade=2&ruby=all`);
  const { bare } = await kanjiIn();
  check(`すべての漢字に読みがある ${scene}`, bare.length === 0, bare.join(""));
  await open(`scene=${scene}&grade=jx&ruby=none`);
  check(`ふりがなを付けない ${scene}`, (await page.locator("main ruby").count()) === 0);
}

// 5. 小学 2・3 年は別の文（分かち書き）で、学年が上がると漢字が増え、ふりがなが減る
await open("scene=chat&grade=2");
const two = await text();
await open("scene=chat&grade=6");
const six = await text();
check("小学 2 年は分かち書き", two.includes("あそんで みてね"), two);
check("小学 6 年は別の文", six.includes("遊んでみてください"), six);
await open("scene=chat&grade=2");
const rubyTwo = (await kanjiIn()).ruby.length;
await open("scene=chat&grade=6");
check("学年が上がるとふりがなが減る", (await kanjiIn()).ruby.length < rubyTwo);

// 6. 会話: AI の返事にいつも AI の印があり、AI であることと見守る人が見られることを始めに出す
for (const grade of ["2", "jx"]) {
  await open(`scene=chat&grade=${grade}`);
  check(`AI の印 ${grade}`, (await page.locator(".ai").count()) === (await page.locator(".ai .ai-mark").count()) && (await page.locator(".ai-mark").first().innerText()) === "AI");
  check(`始めに伝える ${grade}`, /AI が[\s\S]*おうちの/.test(await text()), await text());
}
// 子どもの頼みは、見守る人に渡るだけで、その場で AI の返事は出ない
await open("scene=chat&grade=2");
const replies = await page.locator(".ai").count();
await press(/わたす/);
check("空の頼みは渡さない", (await page.locator("[data-handed]").count()) === 0);
await page.locator("#say").fill("ほしの かずを ふやしたい");
await press(/わたす/);
check("頼みは見守る人に渡る", (await page.locator("[data-handed]").count()) === 1 && (await page.locator(".ai").count()) === replies);
await open("scene=chat&grade=3");
check("小学 3 年までは学ぶ支援を言わない", !(await text()).includes("電波"));
await open("scene=chat&grade=4");
check("小学 4 年からは 1 つだけ言う", (await text()).includes("電波"));

// 7. 送る前に止め、受け止め・理由・別の道・次の一歩を出す
for (const grade of ["2", "jf"]) {
  await open(`scene=stop&grade=${grade}`);
  check(`送っていない ${grade}`, (await page.locator("[data-unsent]").count()) === 1);
  const parts = await page.locator("[data-part]").allInnerTexts();
  check(`受け止めと理由 ${grade}`, parts.length === 2 && parts.every((part) => part.length > 8), parts.join(" / "));
  const ways = page.locator("[data-way]");
  check(`別の道がある ${grade}`, (await ways.count()) >= 1);
  await ways.first().click();
  check(`次の一歩で続ける ${grade}`, /つづける|続けます/.test(await page.locator("[data-next]").innerText()));
}

// 8. 端末をつなぐ: 5 回まちがえると使えず、正しい数でホームへ進む
await open("scene=connect&grade=2");
for (let i = 0; i < 5; i += 1) {
  await page.locator("#code").fill("000000");
  await press("つなぐ");
}
check("5 回まちがえると使えない", await page.locator("#code").isDisabled());
await open("scene=connect&grade=2");
await page.locator("#code").fill("418207");
await press("つなぐ");
check("正しい数でホームへ", (await text()).includes("こんにちは"));

// 9. 許しを待つ間も作って遊べ、時間帯の外では AI に頼めず遊べる
await open("scene=wait&grade=2");
await press(/おうちの/);
check("見守る人に頼む", (await text()).includes("あそべる"));
await open("scene=time&grade=2");
check("時間帯の外は AI に頼めない", await page.locator("#say").isDisabled());
check("時間帯の外も遊べる", (await page.locator("main").getByRole("button", { name: /あそぶ/ }).count()) === 1);
await press("とじる");
check("休憩の案内は押せば消える", (await page.locator("[aria-label=休憩]").count()) === 0);

// 10. 遊ぶ: タップで点が増える
await open("scene=play&grade=2");
await page.locator("[data-star]").click();
await page.locator("[data-star]").click();
check("タップで点が増える", (await page.locator("[role=status]").innerText()).endsWith("2"));

// 11. 見守る人: 学年を決めて子どもを足し、決まりの外は理由を出す。子どもがいる間は Off にできない
let dialogs = 0;
page.on("dialog", (dialog) => { dialogs += 1; void dialog.dismiss(); });
await open("scene=team");
check("子どもがいる間は Off にできない", await page.locator("#child-mode").isDisabled());
check("音声入力は初めは Off で、声の送り先を出す", !(await page.locator("[data-voice]").first().isChecked()) && (await text()).includes("ブラウザーの会社"));
for (const [year, month, expected] of [["2018", "5", "小学 2 年"], ["2019", "3", "小学 2 年"], ["2015", "6", "小学 5 年"], ["2013", "2", "中学 2 年"], ["2020", "1", "小学 2 年から"], ["2010", "6", "卒業した後"]]) {
  await page.locator("#year").selectOption(year);
  await page.locator("#month").selectOption(month);
  await press("足す");
  check(`学年 ${year} 年 ${month} 月`, (await page.locator("main [role=status]").innerText()).includes(expected), await page.locator("main [role=status]").innerText());
}
await page.locator("main").getByRole("button", { name: "端末をつなぐ" }).first().click();
check("つなぐコードは 6 桁", /^\d{3} \d{3}$/.test(await page.locator(".code").innerText()));
await press("切る");
check("端末を確認なしで切る", dialogs === 0 && (await page.locator("[data-cut]").count()) === 0);
while ((await page.locator("[data-remove]").count()) > 0) await page.locator("[data-remove]").first().click();
check("子どもを外すと Off にできる", await page.locator("#child-mode").isEnabled());
await page.locator("#child-mode").uncheck();
check("Off にできる", !(await page.locator("#child-mode").isChecked()));
// On にする操作は、約束を読んで同意するまで確定しない
await page.locator("#child-mode").click();
check("On にするとき約束を出す", (await text()).includes("見守る人の約束"));
await press("同意して On にする");
check("同意すると On になる", await page.locator("#child-mode").isChecked());

// 12. 見守り: 使った時間は出さず、答えを待つものと止めたものを出す
await open("scene=watch");
const watch = await text();
check("使った時間を出さない", watch.includes("使った時間は出しません") && !/\d+ 分/.test(watch), watch);
check("答えを待つものと止めたもの", watch.includes("答えを待つもの") && watch.includes("文は残していません"));
check("金額を出さない", !/ドル|円|API/.test(watch), watch);
await press("AI に送る");
check("見守る人が頼みを AI に送る", (await text()).includes("AI に送りました"));
await open("scene=team");
check("AI の量は段で選ぶ", (await page.locator("#amount option").allInnerTexts()).join() === "少なめ,ふつう,多め" && !/ドル|API/.test(await text()));

await browser.close();
if (errors.length > 0) failed += 1;
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exit(failed === 0 ? 0 : 1);
