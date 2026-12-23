import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";

// 照合できない間の押下（#688）。本物のブラウザーで、タブ 1 つ・タブ 2 つを交互に使う・別のタブでサインインし直した後の元のタブ・
// 開いた直後に押す（ほかのタブがサインインのロックを持ち、端末のデータを開き終えないタブ）の 4 つを試し、どのタブでも
// 確認のダイアログ無しにチームの作成が送られることを確かめる。同じ名前のチームは無い

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const OWNER = { team_id: TEAM, name: "acme", my_role: "owner" };
// サインインのロックの名前（offline/quarantine.ts の SIGNIN_LOCK）
const SIGNIN_LOCK = "nd-factory";

function teamWorld(): LocalWorld {
  const world = newWorld({ session: null });
  world.replies = {
    "teams.list": listOf([OWNER]),
    "teams.create": { ok: true, item: { team_id: TEAM } },
  };
  return world;
}

async function open(page: Page, world: LocalWorld): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
}

// サインインを終えて、枠を出すまで待つ。ほかのタブは、サインインを終えてから開く
async function signedIn(page: Page, path: string): Promise<void> {
  await signIn(page, path);
  await expect(page.locator(".nd-teams > button")).toBeVisible({ timeout: 10_000 });
}

const created = (world: LocalWorld) => world.calls.filter((c) => c.name === "teams.create").map((c) => c.item["name"]);

// 枠のチームの切り替えから「チームを作る」で作る。作る操作のほかにダイアログを出さずに送られる
async function createTeam(page: Page, world: LocalWorld, name: string): Promise<void> {
  const before = created(world).length;
  const opener = page.locator(".nd-teams > button");
  if ((await opener.getAttribute("aria-expanded")) !== "true") await opener.click();
  await page.locator(".nd-teams").getByRole("button", { name: "チームを作成" }).click();
  const dialog = page.getByRole("dialog", { name: "チームを作成" });
  await dialog.getByRole("textbox").fill(name);
  await dialog.getByRole("button", { name: "作成", exact: true }).click();
  await expect.poll(() => created(world).length, { timeout: 10_000 }).toBe(before + 1);
  expect(created(world).at(-1)).toBe(name);
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

// ほかのタブがサインインのロックを持つ時間。ロックはどの送信も短く取るので、持ち続けると送信もロックを待つ。
// 利用者の切り替えと移行の間に当たる数秒だけ持つ
const HOLD_MS = 4_000;

// 同じオリジンの空の頁を開き、サインインのロックを HOLD_MS の間持つ（ほかのタブがふさいでいる状態）
async function holdSigninLock(context: BrowserContext): Promise<void> {
  const blocker = await context.newPage();
  await blocker.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>blocker</title>" }));
  await blocker.goto("/blocker");
  await blocker.evaluate(
    ([name, ms]) =>
      new Promise<void>((held) => {
        void navigator.locks.request(name, () => {
          held();
          return new Promise<void>((resolve) => setTimeout(resolve, ms));
        });
      }),
    [SIGNIN_LOCK, HOLD_MS] as const,
  );
}

test("タブ 1 つでは、確認のダイアログ無しにチームを作れる", async ({ page }) => {
  const world = teamWorld();
  await open(page, world);
  await signedIn(page, "/approvals");
  await createTeam(page, world, "carul");
});

test("タブ 2 つを交互に使っても、どちらのタブでも確認のダイアログ無しにチームを作れる", async ({ page, context }) => {
  const world = teamWorld();
  await open(page, world);
  await signedIn(page, "/approvals");
  const other = await context.newPage();
  await open(other, world);
  await other.goto("/approvals");
  await expect(other.locator(".nd-teams > button")).toBeVisible({ timeout: 10_000 });
  await createTeam(page, world, "carul-1");
  await createTeam(other, world, "carul-2");
  await createTeam(page, world, "carul-3");
  await createTeam(other, world, "carul-4");
});

test("別のタブでサインインし直した後の元のタブでも、確認のダイアログ無しにチームを作れる", async ({ page, context }) => {
  const world = teamWorld();
  await open(page, world);
  await signedIn(page, "/approvals");
  await createTeam(page, world, "carul-1");
  // 別のタブで、サインインのページからもう一度サインインする
  const other = await context.newPage();
  await open(other, world);
  await signedIn(other, "/signin");
  // 元のタブは、端末のデータベースが閉じられて自分で読み込み直す。ほかのタブのサインインの確定より先に読み込み直すと
  // サインインのページに止まることがある（このダイアログとは別の、タブの間のサインインの引き継ぎの競合）。
  // 確定の後の元のタブを確かめるため、確定を待ってから読み込み直す
  await page.bringToFront();
  await page.reload();
  await expect(page.locator(".nd-teams > button")).toBeVisible({ timeout: 10_000 });
  await createTeam(page, world, "carul-2");
});

test("開いた直後に押すと（ほかのタブがロックを持ち、端末のデータを開き終えない）、確認のダイアログも帯も無しにチームを作れる", async ({ page, context }) => {
  const world = teamWorld();
  await open(page, world);
  await signedIn(page, "/approvals");
  await holdSigninLock(context);
  // 開き直したタブは、ロックが空くまで端末のデータを開き終えない。その間に押す
  await page.reload();
  await createTeam(page, world, "carul");
  await expect(page.locator('[data-part="device-problem"]')).toHaveCount(0);
  // ロックが空いた後も、開き直さずに続けて作れる
  await createTeam(page, world, "carul-2");
});
