import { requestProblem } from "@nd-factory/contracts/reasons";
import { expect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { NETWORK_4G, recordTiming, throttle } from "./support/measure.ts";
import { signIn, type StubOptions, stubNetwork, USER_ID } from "./support/network.ts";

// 本番の配信物の端末のデータ（docs/nd-factory/detail/web-data.md）。サインインした端末が暗号化した写しを残し、
// 開き直したときに API を待たずに出すことと、その時間（S6 の「端末の写しから 1 秒」）を確かめる

test.use({ serviceWorkers: "allow" });

const NETWORK: StubOptions = { loginReady: true, finishLogin: true, samples: true };
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";
const QUEUE = "/approvals";
const DETAIL = `/p/${PROJECT}/approvals/${APPROVAL}`;
const ROW = "main [data-section] [data-row]";
const MATERIAL = "main [data-material]";
// 往復 1 回と、応答を待つ間
const DELAY_MS = NETWORK_4G.latencyMs * 2;

/** 開いてから、その要素が初めて描かれるまでの時間を、ページの中で測る */
async function watchFirst(page: Page, selector: string): Promise<void> {
  await page.addInitScript((target) => {
    const seen = () => {
      if (document.querySelector(target) === null) return;
      document.documentElement.dataset["ndFirst"] ??= String(Math.round(performance.now()));
    };
    new MutationObserver(seen).observe(document, { childList: true, subtree: true });
  }, selector);
}
const firstSeen = async (page: Page) => Number(await page.evaluate(() => document.documentElement.dataset["ndFirst"]));

/** Service Worker の取得は差し替えを通らないので、設定の値の保存が済んでからサインインの頁の移動を始める */
async function signInSaved(page: Page): Promise<void> {
  await page.goto(QUEUE);
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));
  await expect.poll(() => page.evaluate(async () => (await caches.match("/config.json")) !== undefined)).toBe(true);
  await signIn(page, QUEUE);
}

async function signedIn(page: Page, network: StubOptions = { ...NETWORK }): Promise<Awaited<ReturnType<typeof stubNetwork>>> {
  const rec = await stubNetwork(page, network);
  await signInSaved(page);
  await expect(page.locator(ROW).first()).toBeVisible();
  await page.goto(DETAIL);
  await expect(page.locator(MATERIAL)).toBeVisible();
  await page.goto("/me");
  await expect(page.getByText(USER_ID)).toBeVisible();
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["places", "approvals-list", "approval", "self"]));
  return rec;
}

/** 利用者プールと API への要求をすべて失敗にし、ブラウザーもオフラインにする */
async function goOffline(page: Page): Promise<void> {
  await page.route(/^https:\/\/(acme-test\.auth|api)\.example\.com\//, (route) => route.abort("internetdisconnected"));
  await page.context().setOffline(true);
}

test("つながらないまま開き直すと、承認待ちの一覧・承認資料・自分の設定を端末の写しから出し、つながると続けて使える", async ({ page }) => {
  const rec = await signedIn(page);
  // token は暗号化した IndexedDB だけに置く
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage }));
  expect(stored).not.toMatch(/oidc\.user:|example-refresh|access_token/);

  await goOffline(page);
  const before = rec.api.length;
  await page.goto(QUEUE);
  await expect(page.locator(ROW).first()).toBeVisible();
  await page.goto(DETAIL);
  await expect(page.locator(MATERIAL)).toBeVisible();
  await page.goto("/me");
  await expect(page.getByText(USER_ID)).toBeVisible();
  expect(rec.api).toHaveLength(before);

  await page.unroute(/^https:\/\/(acme-test\.auth|api)\.example\.com\//);
  await page.context().setOffline(false);
  await expect.poll(() => rec.api.length).toBeGreaterThan(before);
  await expect(page.locator(".nd-place > button")).toBeVisible();
  await expect(page.locator('[data-state="signin"]')).toHaveCount(0);
});

test("呼びすぎ（429）を受けた読み出しは、別のオリジンの API が公開した Retry-After の長さだけ待って送り直す", async ({ page }) => {
  const asked: number[] = [];
  await stubNetwork(page, {
    ...NETWORK,
    answer: (op) => {
      if (op !== "approvals.list") return undefined;
      asked.push(Date.now());
      if (asked.length > 1) return undefined;
      const { status, body } = requestProblem("too_many_requests");
      return { status, json: body, headers: { "retry-after": "2" } };
    },
  });
  await signInSaved(page);
  // ヘッダーを読めなければ 60 秒待つので、この時間では出ない
  await expect(page.locator(`main a[href$="${APPROVAL}"]`).first()).toBeVisible({ timeout: 8_000 });
  expect(asked[1]! - asked[0]!).toBeGreaterThanOrEqual(1_900);
});

for (const [name, path, selector, offline] of [
  ["端末の写し: つながらずに承認待ちの一覧を開く", QUEUE, ROW, true],
  ["端末の写し: つながらずに承認資料を開く", DETAIL, MATERIAL, true],
  ["端末の写し: 4G 相当で承認待ちの一覧を開く", QUEUE, ROW, false],
  ["端末の写し: 4G 相当で承認資料を開く", DETAIL, MATERIAL, false],
] as const) {
  test(`${name}までの時間を測って記録する`, async ({ page }, info) => {
    const network: StubOptions = { ...NETWORK };
    await signedIn(page, network);
    const setting = await throttle(page);
    if (offline) await goOffline(page);
    else network.delayMs = DELAY_MS;
    await watchFirst(page, selector);
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await page.goto(path);
      await expect(page.locator(selector).first()).toBeVisible();
      times.push(await firstSeen(page));
    }
    const median = times.toSorted((a, b) => a - b)[2]!;
    info.annotations.push({ type: "timing", description: `${name}: ${median} ms（${times.join("・")}）` });
    await recordTiming(name, median, setting, info);
  });
}
