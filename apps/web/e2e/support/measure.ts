import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { type NetworkSetting, RUN_FILE, type RunInfo, TIMINGS_DIR, type TimingRecord } from "./timings-files.ts";

// 手数・ページの数・回線の絞り・押せる要素の大きさの計測

export type { NetworkSetting } from "./timings-files.ts";

export const NETWORK_4G: NetworkSetting = { latencyMs: 150, downloadBytesPerSec: 200_000, uploadBytesPerSec: 93_750 };

export async function throttle(page: Page): Promise<NetworkSetting> {
  const session = await page.context().newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: NETWORK_4G.latencyMs,
    downloadThroughput: NETWORK_4G.downloadBytesPerSec,
    uploadThroughput: NETWORK_4G.uploadBytesPerSec,
  });
  return NETWORK_4G;
}

export type Count = { actions: number; pages: number };

/**
 * 押した回数と、利用者の操作で開いたページの数を数える。数えるページは 3 つだけである。
 * (1) `open` で開いたページ（Web アプリを開く・通知と Slack から開く URL）、(2) 押したリンクの行き先へ移ったページ、
 * (3) サインインのように、別の配信元（IdP）へ出て戻ったページ。
 * ボタンの確定の結果としてページが自分で移った先（セッションを始めた後の準備のページなど）は、場面の終わりに当たるので数えない。
 * `result` は終わりの表示（`end`）が出るのを待ってから数を返す
 */
export function countActions(page: Page, end: Locator) {
  let actions = 0;
  let pages = 0;
  // 押したリンクの行き先の path。移ったら 1 ページに数えて消す
  const expected: string[] = [];
  let origin: string | null = originOf(page.url());
  let away = false;
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    if (!url.protocol.startsWith("http")) return;
    origin ??= url.origin;
    if (url.origin !== origin) {
      away = true;
      return;
    }
    const at = expected.indexOf(url.pathname);
    if (away || at >= 0) pages += 1;
    if (at >= 0) expected.splice(at, 1);
    away = false;
  });
  return {
    /** ページの URL（絶対の URL）を開く。external は通知と Slack の中で押した 1 手を数える（中の操作は数えず、開く URL を始まりに置く） */
    async open(url: string, opts: { external?: boolean } = {}): Promise<void> {
      if (opts.external === true) actions += 1;
      pages += 1;
      origin = new URL(url).origin;
      await page.goto(url);
    },
    async tap(locator: Locator): Promise<void> {
      actions += 1;
      const href = await locator.evaluate((e) => e.closest("a[href]")?.getAttribute("href") ?? null);
      // 同じページの中の行き来（後ろの値だけが変わるもの）は、ページに数えない
      const path = href === null ? null : new URL(href, page.url()).pathname;
      if (path !== null && path !== new URL(page.url()).pathname) expected.push(path);
      await locator.click();
    },
    async result(): Promise<Count> {
      await end.waitFor({ state: "visible" });
      return { actions, pages };
    },
  };
}

function originOf(href: string): string | null {
  try {
    const url = new URL(href);
    return url.protocol.startsWith("http") ? url.origin : null;
  } catch {
    return null;
  }
}

export function assertBudget(scene: string, count: Count, budget: Count): void {
  if (count.actions > budget.actions || count.pages > budget.pages) {
    throw new Error(
      `${scene} が上限を超えた: 手数 ${count.actions}/${budget.actions}・ページ ${count.pages}/${budget.pages}`,
    );
  }
}

/**
 * 待ち時間は記録だけに使い、合否には使わない。絞りが決めた値でなければ記録せずに落とす。
 * 幅（プロジェクトの名前）とワーカーごとのファイルに、今回の実行の ID・CI 全体の値・shard の番号と一緒に足す。
 * 同じファイルを書くのは 1 つのワーカーだけなので、ほかのワーカーの書き込みを上書きしない
 */
export async function recordTiming(
  scene: string,
  ms: number,
  setting: NetworkSetting | undefined,
  info: Pick<TestInfo, "project" | "workerIndex">,
  dir: string = TIMINGS_DIR,
): Promise<void> {
  if (setting === undefined || JSON.stringify(setting) !== JSON.stringify(NETWORK_4G)) {
    throw new Error(`回線の絞りが決めた値と違う: ${JSON.stringify(setting)}`);
  }
  const run = process.env["ND_TIMINGS_RUN"];
  if (run === undefined || run === "") throw new Error("今回の実行の ID（ND_TIMINGS_RUN）が無い。globalSetup の timings-setup.ts を通す");
  const runInfo = JSON.parse(await readFile(join(dir, RUN_FILE), "utf8")) as RunInfo;
  const file = join(dir, `${info.project.name}-${info.workerIndex}.json`);
  await mkdir(dir, { recursive: true });
  const before = JSON.parse(await readFile(file, "utf8").catch(() => "[]")) as TimingRecord[];
  const record: TimingRecord = {
    run,
    ciRun: runInfo.ciRun,
    shard: runInfo.shard,
    project: info.project.name,
    worker: info.workerIndex,
    scene,
    ms,
    setting,
  };
  await writeFile(file, `${JSON.stringify([...before, record], null, 2)}\n`);
}

