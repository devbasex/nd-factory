import { expect, type Page, test, type TestInfo } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { NETWORK_4G, type NetworkSetting, recordTiming, throttle } from "./support/measure.ts";
import { goOffline, signInSaved, type StubOptions, stubNetwork, USER_ID } from "./support/network.ts";

// 本番の配信物の端末のデータ（docs/nd-factory/detail/web-data.md）。サインインした端末が暗号化した写しを残し、
// 開き直したときに API を待たずに出すことと、その時間（S6 の「端末の写しから 1 秒」）を確かめる。
// 429 を受けて待つ長さは test/read.test.tsx と test/offline/api-transport.test.ts、API がそのヘッダーを公開することは infra/test/app-stack/api.test.ts が見る

test.use({ serviceWorkers: "allow" });
// 1 件で 12 回開き直すので、負荷のある機械では既定の 30 秒を超える
test.setTimeout(60_000);

const NETWORK: StubOptions = { loginReady: true, finishLogin: true, samples: true };
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";
const QUEUE = "/approvals";
const DETAIL = `/p/${PROJECT}/approvals/${APPROVAL}`;
const ROW = ":is(main, .nd-side-approvals) [data-section] [data-row]";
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

async function signedIn(page: Page, network: StubOptions = { ...NETWORK }): Promise<Awaited<ReturnType<typeof stubNetwork>>> {
  const rec = await stubNetwork(page, network);
  await signInSaved(page, QUEUE);
  await expect(page.locator(ROW).first()).toBeVisible();
  await page.goto(DETAIL);
  await expect(page.locator(MATERIAL)).toBeVisible();
  await page.goto("/me?item=profile");
  await expect(page.getByText(USER_ID)).toBeVisible();
  await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["places", "approvals-list", "approval", "self"]));
  return rec;
}

/** path を 3 回開き、中身が初めて出るまでの時間の中央値を記録する */
async function measure(page: Page, name: string, path: string, selector: string, setting: NetworkSetting, info: TestInfo): Promise<void> {
  const times: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    await page.goto(path);
    await expect(page.locator(selector).first()).toBeVisible();
    times.push(await firstSeen(page));
  }
  const median = times.toSorted((a, b) => a - b)[1]!;
  info.annotations.push({ type: "timing", description: `${name}: ${median} ms（${times.join("・")}）` });
  await recordTiming(name, median, setting, info);
}

test("承認待ちの一覧・承認資料・アカウントの設定を、4G 相当の回線でもつながらないままでも端末の写しから出し、つながると続けて使える。開くまでの時間を記録する", async ({ page }, info) => {
  const network: StubOptions = { ...NETWORK };
  const rec = await signedIn(page, network);
  // token は暗号化した IndexedDB だけに置く
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage }));
  expect(stored).not.toMatch(/oidc\.user:|example-refresh|access_token/);

  const setting = await throttle(page);
  await watchFirst(page, `${ROW}, ${MATERIAL}`);
  network.delayMs = DELAY_MS;
  await measure(page, "端末の写し: 4G 相当で承認待ちの一覧を開く", QUEUE, ROW, setting, info);
  await measure(page, "端末の写し: 4G 相当で承認資料を開く", DETAIL, MATERIAL, setting, info);

  await goOffline(page);
  const before = rec.api.length;
  await measure(page, "端末の写し: つながらずに承認待ちの一覧を開く", QUEUE, ROW, setting, info);
  await measure(page, "端末の写し: つながらずに承認資料を開く", DETAIL, MATERIAL, setting, info);
  await page.goto("/me?item=profile");
  await expect(page.getByText(USER_ID)).toBeVisible();
  expect(rec.api).toHaveLength(before);

  network.delayMs = 0;
  await page.unroute(/^https:\/\/(acme-test\.auth|api)\.example\.com\//);
  await page.context().setOffline(false);
  await expect.poll(() => rec.api.length).toBeGreaterThan(before);
  await expect(page.locator(".nd-teams > button")).toBeVisible();
  await expect(page.locator('[data-state="signin"]')).toHaveCount(0);
});
