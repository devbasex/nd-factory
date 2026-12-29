import { expect, type Page, test } from "@playwright/test";
import { type FirstSetupWorld, firstSetupWorld, TEAM } from "./support/first-setup.ts";
import { listOf, serveLocal } from "./support/local-server.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// ビギナーモードのセットアップ（#1708、docs/nd-factory/beginner-mode.md の「セットアップ」）。
// 進め方を選ぶ所・用意するもの・GitHub のアカウント・最初のリポジトリ・1 つずつ開く形を、PC（desktop）とスマートフォン（phone）の幅で確かめる

type Mode = "beginner" | "standard";

// 進め方を持つアカウントを、まだ何も無い 1 人目のオーナーの世界に足す。mode が null ならまだ選んでいない
async function open(page: Page, { mode = null, on = true, idp = "google", invited = false }: { mode?: Mode | null; on?: boolean; idp?: string; invited?: boolean } = {}): Promise<FirstSetupWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = await firstSetupWorld(page);
  const account = { mode, version: 1 };
  const user = { ...SELF, logins: SELF.logins.map((login) => ({ ...login, idp })) };
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.beginner_mode", on }] } };
  world.replies["users.get"] = () => ({ ok: true, item: { ...user, guide_mode: account.mode ?? "standard", guide_mode_chosen: account.mode !== null, version: account.version } });
  world.replies["users.update"] = (item: Record<string, unknown>) => {
    account.mode = item["guide_mode"] as Mode;
    account.version += 1;
    return { ok: true, item: { version: account.version } };
  };
  if (invited) world.replies = { ...world.replies, "teams.list": listOf([{ team_id: TEAM, name: "globex", my_role: "member" }]) };
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page).toHaveURL(/\/setup$/);
  return world;
}

