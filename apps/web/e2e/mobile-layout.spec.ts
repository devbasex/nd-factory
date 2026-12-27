import { expect, type Page, test } from "@playwright/test";
import { layoutFaults, smallTargets } from "./support/measure.ts";
import { MOBILE_SCREENS, openChat, openNdfAuths } from "./support/mobile-screens.ts";

// スマートフォンの機種の枠（playwright.config.ts の mobile）で、主なページの崩れを一律に調べる（#1273）。
// 崩れは、文字の省略・画面の幅の外へのはみ出し・押せる要素の重なり・タッチの大きさ・留めた見出しと帯の透けを見る。
// スクリーンショットの比べは mobile-screens.spec.ts（playwright.screens.config.ts）にある

/** 明暗ごとに、上・本文の途中（留めた見出しの下を本文が流れる所）で崩れを集める */
async function collectFaults(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const y of [0, 600]) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      found.push(...(await layoutFaults(page)).map((fault) => `${colorScheme}: ${fault}`), ...(await smallTargets(page)).map((target) => `${colorScheme}: 小さい: ${target}`));
    }
  }
  return [...new Set(found)];
}

test.describe.configure({ mode: "parallel" });

// 機種の幅（412 px）と、よくある狭い幅（360 px）で見る。どちらも isMobile と hasTouch のまま
const WIDTHS = [null, 360] as const;

for (const screen of MOBILE_SCREENS) {
  for (const width of WIDTHS) {
    const key = `${screen.name} ${width ?? "機種の幅"}`;
    test(`${key} は、文字の省略・はみ出し・重なり・小さい押せる要素・透けが無い`, async ({ page }) => {
      if (width !== null) await page.setViewportSize({ width, height: 780 });
      await screen.open(page);
      expect(await collectFaults(page)).toEqual([]);
    });
  }
}

// #1270: 持ち主がスマートフォン（幅 390 px 前後）で見つけた、会話のページの見出し・進捗の帯・本文の密度・入力欄と下端の崩れ
const SCHEMES = ["light", "dark"] as const;
const LONG_NAME = "会話のページの見出しと進捗の帯を直す";

/** 見出しの名前のうち、省略記号に隠れずに読める先頭の字数 */
async function readableChars(page: Page): Promise<number> {
  return page.locator(".nd-chat-head .nd-head-name").evaluate((e) => {
    const text = e.firstChild;
    if (text === null || text.nodeType !== Node.TEXT_NODE) return 0;
    const box = e.getBoundingClientRect();
    // 切れているときは、右端の 1 字分を省略記号が占める
    const edge = e.scrollWidth > e.clientWidth + 1 ? box.right - Number.parseFloat(getComputedStyle(e).fontSize) : box.right;
    const range = document.createRange();
    let count = 0;
    for (let i = 1; i <= (text.textContent ?? "").length; i += 1) {
      range.setStart(text, 0);
      range.setEnd(text, i);
      if (range.getBoundingClientRect().right > edge + 0.5) break;
      count = i;
    }
    return count;
  });
}

