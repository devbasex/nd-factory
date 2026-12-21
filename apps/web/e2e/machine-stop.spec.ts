import { expect, type Page, test } from "@playwright/test";
import { listOf, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC を休ませる・戻す（#1769。docs/nd-factory/pc-stop.md、モックは docs/nd-factory/mock/pc-stop/）。所有PC（R19）の動作環境の状態の行とボタンと、
// 休ませた PC の左の一覧の帯とセッションの行を、作り物のサーバーで確かめる。幅の枠（phone・tablet・desktop）のどれでも打つ

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const RESTED = /休止中（\d{2}:\d{2} から）/;

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const stopOf = (over: object = {}) => ({ supported: true, mark: null, progress: null, wanted: null, ...over });
const markOf = (over: object = {}) => ({ kind: "rest", generation: 4, stopped_at: new Date().toISOString(), from: "front", sessions: [SES], phase: "stopped", left: [], ...over });
const container = (session_id: string, state: string, short_id: number) => ({
  machine_id: MACHINE, session_id, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001", repository: "acme/web", branch: "main", name: null, state, step: null, problem: null,
  unsaved: null, short_id, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z",
});
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("R19 で休ませると、止めている段と待っているものと残りの見込みを出し、今すぐ止められ、休止中になると「戻す」で戻せる。確認のダイアログは出さない", async ({ page }) => {
  const world = newWorld({
    machine: machineRow({ stop: stopOf() }),
    replies: {
      "session_containers.list": listOf([container(SES, "running", 5)]),
      "machine_stops.create": { ok: true, item: { machine_id: MACHINE } },
      "machine_starts.create": { ok: true, item: { machine_id: MACHINE } },
    },
  });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const part = page.locator('[data-part="local-machines"] [data-part="machine-stop"]');
  const state = part.locator(".nd-machine-stop-state");
  await expect(state).toHaveText("動いています");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  // 押すと PC が受けて止め始める。押した後は読み直しで段が進む
  world.machine["stop"] = stopOf({ mark: markOf({ phase: "stopping" }), progress: { sessions: [{ session_id: SES, step: "push", git: "git push", commits: 2 }], failed: false } });
  await part.getByRole("button", { name: "このPC を休ませる", exact: true }).click();
  await expect(part).toContainText("止めています");
  await expect(part.locator('[data-step="now"]')).toHaveText("変更が残ることを確認する");
  await expect(part.locator('[data-step="done"]')).toHaveCount(4);
  await expect(part).toContainText("待っているもの: S5 acme/web の git push（Git の書き込みが終わるまで止めません）");
  await expect(part).toContainText("残り 最長 12 分の見込み");
  await expect(part).toContainText("push していないコミット: 2");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  await part.getByRole("button", { name: "今すぐ止める", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "machine_stops.create").map((c) => c.item["force"] ?? false)).toEqual([false, true]);

  // 止め終えると、休止中と時刻と、戻すと再開するセッションと戻し方を出す
  world.machine["stop"] = stopOf({ mark: markOf() });
  await expect(state).toHaveText(RESTED, { timeout: 10_000 });
  await expect(part).toContainText("止める前に動いていた S5 acme/web だけを再開します");
  await expect(part).toContainText("nd-runtime start");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await part.getByRole("button", { name: "戻す", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "machine_starts.create").map((c) => c.item["generation"])).toEqual([4]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("休ませた PC はつながらなくても異常を知らせず、左の一覧の帯とセッションの行に「休止中」と「戻す」を出す", async ({ page }) => {
  const world = newWorld({
    machine: machineRow({ state: "offline", last_heartbeat_at: "2026-01-02T00:00:00.000Z", collector_state: "docker_unavailable", stop: stopOf({ mark: markOf() }) }),
    // 止まったセッションは、最近使ったものだけを一覧に出す
    session: sessionRow({ container_id: SES, last_chunk_at: new Date().toISOString() }),
    others: [sessionRow({ session_id: "organizer-2", container_id: OTHER, name: "acme-older", last_chunk_at: new Date().toISOString() })],
    replies: {
      "session_containers.list": listOf([container(SES, "stopped", 5), container(OTHER, "stopped", 6)]),
      "machine_starts.create": { ok: true, item: { machine_id: MACHINE } },
    },
  });
  await serveLocal(page, world);
  await signIn(page, "/");
  const nav = page.locator(".nd-sessions");
  // 状態別の並びでは、一覧の上に休ませた PC の帯を出す
  const band = nav.locator('[data-part="rested-machine"]');
  await expect(band).toContainText(RESTED);
  await expect(band.getByRole("button", { name: "戻す", exact: true })).toBeVisible();
  await expect(page.getByText("PC に接続できません")).toHaveCount(0);
  await expect(page.getByText("Docker を使えません")).toHaveCount(0);
  expect(await fits(page)).toBe(true);

  // PC 別の並びでは、PC の見出しの下に出す。休ませる操作で止めたセッションの行にだけ「休止中」を添える
  await page.getByRole("button", { name: "PC 別" }).click();
  const group = nav.locator(`section[data-machine="${MACHINE}"]`);
  await expect(group.getByRole("img", { name: "休止中" })).toBeVisible();
  await expect(group).toContainText(RESTED);
  await group.locator("details.nd-sessions-stopped > summary").click();
  await expect(nav.locator('[data-local-session="organizer-1"] [data-part="rested"]')).toHaveText("休止中");
  await expect(nav.locator('[data-local-session="organizer-2"] [data-part="rested"]')).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await group.getByRole("button", { name: "戻す", exact: true }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "machine_starts.create").map((c) => c.item["generation"])).toEqual([4]);

  // 所有PC の要約も、オフラインでなく休止中にする
  await page.goto("/me/machines");
  await expect(page.locator('[data-item="environment"]')).toContainText(RESTED);
  await expect(page.locator('[data-item="environment"]')).not.toHaveAttribute("data-item-state", "action");
});
