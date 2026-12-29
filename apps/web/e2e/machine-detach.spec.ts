import { expect, type Page, test } from "@playwright/test";
import { listOf, machineRow, machineStop, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC の切り離し（docs/nd-factory/pc-stop.md。#2814・#3002）の、スマートフォンの幅の配置。進みと送る値は、単体テストの test/machines-app.test.tsx が見る

const change = (id: string, path: string) => ({ change_id: id.repeat(64), session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", repository: "acme/web", kind: "repo", path, choices: ["push", "export", "discard"], unknown: false, changes: 2, commits: 1, stashes: 0, digest: "a".repeat(64) });
async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
}

test("変更の残し方・消す直前の確認・切り離した後の手順が、横にはみ出さず、押せる要素が下限の大きさ以上", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "狭い幅だけで見る");
  const progress = { detach_id: "01935b4e-7c2a-7d10-8f3e-00000000e401", problem: null, at: "2026-01-02T00:00:00.000Z", phase: "choosing", changes: [change("b", "web"), change("c", "api")] };
  const machine = machineRow({ state: "online", stop: machineStop({}), detach: { supported: true, progress } });
  const world = newWorld({ machine, replies: { "feature_flags.get": { ok: true, item: { flags: [{ name: "machine_detach", on: true }] } } } });
  world.replies["machine_detaches.create"] = () => {
    world.replies["machines.list"] = listOf([]);
    return { ok: true, item: { machine_id: machine["machine_id"], secret_names: ["ACME_API_TOKEN", "NPM_TOKEN"] } };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const part = page.locator('[data-part="machine-detach-connected"]');
  await expect(part.getByRole("radio")).toHaveCount(6);
  await sound(page);
  for (const path of ["web", "api"]) await part.getByRole("group", { name: path }).getByRole("radio", { name: "push する" }).check();
  await part.getByRole("button", { name: "切り離しに進む" }).click();
  await expect(page.getByRole("dialog")).toContainText("push する 2 件");
  await sound(page);

  Object.assign(machine, machineRow({ state: "offline" }));
  await page.reload();
  await page.getByRole("button", { name: "このPC を切り離す" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "このPC を切り離す" }).click();
  await expect(page.locator('[data-part="machine-detached"] [data-part="detached-secrets"]')).toBeVisible();
  await sound(page);
});