for (const width of [360, 390]) {
  test(`会話の見出し ${width}: 名前が 10 字以上読め、「⋯」と「進捗」のボタンが同じ大きさと形で、重ならない`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    await openChat(page, { name: LONG_NAME });
    for (const colorScheme of SCHEMES) {
      await page.emulateMedia({ colorScheme });
      expect(await readableChars(page)).toBeGreaterThanOrEqual(10);
      const shapes = await page.locator(".nd-chat-head").evaluate((head) =>
        [head.querySelector(".nd-head-menu > .nd-menu-button"), head.querySelector(".nd-panel-toggle")].map((e) => {
          const box = e!.getBoundingClientRect();
          const style = getComputedStyle(e!);
          return { width: box.width, height: box.height, top: box.top, radius: style.borderRadius, border: style.borderTopWidth };
        }),
      );
      expect(shapes[1]).toEqual(shapes[0]);
      expect(shapes[0]?.height).toBe(44);
      // 名前・状態の印・操作が横に重ならず、見出しの行が押せる高さちょうどに収まる
      const row = await page.locator(".nd-chat-head").evaluate((head) => {
        const boxes = [...head.children].filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect());
        const overlaps = boxes.some((a, i) => boxes.slice(i + 1).some((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1));
        return { overlaps, height: head.getBoundingClientRect().height };
      });
      expect(row).toEqual({ overlaps: false, height: 44 });
    }
  });

  test(`進捗の帯 ${width}: 件数だけを切らずに出し、帯と見出しの間から本文が透けない`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    await openChat(page);
    const band = page.locator('[data-part="queue-band"]');
    await expect(band.locator('[data-part="band-step"]')).toBeHidden();
    for (const colorScheme of SCHEMES) {
      await page.emulateMedia({ colorScheme });
      // 上端では、見出しと帯の間に置き場の行が流れる。送って両方が留まった所で、間を見る
      for (const y of [600, 1200]) {
        await page.evaluate((top) => window.scrollTo(0, top), y);
        const at = await page.evaluate(() => {
          const [head, band] = [".nd-chat-head", '[data-part="queue-band"]'].map((s) => document.querySelector(s)!.getBoundingClientRect());
          const cut = [...document.querySelectorAll<HTMLElement>('[data-part="queue-band"] *')].filter((e) => e.checkVisibility() && e.scrollWidth > e.clientWidth + 1);
          return { gap: Math.round(band!.top - head!.bottom), oneLine: band!.height <= 45, cut: cut.length };
        });
        expect(at).toEqual({ gap: 0, oneLine: true, cut: 0 });
        expect((await layoutFaults(page)).filter((f) => f.startsWith("透け") || f.startsWith("省略"))).toEqual([]);
      }
    }
  });

  test(`入力欄と下端 ${width}: 案内文が切れず、欄の下に余計な帯が無く、帯の名前がくっつかず、一覧と状態の行の高さが揃い、開く印が離れない`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    await openChat(page);
    for (const colorScheme of SCHEMES) {
      await page.emulateMedia({ colorScheme });
      const dock = await page.evaluate(() => {
        const field = document.querySelector<HTMLTextAreaElement>(".nd-composer textarea")!;
        const style = getComputedStyle(field);
        const context = document.createElement("canvas").getContext("2d")!;
        context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const room = field.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
        const hint = context.measureText(field.placeholder).width <= room;
        // 欄の下の横に送れる枠や、切れて一部だけ見える行が、帯に見える
        const scrolls = [...document.querySelectorAll<HTMLElement>(".nd-chat-dock, .nd-chat-dock *")]
          .filter((e) => e.checkVisibility() && getComputedStyle(e).clipPath !== "inset(50%)")
          .filter((e) => {
            const style = getComputedStyle(e);
            return (style.overflowX !== "visible" && e.scrollWidth > e.clientWidth + 1) || (style.overflowY !== "visible" && e.scrollHeight > e.clientHeight + 1);
          })
          .map((e) => e.className);
        const [list, line] = [".nd-band", ".nd-status-line"].map((s) => document.querySelector(s)!.getBoundingClientRect());
        const more = document.querySelector(".nd-status-more")!.getBoundingClientRect();
        const last = [...document.querySelectorAll(".nd-status-line > .nd-status-item")].at(-1)!.getClientRects();
        const end = last[last.length - 1]!;
        // 帯の名前の間。隣とくっつくと、1 つの名前に見える
        const [first, second] = [...document.querySelectorAll(".nd-band > .nd-header-item > span")].map((e) => e.getBoundingClientRect());
        return {
          apart: second!.left - first!.right >= 4,
          hint,
          scrolls,
          sameRow: Math.round(list!.top) === Math.round(line!.top) && Math.round(list!.height) === Math.round(line!.height),
          markNear: Math.abs(more.top - end.top) <= 2 && more.left - end.right <= 12,
        };
      });
      expect(dock).toEqual({ apart: true, hint: true, scrolls: [], sameRow: true, markNear: true });
    }
  });
}