// 幅か高さが下限より小さい押せる要素（文中のリンクと、文中の専門の語と、フォーカスするまで隠すリンクとボタンを除く）。下限は、指で触れるものが 1 つも無い
// 640 px 以上の端末では 32 px、ほかは 44 px（web-ui.md の「部品と見た目の決まり」）
export async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const min = matchMedia("(min-width: 640px) and (not (any-pointer: coarse))").matches ? 32 : 44;
    const selector = 'a[href], button, input, select, textarea, summary, [role="button"]';
    return [...document.querySelectorAll<HTMLElement>(selector)]
      // 読み上げだけに残して見た目を隠す（clip-path: inset(50%)）要素は、指で押す物でない
      .filter((e) => !e.matches(".nd-inline, .nd-term, .nd-skip:not(:focus)") && e.checkVisibility() && getComputedStyle(e).clipPath !== "inset(50%)")
      .map((e) => ({ e, box: e.getBoundingClientRect() }))
      // ブラウザーは大きさを 1/64 px の刻みで決める。刻みより小さい不足は、位置から大きさを引き算した小数の誤差（32 px が 31.99994 になる）なので数えない
      .filter(({ box }) => Math.min(box.width, box.height) <= min - 1 / 64)
      .map(({ e, box }) => `${e.tagName} ${e.textContent?.trim()} ${box.width}x${box.height}`);
  });
}

/** 「⋯」の中の項目（ui/menu.tsx）の高さ・絵と名前の左端・文字の大きさ。項目どうしでそろっていれば、どれも 1 種類になる（#1496） */
export async function menuShape(panel: Locator): Promise<{ items: number; heights: number[]; icons: number[]; names: number[]; fonts: string[] }> {
  return panel.evaluate((el) => {
    const items = [...el.querySelectorAll(".nd-menu-item")];
    const left = (part: string) => [...new Set(items.map((item) => Math.round(item.querySelector(part)!.getBoundingClientRect().left)))];
    return {
      items: items.length,
      heights: [...new Set(items.map((item) => Math.round(item.getBoundingClientRect().height)))],
      icons: left(".nd-icon"),
      names: left(".nd-menu-name"),
      fonts: [...new Set(items.map((item) => getComputedStyle(item.querySelector(".nd-menu-name")!).fontSize))],
    };
  });
}

/** 開いたメニューの面（ui/menu.tsx）と中の項目のうち、窓の外に出ているものと、ほかの部品に覆われているもの。項目は、面の中で見える所へ送ってから測る（#2274） */
export async function menuOutside(panel: Locator): Promise<string[]> {
  await panel.waitFor();
  return panel.evaluate((el) => {
    const inWindow = (r: DOMRect) => r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    const show = (name: string, r: DOMRect) => `${name} ${Math.round(r.left)},${Math.round(r.top)}-${Math.round(r.right)},${Math.round(r.bottom)}`;
    const items = [...el.querySelectorAll<HTMLElement>("a[href], button, .nd-menu-item")];
    if (items.length === 0) return ["項目が無い"];
    const face = el.getBoundingClientRect();
    return [
      ...(inWindow(face) ? [] : [show("面", face)]),
      ...items.flatMap((item) => {
        item.scrollIntoView({ block: "nearest" });
        const r = item.getBoundingClientRect();
        const seen = [r.left + 8, r.right - 8].every((x) => item.contains(document.elementFromPoint(x, r.top + r.height / 2)));
        return inWindow(r) && seen ? [] : [show(item.textContent ?? "", r)];
      }),
    ];
  });
}

// 見える印が 20 px でないか、名前の文字と縦の中央がずれたチェックボックスとラジオボタン（#928）。1 つも無ければ、それも返す
export async function oddChoices(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const all = [...document.querySelectorAll<HTMLInputElement>('input:is([type="checkbox"], [type="radio"])')].filter((e) => e.checkVisibility());
    if (all.length === 0) return ["チェックボックスもラジオボタンも無い"];
    return all.flatMap((e) => {
      const mark = getComputedStyle(e, "::before");
      const text = document.createRange();
      text.setStartAfter(e);
      text.setEndAfter(e.parentElement!.lastChild!);
      const [box, name] = [e.getBoundingClientRect(), text.getBoundingClientRect()];
      const off = Math.abs(box.top + box.height / 2 - (name.top + name.height / 2));
      const ok = getComputedStyle(e).appearance === "none" && mark.width === "20px" && mark.height === "20px" && off <= 1;
      return ok ? [] : [`${text.toString().trim()} ${mark.width}x${mark.height} 中央のずれ ${off}`];
    });
  });
}

