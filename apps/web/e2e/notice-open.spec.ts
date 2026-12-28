import { readFileSync } from "node:fs";
import { type BrowserContext, expect, type Page, test, type Worker } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signInSaved, stubNetwork } from "./support/network.ts";
import { waitingRows } from "./support/panel.ts";

// 承認の依頼の通知と、開いているページ（#2290）。一覧に行が出てから通知を出し、押すと今のページのまま依頼を開く。
// ヘッドレスのブラウザーは通知を許さず、合成した押下では窓を前に出せないので、その 2 つの口だけを記録に替える

test.use({ serviceWorkers: "allow" });
test.skip(({ viewport }) => viewport?.width === 768);

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MERGE = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal[2]!.item;
const ID = String(MERGE["approval_id"]);
const LISTED = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.filter((row) => row["approval_id"] === ID);
const { machine_id: MACHINE, container_id: CONTAINER } = MERGE["place"] as { machine_id: string; container_id: string };
const ASKED = `/approvals?item=${encodeURIComponent(`approval:${ID}`)}`;

function worldOf(waiting: { rows: Row[] }): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" }, name: "acme-first", state: { kind: "waiting", at: new Date().toISOString() } }) });
  world.replies = {
    "teams.list": (sampleOf("teams.list") as { normal: unknown[] }).normal[0],
    "projects.list": listOf((sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items.filter((p) => p["project_id"] === MERGE["project_id"])),
    "session_queues.list": listOf([]),
    "notices.list": listOf([]),
    "approvals.list": () => listOf(waiting.rows),
    "approvals.get": { ok: true, item: MERGE },
  };
  return world;
}

async function open(context: BrowserContext, page: Page, world: LocalWorld, path: string): Promise<Worker> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signInSaved(page, path);
  await expect(page.locator('[data-nav="waiting"]:visible')).toBeVisible();
  return context.serviceWorkers()[0] ?? context.waitForEvent("serviceworker");
}

// 送る側の代わりに、届いた通知を Service Worker へ渡す
async function push(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const registered = new Promise<string>((resolve) => cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId)));
  await cdp.send("ServiceWorker.enable");
  const { origin } = new URL(page.url());
  const data = JSON.stringify({ title: "承認: 請求の API の本番へのマージ", body: "acme-web", url: `${origin}${ASKED}`, tag: ID, kind: "approval" });
  await cdp.send("ServiceWorker.deliverPushMessage", { origin, registrationId: await registered, data });
}

// 端末の通知を押す代わりに、押下を Service Worker へ渡す。呼ばれた口を順に返す
function press(page: Page, worker: Worker): Promise<string[]> {
  return worker.evaluate(async (url) => {
    const seen: string[] = [];
    const scope = self as unknown as { WindowClient: { prototype: object }; clients: object };
    Object.assign(scope.WindowClient.prototype, { focus: async () => void seen.push("focus") });
    Object.assign(scope.clients, { openWindow: async () => void seen.push("open") });
    let done: Promise<unknown> = Promise.resolve();
    const notification = { data: { url }, close: () => void seen.push("close") };
    self.dispatchEvent(Object.assign(new Event("notificationclick"), { notification, waitUntil: (work: Promise<unknown>) => (done = work) }));
    await done;
    return seen;
  }, new URL(ASKED, page.url()).href);
}

test("開いているページの一覧に行が出てから、通知が出る", async ({ context, page }) => {
  const waiting = { rows: [] as Row[] };
  const worker = await open(context, page, worldOf(waiting), "/approvals");
  await expect(waitingRows(page)).toHaveCount(0);
  // 通知を出した時刻と、行が出た時刻を残す
  await worker.evaluate(() => {
    const { registration } = self as unknown as { registration: object };
    Object.assign(self, { ndShown: [] as number[] });
    Object.assign(registration, { showNotification: async () => void (self as unknown as { ndShown: number[] }).ndShown.push(Date.now()) });
  });
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-section="waiting"] [data-row]') === null) return;
      Object.assign(window, { ndListedAt: Date.now() });
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  waiting.rows = LISTED;
  await push(context, page);
  const shown = () => worker.evaluate(() => (self as unknown as { ndShown: number[] }).ndShown);
  await expect.poll(async () => (await shown()).length).toBe(1);
  await expect(waitingRows(page)).toHaveCount(1);
  const listedAt = await page.evaluate(() => (window as unknown as { ndListedAt: number }).ndListedAt);
  expect((await shown())[0]).toBeGreaterThanOrEqual(listedAt);
});

test("通知を押すと、今のページのまま依頼の詳細が開き、会話へ戻ると書きかけの文が残っている", async ({ context, page }) => {
  const worker = await open(context, page, worldOf({ rows: LISTED }), `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`);
  const composer = page.locator("main textarea").first();
  await composer.fill("書きかけの指示");
  await page.evaluate(() => void Object.assign(window, { ndMark: true }));
  const calls = await press(page, worker);
  expect(calls).toEqual(["close", "focus"]);
  await expect(page.locator('main [data-part="detail"]')).toContainText("請求の API の本番へのマージ");
  expect(new URL(page.url()).pathname).toBe("/approvals");
  // 読み込み直していない
  expect(await page.evaluate(() => "ndMark" in window)).toBe(true);
  expect(context.pages()).toHaveLength(1);
  await page.goBack();
  await expect(composer).toHaveValue("書きかけの指示");
});

test("移ると消える書きかけがあるページでは移らずに知らせ、「依頼へ移る」を押したときだけ移る", async ({ context, page }) => {
  // 幅の広い配置は設定のパネルを描き続けるので、移っても書きかけが消えない
  test.skip(page.viewportSize()!.width >= 640);
  const worker = await open(context, page, worldOf({ rows: LISTED }), "/me?item=profile");
  const name = page.getByRole("textbox", { name: "表示名" });
  await name.fill("書きかけの名前");
  expect(await press(page, worker)).toEqual(["close", "focus"]);
  const toast = page.getByRole("alert").filter({ hasText: "書きかけの入力があります" });
  await expect(toast).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/me");
  await expect(name).toHaveValue("書きかけの名前");
  await page.getByRole("button", { name: "依頼へ移る" }).click();
  await expect(page.locator('main [data-part="detail"]')).toContainText("請求の API の本番へのマージ");
});
