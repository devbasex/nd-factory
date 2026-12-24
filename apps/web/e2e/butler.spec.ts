import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingList } from "./support/panel.ts";

// バトラーに替える（#1445。docs/nd-factory/detail/decisions.md の「バトラーに替える」）。
// バトラーの会話（role: butler）は人が話す会話でないので会話の一覧に出さず、バトラー待ちの依頼は人の「承認待ち・問い合わせ」に出さない

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const PROJECTS = listOf([(sampleOf("projects.list") as { normal: { items: unknown[] }[] }).normal[0]!.items[0]]);
// 人が答えられる依頼と、バトラー待ち（期限の前で、API が answerable: false で返す）の依頼
const OPEN: Row = { ...ROWS.find((row) => row["answerable"] === true)! };
const HELD: Row = { ...ROWS.find((row) => row["answerable"] === false)!, title: "バトラーが捌いている問い" };

function worldOf(): LocalWorld {
  return newWorld({
    // 同じコンテナに、人が話すオーガナイザーの会話と、依頼を捌くバトラーの会話がある
    others: [sessionRow({ session_id: "butler-1", name: "acme-butler", role: "butler" })],
    replies: {
      "projects.list": PROJECTS,
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
      "approvals.list": listOf([OPEN, HELD]),
    },
  });
}

async function open(page: Page, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, worldOf());
  await signIn(page, path);
}

test("会話の一覧に、オーガナイザーの会話は出て、バトラーの会話は出ない", async ({ page }) => {
  await open(page, "/");
  await page.getByRole("button", { name: "PC 別" }).click();
  const machine = page.locator(".nd-sessions [data-machine]");
  await expect(machine.locator('[data-local-session="organizer-1"]')).toBeVisible();
  await expect(page.locator('[data-local-session="butler-1"]')).toHaveCount(0);
  await expect(page.locator(".nd-sessions")).not.toContainText("acme-butler");
});

test("バトラー待ちの依頼は、人の「承認待ち・問い合わせ」に並ばない", async ({ page }) => {
  await open(page, "/approvals");
  const list = waitingList(page);
  await expect(list.locator(`[data-row="${String(OPEN["approval_id"])}"]`)).toBeVisible();
  await expect(list.locator(`[data-row="${String(HELD["approval_id"])}"]`)).toHaveCount(0);
  await expect(list).not.toContainText("バトラーが捌いている問い");
});
