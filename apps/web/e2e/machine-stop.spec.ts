import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, listOf, machineStop, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC を休ませる・戻す（docs/nd-factory/pc-stop.md。#1924）。フロントは指示を送るだけで、PC が進めた結果は、machines.list の stop を差し替えて表す。PC とスマートフォンの幅で打つ

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const GENERATION = 41;

const container = (state: string) => ({
  machine_id: MACHINE,
  session_id: SES,
  project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a101",
  repository: "acme/web",
  branch: null,
  state,
  step: null,
  problem: null,
  unsaved: null,
  name: "acme-talk",
  short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
  consultation: null,
  created_at: "2026-01-02T00:00:00.000Z",
  updated_at: new Date().toISOString(),
});

const become = (world: LocalWorld, state: string, stop: Record<string, unknown>) => {
  world.replies["session_containers.list"] = listOf([container(state)]);
  world.machine["stop"] = stop;
};
const sent = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map(({ item }) => item);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const row = (page: Page) => page.locator('[data-local-session="claude-1"]');

test("確認を出さずに休ませ、待てなければ今すぐ止め、休止中の PC を「戻す」で戻す", async ({ page }) => {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", name: "acme-talk", last_chunk_at: new Date().toISOString() }) });
  become(world, "running", { supported: true, quit_supported: true, reported: null, wanted: null });
  // 指示は、PC が受けるまで wanted に残る
  const order = (kind: string) => (item: Record<string, unknown>) => {
    world.machine["stop"] = { ...(world.machine["stop"] as Record<string, unknown>), wanted: { kind, force: item["force"] === true, at: new Date().toISOString() } };
    return { ok: true, item: { machine_id: MACHINE } };
  };
  world.replies["machine_stops.create"] = order("rest");
  world.replies["machine_starts.create"] = order("start");
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const part = page.locator('[data-part="machine-stop"]');

  await part.getByRole("button", { name: "このPC を休ませる" }).click();
  await expect.poll(() => sent(world, "machine_stops.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, force: false })]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(part).toContainText("休ませる指示を送りました");

  // PC が止め始め、Git の書き込みを待っている
  become(world, "running", machineStop({ phase: "stopping", sessions: [SES] }, { sessions: [{ session_id: SES, step: "stop", git: "git push", commits: null }], failed: false }));
  await expect(part.locator('[data-part="rest-waiting"]')).toContainText("acme/web", { timeout: 10_000 });
  await expect(part.locator('[data-part="rest-waiting"]')).toContainText("git push");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await part.getByRole("button", { name: "今すぐ止める" }).click();
  await expect.poll(() => sent(world, "machine_stops.create").map(({ force }) => force)).toEqual([false, true]);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // 止め終えた。左の一覧のセッションの行にも出る
  become(world, "stopped", machineStop({ generation: GENERATION, sessions: [SES] }));
  await expect(part.getByText(/休止中（.+ から）/u)).toBeVisible({ timeout: 10_000 });
  await expect(part.getByRole("button", { name: "戻す", exact: true })).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await page.goto("/");
  await openStopped(page);
  await expect(row(page)).toContainText("休止中");
  expect(await fits(page)).toBe(true);

  await page.goto("/me/machines?item=environment");
  await part.getByRole("button", { name: "戻す", exact: true }).click();
  await expect.poll(() => sent(world, "machine_starts.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, generation: GENERATION })]);
  await expect(part).toContainText("戻しています");

  // PC が戻し終え、印を消した
  become(world, "running", { supported: true, quit_supported: true, reported: null, wanted: null });
  await expect(part.getByRole("button", { name: "このPC を休ませる" })).toBeVisible({ timeout: 10_000 });
  await expect(part).not.toContainText("休止中");
  await page.goto("/");
  await expect(row(page)).toBeVisible();
  await expect(row(page)).not.toContainText("休止中");
});

test("終了した後は PC で打つ 1 行で戻すことを読んでから、確認を出さずに nd-factory を終了する", async ({ page }) => {
  const world = newWorld();
  world.machine["stop"] = { supported: true, quit_supported: true, reported: null, wanted: null };
  world.replies["machine_stops.create"] = (item: Record<string, unknown>) => {
    world.machine["stop"] = { supported: true, quit_supported: true, reported: null, wanted: { kind: item["kind"], force: false, at: new Date().toISOString() } };
    return { ok: true, item: { machine_id: MACHINE } };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const part = page.locator('[data-part="machine-stop"]');
  const quit = part.locator('[data-part="machine-quit"]');

  await expect(quit).toContainText("ここから戻せません");
  await expect(quit).toContainText("node nd-runtime.mjs start");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await quit.getByRole("button", { name: "nd-factory を終了する" }).click();
  await expect.poll(() => sent(world, "machine_stops.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, kind: "quit", force: false })]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(part).toContainText("終了する指示を送りました");

  world.machine["stop"] = machineStop({ kind: "quit" });
  await expect(part).toContainText("終了しました", { timeout: 10_000 });
  await expect(part.locator("pre")).toHaveText("node nd-runtime.mjs start");
  await expect(part.getByRole("button", { name: "戻す", exact: true })).toHaveCount(0);
  expect(await fits(page)).toBe(true);
});

async function openStopped(page: Page): Promise<void> {
  await page.locator(".nd-sessions-stopped > summary").click();
  await expect(row(page)).toBeVisible();
}