const step = (page: Page, id: string) => page.locator(`[data-setup-step="${id}"]`);
const steps = (page: Page) => page.locator("[data-setup-step]");
const current = (page: Page) => page.locator('[data-setup-step][aria-current="step"]');
const stepIds = (page: Page) => steps(page).evaluateAll((all) => all.map((el) => el.getAttribute("data-setup-step")));
const radio = (page: Page, name: string) => page.getByRole("radio", { name: new RegExp(`^${name}`) });
const fitsWidth = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test("初めての人は、先に選ばれていない 2 つから進め方を選び、用意するものを見てから、1 つずつ開くステップを進める", async ({ page }) => {
  const world = await open(page);
  await expect(page.getByRole("heading", { name: "進め方を選んでください" })).toBeVisible();
  await expect(radio(page, "ビギナーモード")).not.toBeChecked();
  await expect(radio(page, "通常モード")).not.toBeChecked();
  await expect(page.getByText("後からいつでも変更できます")).toBeVisible();
  await expect(steps(page)).toHaveCount(0);
  await expect(page.locator('[data-part="setup-preparations"]')).toHaveCount(0);

  // 選ぶと、費用と年齢の条件を、始める前に出す
  await radio(page, "ビギナーモード").check();
  const prepare = page.locator('[data-part="setup-preparations"]');
  await expect(prepare).toContainText("Claude のアカウント（18 歳以上・有料）");
  await expect(prepare).toContainText("18 歳未満の方は、今は最後まで進めません");
  await fitsWidth(page);
  await prepare.getByRole("button", { name: "セットアップへ進む" }).click();
  expect(world.calls.filter((c) => c.name === "users.update").map((c) => c.item["guide_mode"])).toEqual(["beginner"]);

  expect(await stepIds(page)).toEqual(["team", "account", "repository", "github", "machine", "auth", "session"]);
  await expect(current(page)).toHaveCount(1);
  await expect(current(page)).toContainText("次にすること: チームを作成");
  await expect(current(page)).toContainText("1 人でも使えます");
  await expect(page.locator(".nd-setup-body")).toHaveCount(1);
  await expect(page.locator(".nd-setup-later")).toContainText("ndf-home を作成");
  await current(page).getByRole("button", { name: "作成", exact: true }).click();

  // GitHub のアカウント。作る人には順を出し、登録のページを開く
  await expect(current(page)).toHaveAttribute("data-setup-step", "account");
  await current(page).getByRole("button", { name: "これから作成する" }).click();
  await expect(current(page).getByRole("listitem")).toHaveCount(5);
  await page.context().route(/^https:\/\/github\.com\/(signup|new)/, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>作り物</title>" }));
  const signup = page.context().waitForEvent("page");
  await current(page).getByRole("button", { name: "GitHub の登録ページを開く" }).click();
  expect((await signup).url()).toBe("https://github.com/signup");
  await current(page).getByRole("button", { name: "アカウントを作成した" }).click();

  // 最初のリポジトリ。名前と private を埋めて開く。開いても、本人が「作成した」を押すまで進まない
  await expect(current(page)).toHaveAttribute("data-setup-step", "repository");
  await expect(current(page).getByLabel("リポジトリの名前")).toHaveValue("my-first-app");
  const created = page.context().waitForEvent("page");
  await current(page).getByRole("button", { name: "GitHub で作成" }).click();
  const url = new URL((await created).url());
  expect([url.pathname, url.searchParams.get("name"), url.searchParams.get("visibility")]).toEqual(["/new", "my-first-app", "private"]);
  await expect(current(page)).toHaveAttribute("data-setup-step", "repository");
  await fitsWidth(page);
  await current(page).getByRole("button", { name: "リポジトリを作成した" }).click();

  // 接続。選ぶ所を図で出す。待つ間は、進められる後のステップを名前から開ける
  await expect(current(page)).toHaveAttribute("data-setup-step", "github");
  await expect(current(page).getByRole("img", { name: /Only select repositories.*my-first-app/ })).toBeVisible();
  await fitsWidth(page);
  await expect(step(page, "session").getByRole("button")).toHaveCount(0);
  await step(page, "machine").getByRole("button", { name: "PC を登録" }).click();
  await expect(current(page)).toHaveAttribute("data-setup-step", "machine");
  await expect(page.locator(".nd-setup-body")).toHaveCount(1);

  // OS ごとに、ターミナルの開き方と貼り付け方を出す
  const terminal = current(page).locator('[data-part="terminal-steps"]');
  await current(page).getByRole("button", { name: "macOS" }).click();
  await expect(terminal).toContainText("Command + V");
  await current(page).getByRole("button", { name: "Windows（WSL2）" }).click();
  await expect(terminal).toContainText("Ubuntu");
  await fitsWidth(page);

  // 開き直しても選び直しにならず、続きから始まる
  await page.reload();
  await expect(current(page)).toHaveAttribute("data-setup-step", "github");
  await expect(step(page, "repository")).toHaveAttribute("data-step-state", "done");
  world.machineSide("installed");
  await current(page).getByRole("button", { name: "GitHub App インストール" }).click();
  await expect(current(page)).toHaveAttribute("data-setup-step", "auth", { timeout: 15_000 });
  await expect(current(page)).toContainText("GitHub の許可は");
  await expect(current(page)).toContainText("Claude の許可は");
});

test("通常モードを選ぶと、用意するものを見た後に、今までの 6 つのステップを出す", async ({ page }) => {
  await open(page);
  await radio(page, "通常モード").check();
  await page.getByRole("button", { name: "セットアップへ進む" }).click();
  await expect(steps(page)).toHaveCount(6);
  expect(await stepIds(page)).toEqual(["team", "home", "github", "machine", "auth", "session"]);
  await expect(current(page)).toHaveCount(0);
  await expect(step(page, "home")).toHaveAttribute("data-step-state", "open");
  await page.reload();
  await expect(steps(page)).toHaveCount(6);
});

test("GitHub でサインインした人には、アカウントのステップが済んで見える", async ({ page }) => {
  await open(page, { mode: "beginner", idp: "github" });
  await expect(step(page, "account")).toHaveAttribute("data-step-state", "done");
});

test("招待された人には、チームとリポジトリのステップを出さない", async ({ page }) => {
  await open(page, { mode: "beginner", invited: true });
  await expect(page.getByRole("heading", { name: "globex に参加しました" })).toBeVisible();
  await expect(current(page)).toHaveAttribute("data-setup-step", "account");
  expect(await stepIds(page)).toEqual(["account", "machine", "auth", "session"]);
  await fitsWidth(page);
});

test("トグルが Off なら、進め方を聞かず、今までのステップを出す", async ({ page }) => {
  await open(page, { on: false });
  await expect(steps(page)).toHaveCount(6);
  await expect(page.getByRole("heading", { name: "進め方を選んでください" })).toHaveCount(0);
  await expect(page.locator('[data-part="setup-preparations"]')).toHaveCount(0);
});
