import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 左ペインのセッションの一覧が、受信のたびに揺れない（#740）

// 既定で隠れるスクロールバーを出し、出入りで行の幅が変わらないことも見る
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const READ = { timeout: 15_000 };

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const row = (page: Page, id: string) => page.locator(`[data-local-session="${id}"]`);
const inMachine = (page: Page) => page.getByRole("button", { name: "PC 別" }).click();

const first = (over: Record<string, unknown> = {}) => sessionRow({ session_id: "first", name: "検索の速度の調査と、その後の見直し", last_chunk_at: ago(5.5 * MINUTE), ...over });
const second = sessionRow({ session_id: "second", name: "ログイン画面の改善", last_chunk_at: ago(3.5 * DAY) });

const worldOf = (over: Partial<LocalWorld> = {}) =>
  newWorld({
    session: first(),
    others: [second],
    replies: {
      "projects.list": listOf([]),
      // 席を持つチームが 0 件だと、チームの作成ダイアログが開いて一覧を覆う
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
    },
    ...over,
  });

// フロントの中の、左ペインの要素の位置と大きさ
const boxes = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((found) => found.map((e) => [e.className, e.getBoundingClientRect().toJSON()]));
const ROW_PARTS = ".nd-sessions li, .nd-session-name, .nd-session-time, .nd-session-meta, .nd-sessions h2";

// 次の間隔を待たずに受信させる。ページが見える状態へ戻ったときと同じ読み出し
const receive = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));

const reads = (world: LocalWorld) => world.calls.filter((c) => c.name === "local_sessions.list").length;

