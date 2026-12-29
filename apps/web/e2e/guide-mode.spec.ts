import { expect, type Page, type Request, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { firstSetupWorld } from "./support/first-setup.ts";
import { listOf, newWorld, pushLines, receive, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 進め方（ビギナーモードと通常モード。#1706、docs/nd-factory/beginner-mode.md の「選び方と切り替え」「フィーチャートグル」）。
// 設定の「アカウント」の「一般」で選び、アカウントの設定（users.update の guide_mode）へ保存する。トグル guide.beginner_mode が Off なら欄を出さない。
// サーバーの値は、この試験の中の作り物のアカウントが持つ。PC（desktop）とスマートフォン（phone）の幅の枠で打つ

type Mode = "beginner" | "standard";
type Account = { flagOn: boolean; mode: Mode; version: number; updates: Record<string, unknown>[]; /** 保存を断る */ refuses?: boolean };

async function serveAccount(page: Page, account: Account): Promise<void> {
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op: string, request: Request) => {
      if (op === "feature_flags.get") return { status: 200, json: [{ ok: true, item: { flags: [{ name: "guide.beginner_mode", on: account.flagOn }] } }] };
      // トグルが Off なら、残っている値も通常モードとして返す（API の決まりを真似る）
      if (op === "users.get") return { status: 200, json: [{ ok: true, item: { ...SELF, guide_mode: account.flagOn ? account.mode : "standard", version: account.version } }] };
      if (op !== "users.update") return undefined;
      const item = (request.postDataJSON() as Record<string, unknown>[])[0]!;
      account.updates.push(item);
      if (account.refuses === true) return { status: 200, json: [{ ok: false, status: 404, reason: "feature_disabled" }] };
      if (item["version"] !== account.version) return { status: 200, json: [{ ok: false, status: 409, reason: "version_mismatch" }] };
      if (item["guide_mode"] !== undefined) account.mode = item["guide_mode"] as Mode;
      account.version += 1;
      return { status: 200, json: [{ ok: true, item: { version: account.version } }] };
    },
  });
}

const newAccount = (flagOn: boolean, mode: Mode = "standard"): Account => ({ flagOn, mode, version: 1, updates: [] });
const profile = (page: Page) => page.locator('main [data-part="profile"]');
const guide = (page: Page) => page.locator('main [data-part="guide-mode"]');
const choice = (page: Page, name: "ビギナーモード" | "通常モード") => guide(page).getByRole("radio", { name: new RegExp(`^${name}`) });

