import { expect, type Page, test } from "@playwright/test";
import { listOf, machineRow, machineStop, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC の切り離し（docs/nd-factory/pc-stop.md）。無くした・壊れた PC（#2814）と、つながっている PC（#3002）。PC とスマートフォンの幅で打つ

const FLAGS = { ok: true, item: { flags: [{ name: "machine_detach", on: true }] } };
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("オフラインの PC をフロントだけで切り離し、ログインを外す手順と、替えるシークレットの名前を読む", async ({ page }) => {
  const lost = machineRow({ state: "offline" });
  const world = newWorld({ machine: lost, replies: { "feature_flags.get": FLAGS } });
  let machines = [lost];
  world.replies["machines.list"] = () => listOf(machines);
  world.replies["machine_detaches.create"] = (item: Record<string, unknown>) => {
    machines = [];
    return { ok: true, item: { machine_id: item["machine_id"], secret_names: ["ACME_API_TOKEN", "NPM_TOKEN"] } };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");

  await page.getByRole("button", { name: "このPC を切り離す" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "このPC を切り離す" }).click();

  const steps = page.locator('[data-part="machine-detached"]');
  await expect(steps).toBeVisible();
  for (const site of ["claude.ai", "github.com/settings/sessions", "github.com/settings/applications", "chatgpt.com", "console.aws.amazon.com", "myaccount.google.com"]) await expect(steps.locator(`a[href^="https://${site}"]`)).toBeVisible();
  for (const name of ["Claude", "GitHub", "Codex", "AWS の CLI", "Google Cloud の CLI"]) await expect(steps).toContainText(name);
  await expect(steps.locator('[data-part="detached-secrets"] li')).toHaveText(["ACME_API_TOKEN", "NPM_TOKEN"]);
  expect(world.calls.filter((c) => c.name === "machine_detaches.create").map(({ item }) => item)).toEqual([expect.objectContaining({ machine_id: lost["machine_id"], removal_kind: "compromised" })]);
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

const DETACH_ID = "01935b4e-7c2a-7d10-8f3e-00000000e401";
const COUNTED = { changes: 2, commits: 1, stashes: 0, digest: "a".repeat(64) };
const change = (id: string, path: string, over: Record<string, unknown> = {}) => ({ change_id: id.repeat(64), session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", repository: "acme/web", kind: "repo", path, choices: ["push", "export", "discard"], unknown: false, ...COUNTED, ...over });
type Reported = { phase: string; problem?: string; changes?: readonly unknown[]; at?: string };

/** つながっている PC を開く。PC が進めた結果は、machines.list の detach を差し替えて表す */
async function openConnected(page: Page, reported: Reported | null) {
  const machine = machineRow({ state: "online" });
  const world = newWorld({ machine, replies: { "feature_flags.get": FLAGS } });
  const become = (next: Reported | null) => {
    const progress = next === null ? null : { detach_id: DETACH_ID, problem: null, at: "2026-01-02T00:00:00.000Z", changes: null, ...next };
    machine["detach"] = { supported: true, progress };
    // 止め終えた後は、休ませた印がある
    if (next !== null && next.phase !== "stopping") machine["stop"] = machineStop({});
  };
  become(reported);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  return { world, become, part: page.locator('[data-part="machine-detach-connected"]'), answers: () => world.calls.filter((c) => c.name === "machine_detaches.create").map(({ item }) => item["connected"]) };
}

test("つながっている PC でも、機能を知らせていなければ「このPC を切り離す」を出さない", async ({ page }) => {
  const world = newWorld({ machine: machineRow({ state: "online" }), replies: { "feature_flags.get": FLAGS } });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  await expect(page.locator('[data-part="machine-stop"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "このPC を切り離す" })).toHaveCount(0);
});

test("つながっている PC を切り離し、止める・選ぶ・残すの進みと、切り離した結果を見る", async ({ page }) => {
  const { world, become, part, answers } = await openConnected(page, null);
  world.replies["machine_detaches.create"] = (item: Record<string, unknown>) => {
    become({ phase: (item["connected"] as { step: string }).step === "start" ? "stopping" : "answered" });
    return { ok: true, item: { machine_id: item["machine_id"], secret_names: [] } };
  };
  await part.getByRole("button", { name: "このPC を切り離す" }).click();
  await expect(part).toContainText("切り離すために止めています");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(answers()).toEqual([{ step: "start" }]);

  become({ phase: "choosing", changes: [change("b", "web"), change("c", "api")] });
  await expect(part).toContainText("変更の残し方を選ぶのを待っています", { timeout: 10_000 });

  // どれも選ばれておらず、選ぶまで次へ進めない。まとめて捨てるボタンは無い
  const next = part.getByRole("button", { name: "切り離しに進む" });
  await expect(part.getByRole("radio")).toHaveCount(6);
  await expect(part.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(part.getByRole("button")).toHaveText(["切り離しに進む"]);
  await expect(next).toBeDisabled();
  await expect(part.locator("fieldset").first()).toContainText("未コミットの変更 2・push していないコミット 1・stash 0");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await part.getByRole("group", { name: "web" }).getByRole("radio", { name: "push する" }).check();
  await expect(next).toBeDisabled();
  await expect(part).toContainText("残し方を選んでいない変更が 1 件あります");
  await part.getByRole("group", { name: "api" }).getByRole("radio", { name: "破棄する" }).check();

  // 消す直前の確認は 1 回だけで、確認するまで答えを送らない
  await next.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("push する 1 件・PC に書き出す 0 件・破棄する 1 件");
  expect(await fits(page)).toBe(true);
  expect(answers()).toHaveLength(1);
  await dialog.getByRole("button", { name: "消して切り離す" }).click();
  await expect(part).toContainText("選んだとおりに変更を残しています");
  await expect(dialog).toHaveCount(0);
  expect(answers().slice(1)).toEqual([
    {
      step: "answer",
      detach_id: DETACH_ID,
      answers: [
        { change_id: "b".repeat(64), choice: "push", ...COUNTED },
        { change_id: "c".repeat(64), choice: "discard", ...COUNTED },
      ],
    },
  ]);

  // PC が登録を解除すると、一覧から消える
  world.replies["machines.list"] = listOf([]);
  const done = page.locator('[data-part="machine-detach-done"]');
  await expect(done).toContainText("acme-pc を切り離しました", { timeout: 10_000 });
  await done.getByRole("button", { name: "閉じる" }).click();
  await expect(done).toHaveCount(0);
});

test("確かめた数が変わっていたら、新しい変更の一覧に戻って選び直す", async ({ page }) => {
  const { world, become, part, answers } = await openConnected(page, { phase: "choosing", changes: [change("b", "web")] });
  world.replies["machine_detaches.create"] = () => {
    become({ phase: "choosing", problem: "changed", at: "2026-01-02T00:01:00.000Z", changes: [change("b", "web", { changes: 3, digest: "d".repeat(64) })] });
    return { ok: false, status: 409, reason: "detach_changes_mismatch" };
  };
  await part.getByRole("radio", { name: "PC に書き出す" }).check();
  await part.getByRole("button", { name: "切り離しに進む" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "消して切り離す" }).click();
  await expect(part).toContainText("確認した一覧から変わりました");
  await expect(part.locator("fieldset")).toContainText("未コミットの変更 3");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(part.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(part.getByRole("button", { name: "切り離しに進む" })).toBeDisabled();
  expect(answers()).toHaveLength(1);
});

test("変更の一覧を作れなかった・変更を残せなかった結果を出し、やり直せる", async ({ page }) => {
  const { world, become, part, answers } = await openConnected(page, { phase: "failed", problem: "docker_unavailable" });
  world.replies["machine_detaches.create"] = (item: Record<string, unknown>) => {
    become({ phase: "choosing", problem: "save_failed", changes: [change("b", "web")] });
    return { ok: true, item: { machine_id: item["machine_id"], secret_names: [] } };
  };
  await expect(part).toContainText("変更の一覧を作成できませんでした");
  await expect(part.getByRole("alert")).toContainText("PC で Docker を使えません");
  await part.getByRole("button", { name: "もう一度始める" }).click();
  await expect(part.getByRole("alert")).toContainText("変更を残せなかったため、何も消していません");
  await expect(part.getByRole("radio")).toHaveCount(3);
  expect(answers()).toEqual([{ step: "start" }]);
});
