// アクションを減らすモックを確かめる。使い方: node check.mjs http://127.0.0.1:8000/fewer-actions/index.html [写しを書くディレクトリ]
// 横のはみ出しと、アクションの数が設計書の表（../../fewer-actions.md の「今」「後」「実際」）と合うかを見る。1 つでも外れれば終了コード 1 で終わる
/* global URL, console, document, process */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const [, , base, shots] = process.argv;
const doc = await readFile(new URL("../../fewer-actions.md", import.meta.url), "utf8");
const readCounts = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));
const counts = await readCounts("counts.json");
const recounts = await readCounts("counts-after.json");
let failed = 0;
const check = (label, passed, detail = "") => {
  if (!passed) failed += 1;
  console.log(passed ? "OK" : "NG", label, passed ? "" : detail);
};

// 1. 設計書の表の「今」と「外・写・ス」は、数えた記録と同じ
const rows = new Map(doc.split("\n").flatMap((line) => {
  const cells = line.split(" | ");
  const id = /^\| ([MATNFS]\d)$/.exec(cells[0])?.[1];
  return id === undefined ? [] : [[id, { now: cells[2], after: cells[3], actual: cells[4], rest: cells[5] }]];
}));
const of = (id, width, keep, from = counts) => from.find((row) => row.id === id && row.width === width).steps.filter(keep).length;
const both = (pc, phone) => (pc === phone ? `${pc}` : `${pc} / ${phone}`);
for (const id of new Set(counts.map((row) => row.id))) {
  const here = (width) => of(id, width, (step) => !step.outside);
  const scrolled = (width) => of(id, width, (step) => step.scrolled);
  const rest = `${of(id, "pc", (step) => step.outside && step.kind !== "写す")}・${of(id, "pc", (step) => step.kind === "写す")}・${scrolled("pc")}/${scrolled("phone")}`;
  const row = rows.get(id);
  check(`表と記録 ${id}`, row?.now === both(here("pc"), here("phone")) && row.rest === rest, JSON.stringify({ row, now: both(here("pc"), here("phone")), rest }));
}
// 「実際」は、直した後に数え直した記録と同じ。表の作業は、どれも数え直してある
for (const [id, row] of rows) {
  const recounted = recounts.some((one) => one.id === id);
  const here = (width) => of(id, width, (step) => !step.outside, recounts);
  check(`表と数え直した記録 ${id}`, recounted && row.actual === both(here("pc"), here("phone")), row.actual);
}

// 2. モックの数は、設計書の表と同じ（スマートフォンの数で比べる）
const phone = (cell) => Number(cell.split(" / ").at(-1));
const SAME = { secret: ["A1"], notify: ["A5"], team: ["M3"], auth: ["M2"], invite: ["T1"], project: ["T3"], ndf: ["N2"], setup: ["F1"], stop: ["S5", "S6"], start: ["S1"] };
const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.goto(base);
const tasks = await page.locator("#task option").evaluateAll((options) => options.map((option) => option.value));
for (const [task, ids] of Object.entries(SAME)) {
  await page.goto(`${base}?task=${task}`);
  const shown = (await page.locator(".count").allInnerTexts()).map(Number);
  const want = ["now", "after"].map((key) => ids.reduce((sum, id) => sum + phone(rows.get(id)[key]), 0));
  check(`モックの数 ${task}`, shown.join() === want.join(), `${shown} | ${want}`);
}

// 3. どの作業・幅・配色でも、横にはみ出さない
for (const [width, height] of [[360, 740], [768, 1024], [1280, 800], [2120, 900]]) {
  await page.setViewportSize({ width, height });
  for (const task of tasks) {
    for (const view of ["phone", "pc"]) {
      for (const color of ["light", "dark"]) {
        await page.goto(`${base}?task=${task}&view=${view}&color=${color}`);
        const over = await page.evaluate(() => {
          const wide = document.documentElement.clientWidth;
          return [...document.querySelectorAll("body *")]
            .filter((el) => el.checkVisibility() && (el.getBoundingClientRect().right > wide + 1 || (el.matches("button, p, code, li") && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)))
            .map((el) => `${el.tagName}.${el.className}: ${el.textContent.slice(0, 30)}`);
        });
        check(`はみ出さない ${width} ${task} ${view} ${color}`, over.length === 0, over.slice(0, 3).join(" / "));
        if (shots && color === "light" && width === (view === "pc" ? 2120 : 1280)) await page.screenshot({ path: `${shots}/${task}-${view}.png`, fullPage: true });
      }
    }
  }
}
check("スクリプトの誤りが無い", errors.length === 0, errors.join(" / "));
await browser.close();
process.exitCode = failed === 0 ? 0 : 1;
