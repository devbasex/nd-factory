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
 * ボタンの確定の結果として画面が自分で移った先（セッションを始めた後の準備の画面など）は、場面の終わりに当たるので数えない。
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
    /** 画面の URL（絶対の URL）を開く。external は通知と Slack の中で押した 1 手を数える（中の操作は数えず、開く URL を始まりに置く） */
    async open(url: string, opts: { external?: boolean } = {}): Promise<void> {
      if (opts.external === true) actions += 1;
      pages += 1;
      origin = new URL(url).origin;
      await page.goto(url);
    },
    async tap(locator: Locator): Promise<void> {
      actions += 1;
      const href = await locator.evaluate((e) => e.closest("a[href]")?.getAttribute("href") ?? null);
      // 同じ画面の中の行き来（後ろの値だけが変わるもの）は、ページに数えない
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

// 幅か高さが下限より小さい押せる要素（文中のリンクと、フォーカスするまで隠すリンクを除く）。下限は、指で触れるものが 1 つも無い
// 640 px 以上の端末では 32 px、ほかは 44 px（web-foundation.md の「画面の大きさの決まり」）
export async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const min = matchMedia("(min-width: 640px) and (not (any-pointer: coarse))").matches ? 32 : 44;
    const selector = 'a[href], button, input, select, textarea, summary, [role="button"]';
    return [...document.querySelectorAll<HTMLElement>(selector)]
      .filter((e) => !e.matches(".nd-inline, .nd-skip:not(:focus)") && e.checkVisibility())
      .map((e) => ({ e, box: e.getBoundingClientRect() }))
      .filter(({ box }) => box.width < min || box.height < min)
      .map(({ e, box }) => `${e.tagName} ${e.textContent?.trim()} ${box.width}x${box.height}`);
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
      .filter((e) => e.checkVisibility() && e.clientWidth > 0)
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
