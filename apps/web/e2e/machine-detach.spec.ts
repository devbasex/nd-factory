import { expect, type Page, test } from "@playwright/test";
import { listOf, machineRow, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 無くした・壊れた PC の切り離し（#2814。docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。PC とスマートフォンの幅で打つ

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

test("つながっている PC には「このPC を切り離す」を出さない", async ({ page }) => {
  const world = newWorld({ machine: machineRow({ state: "online", detach: { supported: true, progress: null } }), replies: { "feature_flags.get": FLAGS } });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  await expect(page.locator('[data-part="machine-stop"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "このPC を切り離す" })).toHaveCount(0);
});
