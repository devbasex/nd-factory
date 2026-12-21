// オンボーディングのモックとシナリオの定義を確かめる。使い方: node check.mjs http://127.0.0.1:8000/onboarding/index.html [写しを書くディレクトリ]
// 1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;

const browser = await chromium.launch();
const errors = [];
const newPage = async (viewport) => {
  const created = await browser.newPage({ viewport });
  created.setDefaultTimeout(5000);
  created.on("pageerror", (error) => errors.push(error.message));
  return created;
};
const page = await newPage({ width: 390, height: 844 });
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};
const open = async (query, on = page) => {
  await on.goto(`${base}?${query}`);
  await on.locator("#main > *").first().waitFor();
};
const card = (name) => page.getByRole("region", { name, exact: true });
const press = (name) => page.getByRole("button", { name, exact: true }).first().click();
const choose = () => card("質問").locator("[data-i]").first().click();
const overflow = async (on, label) => {
  const over = await on.evaluate(() => {
    const wide = document.documentElement.clientWidth;
    return [...document.querySelectorAll("body *")]
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().right > wide + 1)
      .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`);
  });
  check(`はみ出さない ${label}`, over.length === 0, over.slice(0, 3).join(" / "));
  if (shots) await on.screenshot({ path: `${shots}/${label.replaceAll(" ", "-")}.png`, fullPage: true });
};

// 1. シナリオの定義の形（設計書の「定義の決まり」）
const VIEWPOINTS = ["gap", "conflict", "size", "failure", "quality", "operation", "security"];
const dir = new URL("./scenarios/", import.meta.url);
const scenarios = readdirSync(dir).map((file) => ({ file, ...JSON.parse(readFileSync(new URL(file, dir), "utf8")) }));
for (const s of scenarios) {
  const parts = s.requirements.map((r) => r.id);
  const easy = s.questions.filter((q) => q.text.beginner);
  const all = [...s.questions, ...s.probes];
  check(`定義 ${s.id}: ファイルの名前が ID と同じ`, s.file === `${s.id}.json`);
  check(`定義 ${s.id}: 要件の 4 つの見出しがある`, parts.join() === "what,usage,first,later");
  check(`定義 ${s.id}: 問いは通常 6 問・ビギナー 4 問まで`, s.questions.length <= 6 && easy.length <= 4 && easy.length > 0);
  check(`定義 ${s.id}: どの問いも、あるはずの要件の見出しを埋める`, s.questions.every((q) => parts.includes(q.fills)));
  check(`定義 ${s.id}: どの問いにも選択肢が 2〜4 個ある`, all.every((q) => { const n = (q.options ?? q.example.options).length; return n >= 2 && n <= 4; }));
  check(`定義 ${s.id}: どの問いにも短い項目名がある`, all.every((q) => q.topic.ja));
  check(`定義 ${s.id}: ID が重ならない`, new Set(all.map((q) => q.id + ("fills" in q ? "" : "?"))).size === all.length);
  check(`定義 ${s.id}: 観点が決まった種類で、作れる大きさかを必ず見る`, s.probes.every((p) => VIEWPOINTS.includes(p.viewpoint)) && s.probes.some((p) => p.viewpoint === "size"));
}

// 2. どの幅・配色・モード・場面でも、横にはみ出さない。幅ごとに別のページで並べて見る
await Promise.all([[360, 740], [768, 1024], [1280, 800]].map(async ([width, height]) => {
  const own = await newPage({ width, height });
  for (const color of ["light", "dark"]) {
    for (const mode of ["standard", "beginner"]) {
      for (const scene of ["start", "repo", "ask", "probe", "review", "done"]) {
        await open(`mode=${mode}&scene=${scene}&color=${color}`, own);
        await overflow(own, `${width} ${color} ${mode} ${scene}`);
      }
    }
  }
  await own.close();
}));

// 3. どちらのモードでも、どのシナリオでも、選ぶだけで最後まで進める。問いは 1 回に 1 つで、数の上限を超えない
for (const [mode, asks, probes] of [["standard", 6, 5], ["beginner", 4, 3]]) {
  for (const s of scenarios) {
    await open(`mode=${mode}`);
    await page.locator(`[data-id=${s.id}]`).click();
    await press("作る");
    let count = 0;
    let single = true;
    while ((await card("質問").count()) > 0 && count < 20) {
      single &&= (await card("質問").locator("h2").count()) === 1;
      await choose();
      count += 1;
    }
    check(`${mode} ${s.id}: 問いは 1 回に 1 つ`, single);
    check(`${mode} ${s.id}: 問いは ${asks} + ${probes} 問まで`, count === asks + probes, String(count));
    const review = await card("要件の案").innerText();
    check(`${mode} ${s.id}: 要件の 4 つの見出しが出る`, s.requirements.every((r) => review.includes(r.heading.ja)), review.slice(0, 200));
    await press("作り始める");
    check(`${mode} ${s.id}: Issue ができて作り始める`, (await card("作り始めました").innerText()).includes("Issue #1 を作りました"));
  }
}

// 4. 自分の言葉で答える・おまかせ・1 つ戻る・途中でまとめる
await open("scene=ask");
await page.locator("#other").fill("ねこが屋根を走る");
await press("この答えで進む");
await press("おまかせ");
await press("1 つ戻る");
check("1 つ戻ると、前の問いをもう一度聞く", (await card("質問").innerText()).includes("2 / 6"));
await press("おまかせ");
for (let i = 0; i < 4; i += 1) await choose();
check("掘り下げでは、なぜ聞くかを 1 行で出す", (await card("質問").locator(".note").count()) === 1);
await press("ここまででまとめる");
check("自分の言葉の答えが要件に入る", (await page.locator("[data-text=what]").inputValue()).includes("遊び: ねこが屋根を走る"));
check("おまかせにしたことが「AI が決めたこと」に出る", (await card("要件の案").locator("details").innerText()).includes("主役と世界: 動物"));

// 5. 要件を直して決める。直した文がそのまま Issue になる
await open("scene=review");
await page.locator("[data-part=first]").first().fill("直した範囲");
await page.locator("[data-move=later]").nth(1).click();
check("最初の範囲から後へ移せる", (await page.locator("[data-part=later]").count()) === 3);
await press("もう少し話す");
await page.locator("#talk").fill("音は小さめ");
await press("送る");
await press("作り始める");
const issue = await card("Issue #1").innerText();
check("直した文と話した文が Issue に入る", issue.includes("直した範囲") && issue.includes("音は小さめ"), issue.slice(0, 300));
await open("scene=review");
while ((await page.locator("[data-del=first]").count()) > 0) await page.locator("[data-del=first]").first().click();
check("最初に作る範囲が空なら始められない", await page.getByRole("button", { name: "作り始める" }).isDisabled());

// 6. リポジトリは後回しにでき、作り始めるときに作る。モードは途中で替えても答えが残る
await open("");
await page.locator("#wish").fill("作りたいもの <b>");
await page.locator("[data-id=free]").click();
await press("あとで作る");
await choose();
await page.locator("#mode").selectOption("beginner");
check("モードを替えても答えが残り、次の問いへ進む", (await card("質問").innerText()).includes("2 / 4"));
while ((await card("質問").count()) > 0) await choose();
check("リポジトリの名前を要件の案で聞く", (await page.locator("#lateName").count()) === 1);
check("書いた文が文字のまま要件に入る", (await page.locator("[data-text=what]").inputValue()).startsWith("作りたいもの <b>\n"));
await press("作り始める");
check("後回しのリポジトリができる", (await card("作り始めました").innerText()).includes("example-user/my-app"));

await browser.close();
console.log(failed === 0 ? "OK" : "NG", failed, "errors", JSON.stringify(errors));
process.exitCode = failed || errors.length ? 1 : 0;
