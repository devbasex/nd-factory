import { expect, type Locator, test } from "@playwright/test";
import { listOf, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 過去のセッション（R25）と、左ペインに残す停止中のセッション（#991）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const sesOf = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e41${n}`;

const container = (n: number, days: number, over: Record<string, unknown> = {}) => ({
  machine_id: MACHINE, session_id: sesOf(n), project_id: PROJECT, repository: "acme/web", branch: null, name: null, short_id: n, repository_facts: null, consultation: null,
  continued_run: null, dismissed_runs: [], dismissed_items: [], state: "stopped", step: null, problem: null, unsaved: null, created_at: ago(days), updated_at: ago(days), ...over,
});
const talk = (id: string, n: number, days: number) => sessionRow({ container_id: sesOf(n), place: { name: "web" }, place_state: "stopped", session_id: id, title: id, started_at: ago(days), last_chunk_at: ago(days) });

test("古いものは過去のセッションにだけ並び、固定すると読み直しても左ペインに残り、まとめて削除できる", async ({ page }) => {
  const world = newWorld({ session: talk("recent", 1, 1), others: [talk("old", 2, 20), talk("dirty", 3, 20), talk("gone", 4, 1)] });
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([]);
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner", version: 1 }]);
  world.replies["session_queues.list"] = listOf([]);
  world.replies["session_containers.list"] = listOf([container(1, 1), container(2, 20), container(3, 20, { unsaved: UNSAVED })]);
  world.replies["session_containers.delete"] = { ok: true, item: { session_id: sesOf(2), state: "deleting" } };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/sessions");
  const side = page.locator(".nd-side [data-local-session]");
  const main = page.locator("main");
  const row = (id: string) => main.locator(`[data-local-session="${id}"]`);
  // コンテナの無い会話の記録（gone）は並べず、並べた行はどれも選べる（#1104）
  await expect(main.locator("[data-local-session]")).toHaveCount(3);
  await expect(row("gone")).toHaveCount(0);
  for (const id of ["recent", "old", "dirty"]) await expect(page.getByRole("checkbox", { name: `${id} を選ぶ` })).toBeEnabled();
  await expect(side).toHaveCount(2);
  expect(await smallTargets(page)).toEqual([]);
  // 選ぶ欄と「⋯」は、同じ行に並ぶ。短いセッション ID は補足の行に文字で出す（#1083）
  const topOf = async (target: Locator) => (await target.boundingBox())?.y;
  expect(await topOf(row("old").getByRole("button", { name: "old の操作" }))).toBe(await topOf(row("old").locator(".nd-past-check")));
  await expect(row("old").locator('.nd-session-meta > [data-part="short-id"]')).toHaveText("S2");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await row("old").getByRole("button", { name: "old の操作" }).click();
  await row("old").getByRole("button", { name: "左ペインに固定" }).click();
  await expect(side).toHaveCount(3);
  await expect(row("old").locator('[data-part="pinned"]')).toBeVisible();
  // 端末へ書き終えるまでに、次の受信を 1 回はさむ
  const reads = () => world.calls.filter((c) => c.name === "local_sessions.list").length;
  const before = reads();
  await expect.poll(reads, { timeout: 15_000 }).toBeGreaterThan(before);
  await page.reload();
  await expect(side).toHaveCount(3, { timeout: 10_000 });

  for (const id of ["old", "dirty"]) await page.getByRole("checkbox", { name: `${id} を選ぶ` }).check();
  await page.getByRole("button", { name: "選んだセッションを削除（2 件）" }).click();
  const dialog = page.getByRole("dialog", { name: "2 件のセッションを削除しますか" });
  await expect(dialog).toContainText("未保存の変更がある 1 件も削除します");
  await expect(dialog).toContainText("dirty: 保存していない変更 2 件");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  world.replies["session_containers.list"] = listOf([container(1, 1)]);
  await dialog.getByRole("button", { name: "変更も含めて削除する" }).click();
  await expect(main.locator('[data-part="past-result"]')).toContainText("2 件の削除を指示しました");
  const sent = world.calls.filter((c) => c.name === "session_containers.delete").map((c) => c.item);
  expect(sent.map((item) => [item["session_id"], item["confirmed"]])).toEqual(expect.arrayContaining([[sesOf(2), undefined], [sesOf(3), UNSAVED]]));
});

test("最初の描画は動いているセッションだけを読み、過去のセッションは一覧の下端まで読み進めたときと開いたときに読む（#1267）", async ({ page }) => {
  // 1 ページの上限（100 件）を超える数の、止まった置き場の会話
  const ended = Array.from({ length: 120 }, (_, n) => sessionRow({ container_id: `old-place-${n}`, place: { name: `old-place-${n}` }, place_state: "stopped", session_id: `ended-${n}`, title: `ended-${n}`, started_at: ago(20), last_chunk_at: ago(20) }));
  // 左の列の下端が最初は見えないだけの、動いている会話
  const live = Array.from({ length: 40 }, (_, n) => sessionRow({ container_id: `live-place-${n}`, place: { name: `live-place-${n}` }, place_state: "running", session_id: `live-${n}`, title: `live-${n}`, started_at: ago(0), last_chunk_at: ago(0) }));
  const world = newWorld({ session: live[0]!, others: [...live.slice(1), ...ended, talk("old", 2, 20)] });
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([]);
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner", version: 1 }]);
  world.replies["session_queues.list"] = listOf([]);
  world.replies["session_containers.list"] = listOf([container(2, 20)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  const statesRead = () => world.calls.filter((c) => c.name === "local_sessions.list" && c.item["session_id"] === undefined).map((c) => c.item["state"] ?? "all");
  const endedReads = () => statesRead().filter((state) => state === "ended").length;
  await signIn(page, "/");
  const edge = page.locator('[data-part="past-edge"]').first();
  await expect(edge).toBeAttached({ timeout: 10_000 });
  // 最初の描画の読み出しは、動いているセッションの 1 回で、5 秒ごとの読み直しも動いているセッションだけを読む
  expect(statesRead()[0]).toBe("active");
  await expect.poll(() => statesRead().filter((state) => state === "active").length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  expect(endedReads()).toBe(0);
  expect(statesRead()).not.toContain("all");

  // 一覧の下端まで読み進めると読む
  await edge.scrollIntoViewIfNeeded();
  await expect.poll(endedReads, { timeout: 10_000 }).toBe(1);

  // 過去のセッションを開くと読み、止まった会話の名前で並ぶ
  await page.goto("/sessions");
  await expect.poll(endedReads, { timeout: 10_000 }).toBe(2);
  await expect(page.locator('main [data-local-session="old"]')).toBeVisible({ timeout: 10_000 });
  expect(statesRead()).not.toContain("all");
});
