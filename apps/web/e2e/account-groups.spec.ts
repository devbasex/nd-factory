import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, serveLocal } from "./support/local-server.ts";
import { assertBudget, countActions, overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork } from "./support/network.ts";
import { PROJECT_IDS, secretRowsWorld } from "./support/secrets-world.ts";

// 「プラグインとシークレット」のアカウントグループ（docs/nd-factory/work-teams.md の「1 つだけの人に出さないもの」と「2 つ目を足す」）。
// 「PC から転送」が送る値と結果の組み合わせは test/secret-transfer.test.tsx が見て、ここでは出し分けの通しと配置だけを見る。幅はテストの中で決める

type Row = Record<string, unknown>;

const FIRST = { account_group: "default", name: "default" };
const B = { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "取引先 B" };
const ADD = "アカウントグループを追加";
const KEY = "OPENAI_API_KEY";

// PC が探し終えた候補。鍵を 2 つ持つ PC では、同じ名前の候補が 2 つ並ぶ
const MACHINE = String(machineRow()["machine_id"]);
const SSH = "SSH_PRIVATE_KEY_FILE";
const SCAN = {
  scan_id: "scn_01935b4e-7c2a-7d10-8f3e-00000000e901",
  machine_id: MACHINE,
  state: "scanned",
  candidates: ["acme", "shop"].map((key) => ({ name: SSH, kind: "file", location: `~/.ssh/id_${key}`, bytes: 411, advice: "copy", reason: "ssh_key", tool: "ssh", delivery: "ask", selected: false })),
  scanned_at: CREATED_AT,
  plan: null,
  created_at: CREATED_AT,
  expires_at: "2099-01-01T00:00:00.000Z",
};
/** 確定した転送。どちらも登録し終えた */
const transferOf = (entries: Row[]): Row => ({
  transfer_id: "stf_01935b4e-7c2a-7d10-8f3e-00000000e911",
  machine_id: MACHINE,
  scan_id: SCAN.scan_id,
  state: "delivered",
  entries: entries.map(({ account_group, ...target }, n) => ({ target, kind: "file", location: SCAN.candidates[n]!.location, source_name: SSH, result: { status: "registered", reason: null, secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f41${n}` }, account_group })),
  created_at: CREATED_AT,
  deliver_by: "2099-01-01T00:00:00.000Z",
  delivered_at: CREATED_AT,
});

type Options = { groups?: Row[]; teams?: number; flags?: Record<string, boolean>; path?: string };

/** シークレットの行とアカウントグループを持ち、足す・名前を変える・消す・移すに答える作り物のサーバー */
async function open(page: Page, { groups = [FIRST], teams = 1, flags = {}, path = "/me?item=secrets" }: Options = {}) {
  const secrets = secretRowsWorld();
  const { world } = secrets;
  const server = { world, secrets, groups, transfers: [] as Row[] };
  const replies: LocalWorld["replies"] = {
    "feature_flags.get": { ok: true, item: { flags: Object.entries({ plugins: true, account_groups: true, ...flags }).map(([name, on]) => ({ name, on })) } },
    "teams.list": listOf(Array.from({ length: teams }, (_, n) => ({ team_id: `team_01935b4e-7c2a-7d10-8f3e-00000000a00${n + 1}`, name: `acme-${n + 1}`, my_role: "owner" }))),
    "plugins.list": listOf([]),
    "secret_scans.list": listOf([SCAN]),
    "secret_transfers.list": () => listOf(server.transfers),
    "secret_transfers.create": ({ entries }: Row) => {
      server.transfers = [transferOf(entries as Row[])];
      return { ok: true, item: server.transfers[0] };
    },
    "account_groups.list": () => listOf(server.groups),
    "account_groups.create": ({ name }: Row) => {
      const item = { account_group: B.account_group, name };
      server.groups = [...server.groups, item];
      return { ok: true, item };
    },
    "account_groups.update": ({ account_group, name }: Row) => {
      server.groups = server.groups.map((group) => (group["account_group"] === account_group ? { account_group, name } : group));
      return { ok: true, item: { account_group, name } };
    },
    "account_groups.delete": ({ account_group }: Row) => {
      if (secrets.rows.some((row) => (row as Row)["account_group"] === account_group)) return { ok: false, status: 409, reason: "account_group_in_use" };
      server.groups = server.groups.filter((group) => group["account_group"] !== account_group);
      return { ok: true, item: { account_group } };
    },
    "secrets.create": ({ value: _value, holder: _holder, idempotency_key: _key, ...fields }: Row) => {
      const row = { ...secrets.rows[0]!, secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f499", tool: null, ...fields };
      secrets.rows = [...secrets.rows, row];
      return { ok: true, item: row };
    },
  };
  // secrets.create は、作り物のサーバーでは getter なので、代入でなく置き換える
  Object.defineProperties(world.replies, Object.getOwnPropertyDescriptors(replies));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
  return server;
}

const item = (page: Page) => page.locator('main [data-item="secrets"]');
const bar = (page: Page) => item(page).locator('[data-part="account-groups"]');
const picker = (page: Page) => bar(page).getByLabel("アカウントグループ", { exact: true });
const button = (page: Page, name: string) => item(page).getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const secret = (page: Page, name: string) => item(page).locator(`[data-secret="${name}"]`);
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item as Row);
const transfer = (page: Page) => item(page).locator('[data-part="secret-transfer"]');
const candidate = (page: Page, n: number) => transfer(page).locator(`[data-candidate="${SSH}"]`).nth(n);
const transferGroup = (page: Page, n: number) => candidate(page, n).getByLabel(`${SSH} を登録するアカウントグループ`);
const starting = async (page: Page, look: () => Promise<void>) => {
  await page.getByRole("button", { name: "新しいセッション" }).filter({ visible: true }).first().click();
  await look();
  await dialog(page).getByRole("button", { name: "キャンセル" }).click();
};
/** 見えている文から「アカウントグループを追加」を除いたもの */
const shownWords = async (page: Page) => (await page.locator("main").innerText()).replaceAll(ADD, "");

async function addB(page: Page): Promise<void> {
  await button(page, ADD).click();
  await dialog(page).getByLabel("名前", { exact: true }).fill(B.name);
  await dialog(page).getByRole("button", { name: "追加", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
}

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

for (const teams of [1, 3]) {
  test(`チームが ${teams} つでも、1 つだけの人には「追加」のほかに「グループ」が出ず、2 つ目を足すと出て、消すとまた出なくなる`, async ({ page }) => {
    const server = await open(page, { teams });
    const bare = async () => {
      await expect(button(page, ADD)).toBeVisible();
      await expect(bar(page)).toHaveCount(0);
      for (const view of ["プラグイン", "シークレット"]) {
        await button(page, view).click();
        expect(await shownWords(page), view).not.toContain("グループ");
      }
      await secret(page, KEY).locator("[data-open]").click();
      await expect(item(page).locator('[data-part="secret-detail"]')).toBeVisible();
      expect(await shownWords(page), "詳細").not.toContain("グループ");
      await secret(page, KEY).locator("[data-open]").click();
      await button(page, "シークレットを登録").click();
      await item(page).locator('[data-tool="other"]').click();
      await expect(button(page, "登録")).toBeVisible();
      expect(await shownWords(page), "登録").not.toContain("グループ");
      await button(page, "キャンセル").click();
      await candidate(page, 0).getByRole("checkbox").first().check();
      await expect(button(page, "選んだ 1 件を登録する")).toBeVisible();
      expect(await shownWords(page), "PC から転送").not.toContain("グループ");
      await candidate(page, 0).getByRole("checkbox").first().uncheck();
      await starting(page, async () => {
        await expect(dialog(page)).toContainText("プロジェクト");
        await expect(dialog(page)).not.toContainText("グループ");
      });
    };
    await bare();

    await addB(page);
    await expect(picker(page)).toHaveValue(B.account_group);
    await expect(picker(page)).toBeFocused();
    await expect(button(page, "「取引先 B」に登録")).toBeVisible();
    await candidate(page, 0).getByRole("checkbox").first().check();
    await expect(transferGroup(page, 0)).toHaveValue(B.account_group);
    await expect(button(page, "選んだ 1 件を「取引先 B」に登録する")).toBeVisible();
    await candidate(page, 0).getByRole("checkbox").first().uncheck();
    await starting(page, () => expect(dialog(page).getByLabel("アカウントグループ", { exact: true })).toBeVisible());

    await button(page, "グループを削除").click();
    await expect(bar(page)).toHaveCount(0);
    await expect(button(page, ADD)).toBeFocused();
    expect(server.groups).toEqual([FIRST]);
    await bare();
  });
}

test("2 つ目は 2 回で足せ、足したものを選んだ状態で中身が空になる。登録済みのものは初めのグループに残る", async ({ page }) => {
  const { world } = await open(page);
  const count = countActions(page, picker(page));
  await count.tap(button(page, ADD));
  await expect(dialog(page)).toContainText("GitHub と Claude のログインは分かれず");
  await dialog(page).getByLabel("名前", { exact: true }).fill(B.name);
  await count.tap(dialog(page).getByRole("button", { name: "追加", exact: true }));
  assertBudget("2 つ目を足す", await count.result(), { actions: 2, pages: 0 });

  await expect(picker(page)).toHaveValue(B.account_group);
  await expect(item(page)).toContainText("シークレットはまだありません");
  await expect(item(page).locator("[data-secret]")).toHaveCount(0);
  expect(sent(world, "account_groups.create")).toEqual([{ name: B.name, idempotency_key: expect.any(String) }]);
  await picker(page).selectOption("default");
  await expect(item(page).locator("[data-secret]")).toHaveCount(4);
});

test("同じ名前でも、選んだグループに登録できる", async ({ page }) => {
  const { world } = await open(page, { groups: [FIRST, B] });
  await picker(page).selectOption(B.account_group);
  await button(page, "「取引先 B」に登録").click();
  await item(page).locator('[data-tool="other"]').click();
  await item(page).getByLabel("名前", { exact: true }).fill(KEY);
  await item(page).getByLabel("何のキーか").fill("見本の用途");
  await item(page).getByLabel("値", { exact: true }).fill("example-secret-value");
  await item(page).getByRole("checkbox", { name: "acme-web" }).first().check();
  await button(page, "「取引先 B」に登録").click();
  await expect(secret(page, KEY)).toBeVisible();
  expect(sent(world, "secrets.create")).toEqual([expect.objectContaining({ name: KEY, account_group: B.account_group, project_ids: [PROJECT_IDS["acme-web"]] })]);
});

test("シークレットを移すとすぐ一覧から外れ、「元に戻す」で戻る。「どのグループでも使う」ものは、どちらを選んでも並ぶ", async ({ page }) => {
  const { world, secrets } = await open(page, { groups: [FIRST, B] });
  const move = async (to: string) => {
    await secret(page, KEY).locator("[data-open]").click();
    await secret(page, KEY).getByLabel("使うグループ").selectOption({ label: to });
  };
  await move("取引先 B");
  await expect(secret(page, KEY)).toHaveCount(0);
  await expect(item(page)).toContainText(`${KEY}: 使うグループを「取引先 B」に変更しました`);
  await expect(dialog(page)).toHaveCount(0);
  await expect(button(page, "元に戻す")).toBeFocused();
  expect(sent(world, "secrets.update")).toEqual([{ holder: "user", secret_id: secrets.rows[0]!["secret_id"], version: 1, account_group: B.account_group }]);
  await button(page, "元に戻す").click();
  await expect(secret(page, KEY)).toBeVisible();
  await expect.poll(() => (secrets.rows[0] as Row)["account_group"]).toBe("default");

  await secret(page, KEY).getByLabel("使うグループ").selectOption({ label: "どのグループでも使う" });
  const shared = item(page).locator('[data-part="any-group"]');
  await expect(shared.locator(`[data-secret="${KEY}"]`)).toBeVisible();
  await picker(page).selectOption(B.account_group);
  await expect(shared.locator(`[data-secret="${KEY}"]`)).toBeVisible();
});

test("移す先に同じ名前があれば、理由を出して元の場所に残す", async ({ page }) => {
  const { secrets } = await open(page, { groups: [FIRST, B] });
  secrets.refuse.push({ status: 409, reason: "name_taken" });
  await secret(page, KEY).locator("[data-open]").click();
  await secret(page, KEY).getByLabel("使うグループ").selectOption({ label: "取引先 B" });
  await expect(secret(page, KEY).getByRole("alert")).toContainText("同じ名前のシークレットが既にあります");
  await expect(secret(page, KEY).getByLabel("使うグループ")).toHaveValue("default");
});

test("初めのグループの名前も変えられ、中身のあるグループは理由を出して消さない", async ({ page }) => {
  const server = await open(page, { groups: [FIRST, B] });
  await expect(button(page, "グループを削除")).toHaveCount(0);
  await button(page, "名前を変更").click();
  await dialog(page).getByLabel("名前", { exact: true }).fill("自社");
  await dialog(page).getByRole("button", { name: "保存", exact: true }).click();
  await expect(picker(page).locator("option:checked")).toHaveText("自社");
  expect(server.groups).toEqual([{ ...FIRST, name: "自社" }, B]);

  Object.assign(server.secrets.rows[0]!, { account_group: B.account_group });
  await picker(page).selectOption(B.account_group);
  await button(page, "グループを削除").click();
  await expect(item(page).getByRole("alert")).toContainText("このグループにはシークレットか接続が残っています");
  await expect(picker(page)).toHaveValue(B.account_group);
});

test("トグルが Off なら、2 つ以上の人にも、選ぶ欄と追加のボタンを出さない", async ({ page }) => {
  const { world } = await open(page, { groups: [FIRST, B], flags: { account_groups: false } });
  await expect(secret(page, KEY)).toBeVisible();
  // 会話の見出しに名前を出すため、枠は Off でも一覧を読む
  await expect.poll(() => sent(world, "account_groups.list").length).toBeGreaterThan(0);
  await expect(button(page, ADD)).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`どの場面も、長い名前でもはみ出さない（${width} px・${colorScheme}）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const long = `取引先 ${"LONG_NAME_".repeat(5)}`;
      await open(page);
      const sound = async (scene: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
        expect(await smallTargets(page), scene).toEqual([]);
        expect(await overflowingLabels(page), scene).toEqual([]);
        expect((await new AxeBuilder({ page }).include((await dialog(page).count()) > 0 ? "dialog[open]" : '[data-item="secrets"]').analyze()).violations.map(({ id }) => id), scene).toEqual([]);
      };
      await expect(button(page, ADD)).toBeVisible();
      await sound("1 つだけ");
      await button(page, ADD).click();
      await dialog(page).getByLabel("名前", { exact: true }).fill(B.name);
      await sound("足すダイアログ");
      await dialog(page).getByLabel("名前", { exact: true }).fill(long);
      await dialog(page).getByRole("button", { name: "追加", exact: true }).click();
      await expect(picker(page)).toHaveValue(B.account_group);
      await sound("足した直後");
      await button(page, "プラグイン").click();
      await sound("プラグイン");
      await button(page, "シークレット").click();

      await picker(page).selectOption("default");
      await secret(page, KEY).locator("[data-open]").click();
      await sound("移す欄");
      await secret(page, KEY).getByLabel("使うグループ").selectOption({ label: long });
      await expect(button(page, "元に戻す")).toBeVisible();
      await sound("移した直後");
      await picker(page).selectOption(B.account_group);
      await button(page, `「${long}」に登録`).click();
      await item(page).locator('[data-tool="other"]').click();
      await sound("登録");
      await button(page, "キャンセル").click();
      for (const n of [0, 1]) await candidate(page, n).getByRole("checkbox").first().check();
      await expect(transfer(page).getByRole("alert")).toBeVisible();
      await sound("PC から転送で、登録先が重なる");
      await transferGroup(page, 1).selectOption("default");
      await button(page, "選んだ 2 件を登録する").click();
      await expect(transfer(page).locator("[data-result]")).toHaveCount(2);
      await sound("PC から転送の結果");
    });
  }
}