// 文言が枠からはみ出したボタンと見出し（#690）。省略記号で切ると決めた要素と、幅を持たない inline の要素は数えない
export async function overflowingLabels(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const selector = 'button, summary, [role="button"], a.nd-button, h1, h2, h3, h4, h5, h6';
    return [...document.querySelectorAll<HTMLElement>(selector)]
      // 読み上げだけに残して見た目を隠す（clip-path: inset(50%)）要素は、見える文言でない
      .filter((e) => e.checkVisibility() && e.clientWidth > 0 && getComputedStyle(e).clipPath !== "inset(50%)")
      .filter((e) => getComputedStyle(e).textOverflow !== "ellipsis")
      .filter((e) => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1)
      .map((e) => `${e.tagName} ${e.textContent?.trim()} ${e.scrollWidth}x${e.scrollHeight}>${e.clientWidth}x${e.clientHeight}`);
  });
}

// Tab で順に送り、フォーカスした要素が固定の帯の下に隠れていれば返す（WCAG 2.4.11）。帯の中の要素は除く
export async function hiddenFocus(page: Page): Promise<string[]> {
  const hidden: string[] = [];
  await page.locator("main").focus();
  for (let i = 0; i < 80; i += 1) {
    await page.keyboard.press("Tab");
    const found = await page.evaluate(() => {
      const el = document.activeElement;
      if (el === null || el.closest("main") === null) return "end";
      // スマートフォンの幅では、見出しの 1 行目（.nd-chat-head）だけが上に留まる（#1213）
      const bars = ".nd-header, .nd-bar, .nd-answer-bar, .nd-chat-dock, .nd-local-head, .nd-chat-head";
      if (el.closest(bars) !== null) return null;
      const box = el.getBoundingClientRect();
      const covered = [...document.querySelectorAll(bars)].some((bar) => {
        const b = bar.getBoundingClientRect();
        const fixed = ["fixed", "sticky"].includes(getComputedStyle(bar).position);
        return fixed && b.height > 0 && box.bottom > b.top + 1 && box.top < b.bottom && box.right > b.left && box.left < b.right;
      });
      const name = `${el.tagName} ${(el.textContent ?? "").trim().slice(0, 30)}`;
      return covered || box.bottom > innerHeight + 1 ? name : null;
    });
    if (found === "end") break;
    if (found !== null) hidden.push(found);
  }
  return hidden;
}

/** 省略記号で切ってよいと決めた要素。名指しした所だけを、文字の省略の検査から外す */
const ELLIPSIS_ALLOWED = [
  // セッションの一覧の、最後の発言の抜き書き。全文は会話を開いて読む
  ".nd-session-last",
  // メニューの項目の補足。項目の名前は省略しない
  ".nd-menu-text",
];

/**
 * スマートフォンの幅のページの崩れ（#1273）。見つけた崩れを「種類: 要素 中身」の形で並べて返す。
 * - 省略: 省略記号（text-overflow: ellipsis か行数の切り詰め）で文字が切れた要素。allowed に名指しした要素は除く
 * - はみ出し: 画面の幅の外へ出た要素。横に送れる枠や、切り取る枠の中にある要素は除く
 * - 重なり: 押せる要素どうしが重なったもの。片方がもう片方を含むものと、留めた要素の中と流れる本文の中の組は除く
 * - 透け: 上や下に留めた要素（fixed・sticky）の背景が不透明でなく、その下に流れる本文の中身が見えるもの
 */