for (const [name, width] of [
  ["既定の幅", 270],
  ["一番狭い幅", 200],
] as const) {
  test.describe(`左ペインが${name}`, () => {
    test.beforeEach(async ({ page }) => {
      // スマートフォンの幅（360 px）は、左ペインの幅を使わない
      test.skip(page.viewportSize()!.width < 640 && width === 200, "左ペインを横に並べる幅だけで見る");
      await stubNetwork(page, { loginReady: true, finishLogin: true });
      await page.addInitScript((value) => localStorage.setItem("nd-side-pane", value), JSON.stringify({ open: true, width }));
    });

    test("時刻の表示の桁と単位が変わっても、名前の欄の幅と時刻の欄の位置が変わらない", async ({ page }) => {
      // つながらないマシンの行は、状態を確かめた時刻も出す
      const world = worldOf({ machine: machineRow({ state: "offline" }) });
      const show = (ms: number) => (world.session = first({ last_chunk_at: ago(ms), state: { kind: "waiting", at: ago(ms) } }));
      show(1.5 * MINUTE);
      await serveLocal(page, world);
      await signIn(page, "/");
      const times = row(page, "first").locator("time");
      await expect(times).toHaveText(["1 分前", "1 分前"]);
      const before = await boxes(page, ROW_PARTS);
      for (const [ms, text] of [
        [9.5 * MINUTE, "9 分前"],
        [10.5 * MINUTE, "10 分前"],
        [44.5 * MINUTE, "44 分前"],
        [1.5 * HOUR, "1 時間前"],
        [23.5 * HOUR, "23 時間前"],
        [1.5 * DAY, "1 日前"],
      ] as const) {
        show(ms);
        await receive(page);
        await expect(times).toHaveText([text, text], READ);
        expect(await boxes(page, ROW_PARTS), text).toEqual(before);
      }
      // 一番長い表示も、欄からはみ出さない
      expect(await times.evaluateAll((all) => all.map((e) => e.scrollWidth <= e.clientWidth))).toEqual([true, true]);
    });

    test("指示待ちと実行中の間で変わっても、並びが同じなら、どの行の位置と大きさも変わらない", async ({ page }) => {
      const world = worldOf();
      const turn = (kind: string) => (world.session = first({ state: { kind, at: ago(0) } }));
      // 状態別は、後ろの組がそのまま残るよう、2 つ目を停止中にして畳んだ見出しの位置を見る
      const container = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
      world.others = [{ ...second, container_id: container, place_state: "stopped" }];
      const project = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
      // コンテナのプロジェクトが見えないと、枠の一覧を出さない
      world.replies["projects.list"] = listOf([{ project_id: project, team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme-web", shared_document_repository: null }]);
      world.replies["repositories.list"] = listOf([]);
      world.replies["session_containers.list"] = listOf([
        { machine_id: second["machine_id"], session_id: container, project_id: project, repository: "acme/web", branch: null, name: null, repository_facts: null, consultation: null, continued_run: null, dismissed_runs: [], dismissed_items: [], state: "stopped", step: null, problem: null, unsaved: null, created_at: ago(DAY), updated_at: ago(DAY) },
      ]);
      turn("waiting");
      await serveLocal(page, world);
      await signIn(page, "/");
      await expect(row(page, "first")).toBeVisible();
      const watched = `${ROW_PARTS}, .nd-sessions-stopped`;
      for (const open of [async () => {}, () => inMachine(page)]) {
        turn("waiting");
        await open();
        await receive(page);
        await expect(row(page, "first")).toHaveAttribute("data-state", "idle", READ);
        const before = await boxes(page, watched);
        turn("working");
        await receive(page);
        await expect(row(page, "first")).toHaveAttribute("data-state", "running", READ);
        expect(await boxes(page, watched)).toEqual(before);
      }
    });

    test("中身の変わらない受信で、左ペインの要素が変わらず、動かない", async ({ page }) => {
      const world = worldOf();
      await serveLocal(page, world);
      await signIn(page, "/");
      await expect(row(page, "second")).toBeVisible();
      const before = await boxes(page, ".nd-side, .nd-side *");
      await page.evaluate(() => {
        const seen: string[] = [];
        Object.assign(window, { seen });
        new MutationObserver((all) => seen.push(...all.map((m) => `${m.type} ${m.target.nodeName}`))).observe(document.querySelector(".nd-sessions")!, { subtree: true, childList: true, attributes: true, characterData: true });
      });
      const from = reads(world);
      // ハートビートの時刻だけが変わる
      world.machine = { ...world.machine, last_heartbeat_at: ago(0) };
      await expect.poll(() => reads(world), READ).toBeGreaterThanOrEqual(from + 2);
      expect(await boxes(page, ".nd-side, .nd-side *")).toEqual(before);
      expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual([]);
    });

    test("行が増えてスクロールバーが出ても、前からある行の幅が変わらない", async ({ page }) => {
      const world = worldOf();
      await serveLocal(page, world);
      await signIn(page, "/");
      await expect(row(page, "second")).toBeVisible();
      const watched = '[data-local-session="first"], [data-local-session="first"] .nd-session-name, [data-local-session="first"] .nd-session-time';
      const before = await boxes(page, watched);
      world.others = [second, ...Array.from({ length: 30 }, (_, n) => ({ ...second, session_id: `more-${n}` }))];
      await expect(row(page, "more-29")).toBeAttached(READ);
      expect(await page.evaluate(() => [document.querySelector(".nd-sessions")!, document.scrollingElement!].some((e) => e.scrollHeight > e.clientHeight))).toBe(true);
      expect(await boxes(page, watched)).toEqual(before);
    });
  });
}

test("読み直せない間は、受信をやり直すたびに知らせを出し入れしない", async ({ page }) => {
  // 受信のやり直しを続けて待つので、既定の 30 秒に近づく
  test.setTimeout(60_000);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = worldOf();
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(row(page, "second")).toBeVisible();
  let failed = 0;
  await page.route("**/v1/machines/list", (route) => {
    if (route.request().method() === "POST") failed += 1;
    return route.abort();
  });
  const notice = page.locator(".nd-sessions").getByText("読み直せませんでした");
  await expect(notice).toBeVisible(READ);
  const before = await boxes(page, ROW_PARTS);
  // 描くたびに、一覧の位置が変わったかを残す
  await page.evaluate(() => {
    const moves: number[] = [];
    Object.assign(window, { moves });
    const top = () => document.querySelector(".nd-sessions h2")!.getBoundingClientRect().top;
    const start = top();
    const look = () => {
      if (top() !== start) moves.push(top());
      requestAnimationFrame(look);
    };
    look();
  });
  const from = failed;
  await expect.poll(() => failed, READ).toBeGreaterThanOrEqual(from + 2);
  expect(await page.evaluate(() => (window as unknown as { moves: number[] }).moves)).toEqual([]);
  expect(await boxes(page, ROW_PARTS)).toEqual(before);
});
