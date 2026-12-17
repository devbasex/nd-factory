import { expect, test } from "@playwright/test";
import { storeCount } from "./support/device-db.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";

// 送っている最中の操作を「送れなかった操作」に数えない（#966）。応答に 5 秒かかって成功する直の送信で、
// 送信中の記録は端末の保留の置き場に残るが、帯は一度も出ない

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const REPLY_MS = 5_000;

test("応答に 5 秒かかって成功する送信で、「送れなかった操作」の帯が一度も出ない", async ({ page }) => {
  test.setTimeout(60_000);
  const world = newWorld({ session: null });
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "teams.create": { ok: true, item: { team_id: TEAM } },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  // 後から足した差し替えが先に当たる。答えを 5 秒遅らせてから、会話の作り物のサーバーへ渡す
  await page.route("**/v1/teams/create", async (route) => {
    if (route.request().method() === "POST") await new Promise((resolve) => setTimeout(resolve, REPLY_MS));
    await route.fallback();
  });
  await signIn(page, "/approvals");
  await expect(page.locator(".nd-teams > button")).toBeVisible({ timeout: 10_000 });
  // 端末のデータを開き終えてから押す（送信中の記録が端末の保留の置き場に残る形にする）
  await expect.poll(() => storeCount(page, "keys"), { timeout: 10_000 }).toBeGreaterThan(0);

  // 帯の文が一度でも出たら印を付ける
  await page.evaluate(() => {
    const w = window as unknown as { heldSeen: boolean };
    w.heldSeen = false;
    const check = () => {
      if (document.body.textContent?.includes("送れなかった操作")) w.heldSeen = true;
    };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
    check();
  });
  const heldSeen = () => page.evaluate(() => (window as unknown as { heldSeen: boolean }).heldSeen);

  await page.locator(".nd-teams > button").click();
  await page.locator(".nd-teams").getByRole("button", { name: "チームを作成" }).click();
  const dialog = page.getByRole("dialog", { name: "チームを作成" });
  await dialog.getByRole("textbox").fill("carul");
  await dialog.getByRole("button", { name: "作成", exact: true }).click();

  // 送っている最中は、二重の送信を防ぐ記録が保留の置き場にある
  await expect.poll(() => storeCount(page, "held"), { timeout: 5_000 }).toBe(1);
  await expect.poll(() => world.calls.filter((c) => c.name === "teams.create").length, { timeout: 15_000 }).toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => storeCount(page, "held")).toBe(0);
  expect(await heldSeen()).toBe(false);
});