export async function layoutFaults(page: Page, allowed: readonly string[] = ELLIPSIS_ALLOWED): Promise<string[]> {
  return page.evaluate((allowed) => {
    const name = (e: Element) => `${e.tagName}${e.className === "" || typeof e.className !== "string" ? "" : `.${e.className.trim().split(/\s+/).join(".")}`} ${(e.textContent ?? "").trim().slice(0, 30)}`;
    const visible = (e: Element) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const all = [...document.querySelectorAll<HTMLElement>("body *")].filter((e) => visible(e) && !e.matches("svg *"));
    const faults: string[] = [];

    for (const e of all) {
      if (allowed.some((s) => e.matches(s))) continue;
      const style = getComputedStyle(e);
      const ellipsis = style.textOverflow === "ellipsis" && e.scrollWidth > e.clientWidth + 1;
      const clamped = style.webkitLineClamp !== "none" && style.webkitLineClamp !== "" && e.scrollHeight > e.clientHeight + 1;
      if (ellipsis || clamped) faults.push(`省略: ${name(e)}`);
    }

    // 切り取る枠（overflow が visible でない祖先）の中の要素は、その枠が画面の中にあれば外へは出ない
    const clipped = (e: Element) => {
      for (let p = e.parentElement; p !== null && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible") return true;
      }
      return false;
    };
    for (const e of all) {
      const box = e.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue; // 読み上げだけに残す要素
      if ((box.right > innerWidth + 1 || box.left < -1) && !clipped(e)) faults.push(`はみ出し: ${name(e)} ${Math.round(box.left)}..${Math.round(box.right)}`);
    }
    if (document.documentElement.scrollWidth > innerWidth) faults.push(`はみ出し: 画面の横幅 ${document.documentElement.scrollWidth} > ${innerWidth}`);

    // 上や下に留めた要素（fixed・sticky）。押せる要素の重なりは、留めた要素の中どうしと、流れる本文の中どうしで見る。
    // 留めた帯と、その下を流れる本文の重なりは、帯の背景が不透明なら見えないので、透けの検査で見る
    const pinned = all.filter((e) => ["fixed", "sticky"].includes(getComputedStyle(e).position) && e.getBoundingClientRect().height > 1);
    const layerOf = (e: Element) => pinned.findLast((p) => p.contains(e)) ?? null;
    const targets = all.filter((e) => e.matches('a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"]') && !e.matches(".nd-inline, .nd-skip:not(:focus)"));
    for (const [i, a] of targets.entries()) {
      const x = a.getBoundingClientRect();
      for (const b of targets.slice(i + 1)) {
        if (a.contains(b) || b.contains(a) || (layerOf(a) === null) !== (layerOf(b) === null)) continue;
        const y = b.getBoundingClientRect();
        const w = Math.min(x.right, y.right) - Math.max(x.left, y.left);
        const h = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
        if (w > 1 && h > 1) faults.push(`重なり: ${name(a)} と ${name(b)}`);
      }
    }

    // 背景が不透明でない留めた要素の中の点ごとに、すぐ下に重なる物を上から見る。不透明な留めた要素より先に、流れる本文の中身
    // （文字・画像・ページの地と違う背景）に当たれば、透けている。根と body と、要素を含む祖先は数えない
    const opaque = (e: Element) => {
      const style = getComputedStyle(e);
      const alpha = /rgba?\(([^)]+)\)/.exec(style.backgroundColor)?.[1]?.split(/[\s,/]+/)[3];
      return style.backgroundImage !== "none" || (style.backgroundColor !== "transparent" && (alpha === undefined || Number(alpha) >= 1));
    };
    const ground = getComputedStyle(document.body).backgroundColor;
    const content = (e: Element) =>
      e.matches("img, svg, canvas, video, input, textarea, select") ||
      [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "") ||
      (opaque(e) && getComputedStyle(e).backgroundColor !== ground);
    for (const e of pinned) {
      if (opaque(e)) continue;
      const box = e.getBoundingClientRect();
      const [top, bottom] = [Math.max(box.top, 0), Math.min(box.bottom, innerHeight)];
      const seen = new Set<Element>();
      for (const fx of [0.05, 0.25, 0.5, 0.75, 0.95]) {
        for (const fy of [0.1, 0.5, 0.9]) {
          const stack = document.elementsFromPoint(box.left + box.width * fx, top + (bottom - top) * fy);
          const at = stack.indexOf(e);
          if (at < 0) continue;
          for (const below of stack.slice(at + 1)) {
            if (below === document.body || below === document.documentElement || below.contains(e)) continue;
            if (layerOf(below) !== null && opaque(below)) break;
            if (layerOf(below) === null && content(below)) {
              seen.add(below);
              break;
            }
          }
        }
      }
      for (const below of seen) faults.push(`透け: ${name(e)} の下に ${name(below)}`);
    }
    return faults;
  }, allowed);
}

/**
 * 枠の中の文が枠からはみ出した要素（#1449）。selector の要素ごとに、中の文が自分の枠の幅を超えたもの（scrollWidth）と、
 * 自分の枠が親の枠の外へ出たものを「要素 中身」の形で返す。画面の横幅が広がったものも返す
 */
export async function spilledText(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const found = [...document.querySelectorAll<HTMLElement>(selector)].filter((e) => e.checkVisibility()).flatMap((e) => {
      const box = e.getBoundingClientRect();
      const outer = e.parentElement!.getBoundingClientRect();
      const spilled = e.scrollWidth > e.clientWidth + 1 || box.right > outer.right + 1 || box.right > innerWidth + 1;
      return spilled ? [`${e.tagName} ${(e.textContent ?? "").trim().slice(0, 30)} ${e.scrollWidth}>${e.clientWidth}`] : [];
    });
    if (document.documentElement.scrollWidth > innerWidth) found.push(`画面の横幅 ${document.documentElement.scrollWidth} > ${innerWidth}`);
    return found;
  }, selector);
}