// #1540・#2089: 下端の帯に「セッション」「リポジトリ」「新しいセッション」を並べても、帯の高さ（押せる大きさの 44 px）は 1 つのときと変わらず、幅からはみ出さない。
// 会話では、モデルとコンテキストの行の左に並べる。会話のほかでは、幅いっぱいの帯を 3 つに分ける
const BAND_PLACES = [
  { name: "会話", open: (page: Page) => openChat(page) },
  { name: "承認待ち", open: (page: Page) => MOBILE_SCREENS.find((s) => s.name === "承認待ち")!.open(page) },
] as const;

for (const width of [360, 390]) {
  for (const place of BAND_PLACES) {
    test(`下端の帯 ${place.name} ${width}: セッション・リポジトリ・新しいセッションが同じ高さの 1 行に並び、幅からはみ出さない`, async ({ page }) => {
      await page.setViewportSize({ width, height: 780 });
      await place.open(page);
      await expect(page.locator('[data-nav="new-session"]')).toBeVisible();
      for (const colorScheme of SCHEMES) {
        await page.emulateMedia({ colorScheme });
        const band = await page.evaluate(() => {
          const items = ["list", "workspace", "new-session"].map((nav) => document.querySelector<HTMLElement>(`[data-nav="${nav}"]`)!);
          const boxes = items.map((e) => e.getBoundingClientRect());
          const cut = items.flatMap((e) => [e, ...e.querySelectorAll<HTMLElement>("*")]).filter((e) => e.checkVisibility() && e.scrollWidth > e.clientWidth + 1);
          const line = document.querySelector(".nd-status-line")?.getBoundingClientRect();
          return {
            heights: boxes.map((box) => Math.round(box.height)),
            atBottom: boxes.every((box) => Math.round(box.bottom) === window.innerHeight),
            inside: boxes.every((box, i) => box.left >= (boxes[i - 1]?.right ?? 0) - 1 && box.right <= document.documentElement.clientWidth),
            clearOfLine: line === undefined || boxes[2]!.right <= line.left + 1,
            cut: cut.length,
            // 名前は 1 行（12 px の文字）に収まる
            wrapped: items.filter((e) => e.querySelector("span")!.getBoundingClientRect().height > 20).length,
          };
        });
        expect(band).toEqual({ heights: [44, 44, 44], atBottom: true, inside: true, clearOfLine: true, cut: 0, wrapped: 0 });
        expect(await layoutFaults(page)).toEqual([]);
      }
    });
  }
}

// 短い発言・返事・ツールの実行の続く会話。1 画面に見える発言とツールの実行の行を数える
const DENSE_LINES = Array.from({ length: 12 }, (_, n) => [
  JSON.stringify({ type: "user", uuid: `u-${n}`, timestamp: "2026-12-18T02:59:00.000Z", message: { role: "user", content: `発言 ${n}。CI の結果を見てください` } }),
  JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-12-18T02:59:10.000Z", message: { id: `m-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text: `返事 ${n}。確かめます。` }, { type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: "npm test" } }] } }),
  JSON.stringify({ type: "user", uuid: `r-${n}`, timestamp: "2026-12-18T02:59:20.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: "ok" }] } }),
]).flat();

// 直す前（#1270 の前）に、この会話を幅 390 px・高さ 780 px で開いて数えた、見える発言とツールの実行の行の数
const UNITS_BEFORE = 5;

test("本文の密度 390: 発言の間と発言ごとの操作の行を詰め、1 画面に見える発言とツールの実行の行が直す前より増える", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await openChat(page, { lines: DENSE_LINES, last: "返事 11" });
  const shown = await page.evaluate(() => {
    const top = document.querySelector('[data-part="queue-band"]')!.getBoundingClientRect().bottom;
    const bottom = document.querySelector(".nd-chat-dock")!.getBoundingClientRect().top;
    return [...document.querySelectorAll(".nd-chat-flow .nd-unit")].filter((e) => {
      const box = e.getBoundingClientRect();
      return Math.min(box.bottom, bottom) - Math.max(box.top, top) >= 20;
    }).length;
  });
  test.info().annotations.push({ type: "見える発言とツールの実行の行", description: `${shown}（直す前 ${UNITS_BEFORE}）` });
  expect(shown, `見える発言とツールの実行の行 ${shown}`).toBeGreaterThan(UNITS_BEFORE);
});

test("発言の操作 360: コピーと元の行は発言を押すと出て、もう一度押すと隠れる。時刻はいつも出す", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openChat(page, { lines: DENSE_LINES, last: "返事 11" });
  const unit = page.locator('.nd-unit[data-kind="human"]').last();
  const copy = unit.getByRole("button", { name: "発言をコピー" });
  const size = () => copy.evaluate((e) => Math.min(e.getBoundingClientRect().width, e.getBoundingClientRect().height));
  await expect(unit.locator("time")).toBeVisible();
  expect(await size()).toBeLessThan(2);
  await unit.locator(".nd-unit-body").click();
  expect(await size()).toBeGreaterThanOrEqual(44);
  await expect(unit.getByRole("button", { name: "元の行を表示" })).toBeVisible();
  await unit.locator(".nd-unit-body").click();
  expect(await size()).toBeLessThan(2);
});

