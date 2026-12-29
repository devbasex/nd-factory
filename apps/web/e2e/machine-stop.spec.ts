import { expect, type Page, test } from "@playwright/test";
import { containerRow } from "./support/element-talk.ts";
import { listOf, machineStop, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC を休ませる・終了する所（docs/nd-factory/pc-stop.md。#1924）の、スマートフォンの幅の配置。指示と進みは、単体テストの test/machines-app.test.tsx が見る

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
}

test("止めるのを待つ間・休止中・終了した後が、横にはみ出さず、押せる要素が下限の大きさ以上", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "狭い幅だけで見る");
  const world = newWorld();
  world.replies["session_containers.list"] = listOf([containerRow(SES, { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a101", name: "acme-talk", short_id: null })]);
  world.machine["stop"] = machineStop({ phase: "stopping", sessions: [SES] }, { sessions: [{ session_id: SES, step: "stop", git: "git push", commits: null }], failed: false });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const part = page.locator('[data-part="machine-stop"]');
  await expect(part.locator('[data-part="rest-waiting"]')).toContainText("git push");
  await sound(page);
  for (const [kind, text] of [["rest", /休止中（.+ から）/u], ["quit", "終了しました"]] as const) {
    world.machine["stop"] = machineStop({ kind, sessions: [SES] });
    await page.reload();
    await expect(part).toContainText(text);
    await sound(page);
  }
});