async function openGeneral(page: Page, account: Account): Promise<void> {
  await serveAccount(page, account);
  await signIn(page, "/me?item=profile");
  await expect(profile(page)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("トグルが On なら、一般の進め方でビギナーモードを選ぶとすぐ保存され、確認を出さず、読み直しても残り、元に戻せる", async ({ page }) => {
  const account = newAccount(true);
  await openGeneral(page, account);
  await expect(choice(page, "通常モード")).toBeChecked();
  await choice(page, "ビギナーモード").scrollIntoViewIfNeeded();
  // 幅に収まり、横にはみ出さない
  const box = (await guide(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);

  await choice(page, "ビギナーモード").check();
  await expect(guide(page).getByRole("status")).toHaveText("進め方を「ビギナーモード」にしました");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // ほかの欄は読んだ値のまま送る
  expect(account.updates).toEqual([{ display_name: SELF.display_name, locale: SELF.locale, conversation_language: SELF.conversation_language, time_zone: SELF.time_zone, guide_mode: "beginner", version: 1 }]);

  await page.reload();
  await expect(choice(page, "ビギナーモード")).toBeChecked();
  await choice(page, "通常モード").check();
  await guide(page).getByRole("button", { name: "元に戻す" }).click();
  await expect(guide(page).getByRole("status")).toHaveText("進め方を「ビギナーモード」に戻しました");
  await expect(choice(page, "ビギナーモード")).toBeChecked();
  expect(account.mode).toBe("beginner");
});

test("トグルが Off なら、進め方の欄を出さず、ほかの欄の保存でも guide_mode を送らない", async ({ page }) => {
  const account = newAccount(false, "beginner");
  await openGeneral(page, account);
  await expect(guide(page)).toHaveCount(0);
  await profile(page).getByRole("button", { name: "設定を保存する" }).click();
  // 保存は端末の送る列に入る。開いた直後のそろえ方の回が動いている間に足した件は次の回に回るので、定期の回を待たずに次の回を起こす
  await expect
    .poll(async () => {
      await receive(page);
      return account.updates.length;
    })
    .toBe(1);
  expect(account.updates[0]).not.toHaveProperty("guide_mode");
  expect(account.mode).toBe("beginner");
});

// ビギナーモードの文（#1707、「変わるもの」の言葉と失敗の説明）
const fitsWidth = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test("保存の失敗は、ビギナーモードでは起きたこと・次にすること（ボタン 1 つ）・畳んだ詳しい記録の順に出し、通常モードでは今までの形で出す", async ({ page }) => {
  const account: Account = { ...newAccount(true, "beginner"), refuses: true };
  await openGeneral(page, account);
  await choice(page, "通常モード").click();
  const failure = guide(page).getByRole("alert");
  await expect(failure.locator('[data-part="failure-happened"]')).toHaveText("保存できませんでした。前のままです。 今は進め方を選べません");
  await expect(failure.locator("[data-part]")).toHaveCount(3);
  await expect(failure.getByRole("button")).toHaveCount(1);
  const record = failure.locator('[data-part="failure-record"]');
  await expect(record.getByText("理由のコード")).toBeHidden();
  await record.getByText("詳しい記録").click();
  await expect(record).toContainText("理由のコード: feature_disabled");
  await fitsWidth(page);

  // 直ると、次にすることのボタンで保存でき、文もすぐ通常モードになる
  account.refuses = false;
  await failure.getByRole("button", { name: "もう一度" }).click();
  await expect(guide(page).getByRole("status")).toHaveText("進め方を「通常モード」にしました");
  account.refuses = true;
  await choice(page, "ビギナーモード").click();
  await expect(failure).toContainText("今は進め方を選べません");
  await expect(failure.locator("[data-part]")).toHaveCount(0);
});

for (const { mode, on, beginner } of [
  { mode: "beginner", on: true, beginner: true },
  { mode: "standard", on: true, beginner: false },
  { mode: "beginner", on: false, beginner: false },
] as const) {
  test(`セットアップの専門の語は、トグルが ${on ? "On" : "Off"} の ${mode} で${beginner ? "言い換えと並べて出し、押すと説明が開く" : "そのまま出す"}`, async ({ page }) => {
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    const world = await firstSetupWorld(page);
    world.replies["users.get"] = { ok: true, item: { ...SELF, guide_mode: mode } };
    world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.beginner_mode", on }] } };
    await serveLocal(page, world);
    await signIn(page, "/");
    await page.locator('[data-setup-step="team"]').getByRole("button", { name: "作成", exact: true }).click();
    const github = page.locator('[data-setup-step="github"]');
    if (beginner) {
      await page.getByRole("button", { name: "アカウントを持っている" }).click();
      await page.getByRole("button", { name: "リポジトリを作成した" }).click();
    }
    await expect(github).toHaveAttribute("data-step-state", "open");
    const term = github.getByRole("button", { name: "作品の保管場所（リポジトリ）" });
    if (!beginner) {
      await expect(github).toContainText("開発に使うリポジトリを選びます");
      await expect(term).toHaveCount(0);
      return;
    }
    await term.click();
    await expect(term).toHaveAttribute("aria-expanded", "true");
    await expect(github.getByRole("note")).toHaveText("リポジトリ: 作品のファイルと、変更の記録を保管する場所です。GitHub にあります。");
    await fitsWidth(page);
    await term.click();
    await expect(github.getByRole("note")).toHaveCount(0);
  });
}

test("進め方の欄に、AI の文が次に送る発言から変わることを、幅に収めて出す", async ({ page }) => {
  await openGeneral(page, newAccount(true));
  const help = guide(page).getByText("AI の文は、次に送る発言から変わります");
  await help.scrollIntoViewIfNeeded();
  await expect(help).toBeVisible();
  expect(await guide(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test("会話の途中で切り替えても会話は続き、hook が Claude へ渡した知らせは、会話の文として出さない（#1709）", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld({ session: sessionRow() });
  const news = "nd-factory: 利用者が、進め方をビギナーモードに変えた。";
  world.replies["local_inputs.list"] = listOf([]);
  pushLines(world, [
    JSON.stringify({ type: "user", uuid: "u-1", timestamp: "2026-12-28T00:00:01.000Z", message: { role: "user", content: "ログインの続きを進めて" } }),
    JSON.stringify({ type: "attachment", uuid: "h-1", timestamp: "2026-12-28T00:00:02.000Z", attachment: { type: "hook_additional_context", hookEvent: "UserPromptSubmit", content: [news] } }),
    JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-12-28T00:00:03.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: "変更の提案（プルリクエスト）を作ります。" }] } }),
  ]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(page.getByText("ログインの続きを進めて")).toBeVisible();
  await expect(page.getByText("変更の提案（プルリクエスト）を作ります。")).toBeVisible();
  await expect(page.getByText(news)).toHaveCount(0);
});