test("崩れの検査は、省略・はみ出し・重なり・透けを見つけ、名指しした省略を除く", async ({ page }) => {
  await page.setContent(`<meta name="viewport" content="width=device-width">
    <style>button{width:48px;height:48px;padding:0} .cut{width:40px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}</style>
    <header style="position:fixed;top:0;left:0;width:100%;height:40px;background:rgba(255,255,255,0.5)"></header><p style="margin:0">下の本文</p>
    <h1 class="cut">nd-factory</h1><p class="ok cut">nd-factory</p>
    <div style="width:2000px">広い</div>
    <button>a</button><button style="position:relative;left:-24px">b</button>`);
  const faults = await layoutFaults(page, [".ok"]);
  expect(faults.some((f) => f.startsWith("省略: H1.cut"))).toBe(true);
  expect(faults.some((f) => f.startsWith("省略: P"))).toBe(false);
  expect(faults.some((f) => f.startsWith("はみ出し: DIV"))).toBe(true);
  expect(faults.some((f) => f.startsWith("重なり: BUTTON a と BUTTON b"))).toBe(true);
  expect(faults.some((f) => f.startsWith("透け: HEADER") && f.endsWith("下の本文"))).toBe(true);
});

test("崩れが無いページでは、崩れの検査は何も返さない", async ({ page }) => {
  await page.setContent(`<meta name="viewport" content="width=device-width">
    <header style="position:fixed;top:0;left:0;width:100%;height:48px;background:#fff"><button style="width:48px;height:48px">a</button></header>
    <main style="padding-top:48px"><h1>nd-factory</h1><p>本文</p><button style="width:48px;height:48px">b</button></main>`);
  expect(await layoutFaults(page)).toEqual([]);
});

// #1319: 所有PC の Claude アカウントの表。スマートフォンの幅では名前・状態・5 時間・7 日だけを 1 行に残し、名前を押すとメールと組織が開く
for (const width of WIDTHS) {
  test(`Claude アカウントの表 ${width ?? "機種の幅"} は、1 件が 1 行に収まり、崩れが無い`, async ({ page }) => {
    if (width !== null) await page.setViewportSize({ width, height: 780 });
    await openNdfAuths(page);
    const table = page.locator('main [data-part="ndf-auth-accounts"]');
    await expect(table.getByRole("columnheader")).toHaveText(["名前", "状態", "5 時間", "7 日"]);
    const lines = table.locator("tr.nd-account-line");
    for (const row of await lines.all()) {
      // 押せる名前の高さ（44 px）と上下の余白を超えない
      expect((await row.boundingBox())!.height).toBeLessThanOrEqual(44 + 2 * 8);
    }
    expect(await collectFaults(page)).toEqual([]);
    // 名前を押すと、その行の下にメールと組織が開く
    const g1 = table.locator('[data-part="ndf-auth-account"][data-name="g1"]');
    await g1.getByRole("button", { name: /^g1/ }).click();
    await expect(g1.locator('[data-part="ndf-auth-account-more"]')).toContainText("ops@example.com");
    await expect(g1.locator('[data-part="ndf-auth-account-more"]')).toContainText("Acme");
    expect(await collectFaults(page)).toEqual([]);
  });
}
