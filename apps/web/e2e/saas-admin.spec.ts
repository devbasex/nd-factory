import { expect, type Page, test } from "@playwright/test";
import type { OneItem } from "../src/app/operations.ts";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, SELF, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 設定の「SaaS 管理」（R26。#1752。docs/nd-factory/feature-toggles.md の「SaaS 管理ページ」）。
// API は、フラグ・SaaS オーナー・操作の記録を持つ作り物で答え、書いた結果を次の読み出しへ返す

const ALICE = "usr_01935b4e-7c2a-7d10-8f3e-00000000b0a1";
const BOB = "usr_01935b4e-7c2a-7d10-8f3e-00000000b0b0";
const PEOPLE: Record<string, string> = { [USER_ID]: "acme", [ALICE]: "Alice", [BOB]: "Bob" };
// 確認済みのメールアドレス。作り物の API は、ここに無いアドレスには当てない
const EMAILS: Record<string, string> = { "alice@example.com": ALICE };

type UserValue = { user_id: string; display_name: string; on: boolean; version: number };
type Flag = { name: string; kind: "ops" | "release" | "ndf"; remove_by: string | null; global: { on: boolean; version: number } | null; users: UserValue[]; ndf?: { description: string; description_en: string | null; editable: boolean; readings: unknown[] } };
type Usage = OneItem<"saas_feature_usage.get">;
type DeveloperMode = { project_id: string; name: string; on: boolean };
type Server = { flags: Flag[]; owners: string[]; modes: DeveloperMode[]; localBrowser: boolean; records: unknown[]; usage: Usage };
type Item = Record<string, unknown>;

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" };

function serverOf(owners: string[]): Server {
  return {
    flags: [
      { name: "notice.web_push", kind: "ops", remove_by: null, global: null, users: [] },
      { name: "notice.slack", kind: "ops", remove_by: null, global: { on: true, version: 1 }, users: [] },
    ],
    owners,
    // 本人が見られるプロジェクトと、本人が開発者モードを入れているか
    modes: [
      { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c101", name: "acme-web", on: false },
      { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c102", name: "acme-api", on: true },
    ],
    localBrowser: true,
    records: [{ record_id: "aud_01935b4e-7c2a-7d10-8f3e-00000000c001", occurred_at: CREATED_AT, actor: { kind: "migration" }, operation: "", changes: [{ kind: "owner", user_id: USER_ID, display_name: "acme", action: "add" }], developer_mode: null }],
    usage: { counted_days: [], judged_days: 14, low_below: 10, features: [] },
  };
}

// 作り物の API。書く操作は状態を変え、操作の記録に 1 件足す
function replies(server: Server, environment: "development" | "production" | null, locale: "ja" | "en"): LocalWorld["replies"] {
  const record = (operation: string, change: Item) =>
    server.records.unshift({ record_id: `aud_01935b4e-7c2a-7d10-8f3e-${(0xc100 + server.records.length).toString(16).padStart(12, "0")}`, occurred_at: CREATED_AT, actor: { kind: "human", user_id: USER_ID, display_name: "acme" }, operation, changes: [change], developer_mode: null });
  const owner = server.owners.includes(USER_ID);
  return {
    "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]),
    "users.get": { ok: true, item: { ...SELF, locale, ...(owner ? { saas_admin: { environment_kind: environment } } : {}) } },
    "saas_users.get": (item: Item) => {
      const id = typeof item["user_id"] === "string" ? item["user_id"] : EMAILS[String(item["email"])];
      return id !== undefined && id in PEOPLE ? { ok: true, item: { user_id: id, display_name: PEOPLE[id] } } : NOT_FOUND;
    },
    "saas_flags.list": () => listOf(server.flags),
    "saas_flags.update": (item: Item) => {
      const flag = server.flags.find((f) => f.name === item["name"])!;
      const on = item["value"] === "unset" ? null : item["value"] === "on";
      if (item["level"] === "global") {
        record("saas_flags.update", { kind: "flag", name: flag.name, level: "global", before: flag.global?.on ?? null, after: on });
        flag.global = on === null ? null : { on, version: (flag.global?.version ?? 0) + 1 };
        return { ok: true, item: { name: flag.name, level: "global", on, version: flag.global?.version ?? null } };
      }
      const userId = String(item["user_id"]);
      const before = flag.users.find((u) => u.user_id === userId);
      flag.users = flag.users.filter((u) => u.user_id !== userId);
      if (on !== null) flag.users.push({ user_id: userId, display_name: PEOPLE[userId]!, on, version: (before?.version ?? 0) + 1 });
      record("saas_flags.update", { kind: "flag", name: flag.name, level: "user", user_id: userId, display_name: PEOPLE[userId], before: before?.on ?? null, after: on });
      return { ok: true, item: { name: flag.name, level: "user", user_id: userId, on, version: on === null ? null : (before?.version ?? 0) + 1 } };
    },
    "saas_owners.list": () => listOf(server.owners.map((id) => ({ user_id: id, display_name: PEOPLE[id], added_at: CREATED_AT }))),
    "saas_owners.add": (item: Item) => {
      const id = String(item["user_id"]);
      if (server.owners.includes(id)) return { ok: false, status: 409, reason: "already_saas_owner" };
      server.owners.push(id);
      record("saas_owners.add", { kind: "owner", user_id: id, display_name: PEOPLE[id], action: "add" });
      return { ok: true, item: { user_id: id } };
    },
    "saas_owners.remove": (item: Item) => {
      const id = String(item["user_id"]);
      if (server.owners.length === 1) return { ok: false, status: 409, reason: "last_saas_owner" };
      server.owners = server.owners.filter((o) => o !== id);
      record("saas_owners.remove", { kind: "owner", user_id: id, display_name: PEOPLE[id], action: "remove" });
      return { ok: true, item: { user_id: id } };
    },
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_browser", on: server.localBrowser }] } },
    "saas_developer_modes.list": () => listOf(server.modes),
    "saas_developer_modes.update": (item: Item) => {
      const mode = server.modes.find((m) => m.project_id === item["project_id"]);
      if (mode === undefined) return NOT_FOUND;
      const on = item["on"] === true;
      record("saas_developer_modes.update", { kind: "developer_mode", user_id: USER_ID, display_name: "acme", project: { project_id: mode.project_id, name: mode.name }, before: mode.on, after: on });
      server.modes = server.modes.map((m) => (m === mode ? { ...m, on } : m));
      return { ok: true, item: { project_id: mode.project_id, on } };
    },
    "saas_audit_records.list": () => listOf(server.records),
    "saas_feature_usage.get": () => ({ ok: true, item: server.usage }),
  };
}

async function open(page: Page, path: string, server: Server, environment: "development" | "production" | null = "development", locale: "ja" | "en" = "ja"): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  world.replies = replies(server, environment, locale);
  await serveLocal(page, world);
  await signIn(page, path);
  return world;
}

// 押せる要素が下限の大きさ以上で、横にはみ出さない（PC とスマートフォンの幅で同じ操作ができる。Value 3）
async function expectFits(page: Page): Promise<void> {
  expect(await smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("フィーチャートグル: 全体の On/Off を確認なしで変え、運用のトグルには取り消せないことを出し、利用者を ID か確認済みのメールアドレスで足して外す", async ({ page }) => {
  const server = serverOf([USER_ID, BOB]);
  const world = await open(page, "/admin", server);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  await expect(page.getByRole("navigation", { name: "設定の区分" }).getByRole("link", { name: "SaaS 管理" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator('[data-part="environment"]')).toHaveText("この環境: 開発");
  const row = page.locator('[data-flag="notice.web_push"]');
  await expect(row).toContainText("Web Push の通知を送る");
  await expect(row.locator('[data-part="ops-warning"]')).toHaveText("On の間に送った通知は取り消せません。");
  await expectFits(page);

  // 確認のダイアログを出さずに、押すとすぐ変わる
  const toggle = row.getByRole("switch", { name: "Web Push の通知を送る（全体）" });
  // 値を決めていないトグルは、実際に効く On で出る。1 回押すと Off になり、もう 1 回で On に戻る
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(page.getByRole("status").filter({ hasText: "Web Push の通知を送るを全体で Off にしました。" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(page.getByRole("status").filter({ hasText: "Web Push の通知を送るを全体で On にしました。" })).toBeVisible();
  await expect(toggle).toBeChecked();
  expect(world.calls.filter((c) => c.name === "saas_flags.update").map((c) => c.item)).toEqual([
    { name: "notice.web_push", level: "global", value: "off", version: null },
    { name: "notice.web_push", level: "global", value: "on", version: 1 },
  ]);

  await row.getByRole("button", { name: "利用者ごとの設定" }).click();
  await expect(row.getByText("ありません。全体の値が効きます。")).toBeVisible();
  // 当たらないアドレスは「見つかりません」とだけ出す
  await row.getByLabel("ユーザー ID かメールアドレス").fill("nobody@example.com");
  await row.getByRole("button", { name: "追加" }).click();
  await expect(page.locator('[data-part="note"][role="alert"]')).toHaveText("見つかりません。ユーザー ID か、確認済みのメールアドレスを入力してください。");
  // 確認済みのメールアドレスの完全一致で当てる
  await row.getByLabel("ユーザー ID かメールアドレス").fill("alice@example.com");
  await row.getByLabel("値").selectOption("off");
  await row.getByRole("button", { name: "追加" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Alice に Off を追加しました。" })).toBeVisible();
  await expect(row.locator(`[data-user="${ALICE}"]`)).toContainText("Alice: Off");
  await expect(row).toContainText("利用者ごとの設定 1 件");
  // ID でも当てる
  await row.getByLabel("ユーザー ID かメールアドレス").fill(BOB);
  await row.getByRole("button", { name: "追加" }).click();
  await expect(row.locator(`[data-user="${BOB}"]`)).toContainText("Bob: Off");
  await expectFits(page);

  await row.getByRole("button", { name: "Alice の設定を削除" }).click();
  await expect(page.getByRole("status").filter({ hasText: "利用者の設定を削除しました。全体の値が効きます。" })).toBeVisible();
  await expect(row.locator(`[data-user="${ALICE}"]`)).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "saas_users.get").map((c) => c.item)).toEqual([{ email: "nobody@example.com" }, { email: "alice@example.com" }, { user_id: BOB }]);
});

test("NDF のフラグ: NDF の説明と答えた値をそのまま出し、決めない・On・Off を選べる。定義に無いフラグは値を外すことだけができる", async ({ page }) => {
  const server = serverOf([USER_ID]);
  const setting = { key: "features.digest", scope: "user", value: "false", path: null, merged: [], unused: [{ scope: "repo", value: "true", path: null, reason: "larger" }] };
  server.flags = [
    { name: "features.digest", kind: "ndf", remove_by: null, global: null, users: [], ndf: { description: "変更の要約を書くか", description_en: null, editable: true, readings: [{ machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000d001", machine_name: "acme-note", setting }] } },
    { name: "features.old", kind: "ndf", remove_by: null, global: { on: true, version: 1 }, users: [], ndf: { description: "", description_en: null, editable: false, readings: [] } },
  ];
  const world = await open(page, "/admin", server);
  const row = page.locator('[data-flag="features.digest"]');
  await expect(row).toContainText("変更の要約を書くか");
  await expect(row.locator('[data-part="ndf-readings"]')).toHaveText("acme-note: 今の値 オフ（決めたスコープ: ユーザー） ・リポジトリの オン は小さい方の値を使うため不使用");
  await expectFits(page);

  // 決めていないことと Off を見分ける
  const value = row.getByLabel("features.digest（全体）");
  await expect(value).toHaveValue("unset");
  await value.selectOption("off");
  await expect(page.getByRole("status").filter({ hasText: "変更の要約を書くかを全体で Off にしました。" })).toBeVisible();
  await expect(value).toHaveValue("off");
  await value.selectOption("unset");
  await expect(page.getByRole("status").filter({ hasText: "変更の要約を書くかの全体の値を削除しました。" })).toBeVisible();
  await expect(value).toHaveValue("unset");
  expect(world.calls.filter((c) => c.name === "saas_flags.update").map((c) => c.item)).toEqual([
    { name: "features.digest", level: "global", value: "off", version: null },
    { name: "features.digest", level: "global", value: "unset", version: 1 },
  ]);

  const old = page.locator('[data-flag="features.old"]');
  await expect(old.locator('[data-part="ndf-locked"]')).toBeVisible();
  await expect(old.getByRole("option", { name: "Off" }).first()).toBeDisabled();
  await old.getByLabel("features.old（全体）").selectOption("unset");
  await expect(old.getByLabel("features.old（全体）")).toHaveValue("unset");
  await expect(old.getByLabel("features.old（全体）")).toBeDisabled();
});

test("SaaS オーナー: 一覧に自分の印を出し、利用者を足し、もう SaaS オーナーの人はそう知らせ、最後の 1 人は理由を出して外せない", async ({ page }) => {
  const server = serverOf([USER_ID]);
  await open(page, "/admin?item=owners", server);
  const owners = page.locator('[data-part="owners"]');
  await expect(owners.locator(`[data-owner="${USER_ID}"]`)).toContainText("acme ・あなた");
  await expect(page.getByRole("button", { name: "SaaS オーナー", exact: true })).toHaveAttribute("aria-current", "true");
  await expectFits(page);

  await owners.getByRole("button", { name: "acme を SaaS オーナーから削除" }).click();
  await expect(page.locator('[data-part="note"][role="alert"]')).toHaveText("SaaS オーナーが 0 人になるため、操作できません。先に別の人を SaaS オーナーにしてください");
  expect(server.owners).toEqual([USER_ID]);

  await owners.getByLabel("ユーザー ID かメールアドレス").fill("unknown@example.com");
  await owners.getByRole("button", { name: "SaaS オーナーにする" }).click();
  await expect(page.locator('[data-part="note"][role="alert"]')).toHaveText("見つかりません。ユーザー ID か、確認済みのメールアドレスを入力してください。");
  await owners.getByLabel("ユーザー ID かメールアドレス").fill("alice@example.com");
  await owners.getByRole("button", { name: "SaaS オーナーにする" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Alice を SaaS オーナーにしました。" })).toBeVisible();
  await expect(owners.locator(`[data-owner="${ALICE}"]`)).toContainText("Alice");
  await owners.getByLabel("ユーザー ID かメールアドレス").fill(ALICE);
  await owners.getByRole("button", { name: "SaaS オーナーにする" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Alice はもう SaaS オーナーです。" })).toBeVisible();

  // 自分を外すと、区分が消えて設定の「アカウント」へ移る
  await owners.getByRole("button", { name: "acme を SaaS オーナーから削除" }).click();
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByRole("navigation", { name: "設定の区分" }).getByRole("link", { name: "SaaS 管理" })).toHaveCount(0);
});

test("トグル local_browser が Off なら、開発者モードの接続の印を監査ログに出さない", async ({ page }) => {
  const server = { ...serverOf([USER_ID]), localBrowser: false };
  server.records = [{ record_id: "aud_01935b4e-7c2a-7d10-8f3e-00000000c004", occurred_at: CREATED_AT, actor: { kind: "human", user_id: USER_ID, display_name: "acme" }, operation: "saas_owners.add", changes: [{ kind: "owner", user_id: ALICE, display_name: "Alice", action: "add" }], developer_mode: "connected" }];
  await open(page, "/admin?item=history", server);
  const rows = page.locator('[data-part="history"] li');
  await expect(rows).toHaveCount(1);
  await expect(rows).not.toContainText("開発者モード");
});

test("操作の記録: 本番の種類を出し、新しい順に、何を・前と後の値・誰が（移行・人・ミッションのセッションの AI）を出す", async ({ page }) => {
  const server = serverOf([USER_ID]);
  const change = { kind: "owner", user_id: ALICE, display_name: "Alice", action: "add" };
  for (const [n, session_short_id] of [[1, 12], [2, null]] as const)
    server.records.push({ record_id: `aud_01935b4e-7c2a-7d10-8f3e-00000000c00${n + 1}`, occurred_at: CREATED_AT, actor: { kind: "mission", user_id: USER_ID, display_name: "acme", session_short_id }, operation: "saas_owners.add", changes: [change], developer_mode: null });
  // 開発者モード（#2209）。読む人に見えないプロジェクトは、API が null で返す
  for (const [n, project] of [[3, { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c101", name: "acme-web" }], [4, null]] as const)
    server.records.push({ record_id: `aud_01935b4e-7c2a-7d10-8f3e-00000000c00${n + 1}`, occurred_at: CREATED_AT, actor: { kind: "human", user_id: USER_ID, display_name: "acme" }, operation: "saas_developer_modes.update", changes: [{ kind: "developer_mode", user_id: USER_ID, display_name: "acme", project, before: false, after: true }], developer_mode: n === 3 ? "connected" : null });
  // 件数にまとめた記録（#3342）
  server.records.push({ record_id: "aud_01935b4e-7c2a-7d10-8f3e-00000000c006", occurred_at: CREATED_AT, actor: { kind: "human", user_id: USER_ID, display_name: "acme" }, operation: "saas_owners.add", changes: [change], developer_mode: "connected", count: 1_234_567 });
  await open(page, "/admin", server, "production");
  await expect(page.locator('[data-part="environment"]')).toHaveText("この環境: 本番");
  await page.locator('[data-flag="notice.slack"]').getByRole("switch").click();
  await expect(page.getByRole("status").filter({ hasText: "Slack の通知を送るを全体で Off にしました。" })).toBeVisible();
  await page.getByRole("button", { name: "監査ログ", exact: true }).click();
  await expect(page).toHaveURL(/item=history/);
  const rows = page.locator('[data-part="history"] li');
  await expect(rows).toHaveCount(7);
  await expect(rows.nth(0)).toContainText("notice.slack: 全体を On → Off");
  await expect(rows.nth(0)).toContainText("acme");
  await expect(rows.nth(1)).toContainText("acme を SaaS オーナーにした");
  await expect(rows.nth(1)).toContainText("初回の自動設定");
  await expect(rows.nth(2)).toContainText("acme（セッション S12 の AI）");
  await expect(rows.nth(3)).toContainText("acme（セッションの AI）");
  await expect(rows.nth(4)).toContainText("開発者モード: acme-web（acme）を Off → On");
  await expect(rows.nth(5)).toContainText("開発者モード: 表示できないプロジェクト（acme）を Off → On");
  // 開発者モードの接続の印は、トグル local_browser が On のときだけ出す
  await expect(rows.nth(4)).toContainText("開発者モードの接続中");
  await expect(rows.filter({ hasText: "開発者モードの接続中" })).toHaveCount(2);
  // 件数は、まとめた記録にだけ出る
  await expect(rows.locator('[data-part="record-count"]')).toHaveText(["同じ操作 1,234,567 件"]);
  await expect(rows.nth(6)).toContainText("同じ操作 1,234,567 件");
  await expectFits(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expectFits(page);
  }
});

test("開発者モード: 見られるプロジェクトを今の値とともに並べ、確認なしの 1 回押しで切り替え、読み込み直さずに一覧と操作の記録へ出す", async ({ page }) => {
  const world = await open(page, "/admin?item=developer", serverOf([USER_ID]));
  const developer = page.locator('[data-part="developer"]');
  await expect(page.getByRole("button", { name: "開発者モード", exact: true })).toHaveAttribute("aria-current", "true");
  await expect(developer.locator('[data-part="developer-note"]')).toContainText("AI が承認の回答など、ふだんは自分だけができる操作もできるようになります");
  await expect(developer.locator("[data-project]")).toHaveText(["acme-web", "acme-api"]);
  const web = developer.getByRole("switch", { name: "acme-web の開発者モード" });
  const api = developer.getByRole("switch", { name: "acme-api の開発者モード" });
  await expect(web).not.toBeChecked();
  await expect(api).toBeChecked();
  await expectFits(page);

  await web.click();
  await expect(page.getByRole("status").filter({ hasText: "acme-web の開発者モードを On にしました。" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(web).toBeChecked();
  await api.click();
  await expect(page.getByRole("status").filter({ hasText: "acme-api の開発者モードを Off にしました。" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(api).not.toBeChecked();
  expect(world.calls.filter((c) => c.name === "saas_developer_modes.update").map((c) => c.item)).toEqual([
    { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c101", on: true },
    { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c102", on: false },
  ]);

  await page.getByRole("button", { name: "監査ログ", exact: true }).click();
  const rows = page.locator('[data-part="history"] li');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("開発者モード: acme-api（acme）を On → Off");
  await expect(rows.nth(1)).toContainText("開発者モード: acme-web（acme）を Off → On");
});

test("開発者モード: フィーチャートグル local_browser が Off の間は、項目が出ず、URL を直に開いても出ず、API も呼ばない", async ({ page }) => {
  const server = serverOf([USER_ID]);
  server.localBrowser = false;
  const world = await open(page, "/admin?item=developer", server);
  // 既定の項目を開く
  await expect(page.locator('[data-flag="notice.web_push"]')).toBeVisible();
  await expect.poll(() => world.calls.some((c) => c.name === "feature_flags.get")).toBe(true);
  await expect(page.locator("[data-item]")).toHaveText(["フィーチャートグル", "SaaS オーナー", "機能の使われ方", "監査ログ"]);
  await expect(page.locator('[data-part="developer"]')).toHaveCount(0);
  expect(world.calls.filter((c) => c.name.startsWith("saas_developer_modes."))).toEqual([]);
});

test.describe("英語の表示", () => {
  test.use({ locale: "en-US" });

  test("開発者モード: 項目・説明・スイッチ・結果の文言を英語で出し、On にすると AI ができることを書く", async ({ page }) => {
    await open(page, "/admin?item=developer", serverOf([USER_ID]), "development", "en");
    await expect(page.getByRole("button", { name: "Developer mode", exact: true })).toHaveAttribute("aria-current", "true");
    await expect(page.locator('[data-part="developer-note"]')).toContainText("such as answering approvals");
    await page.getByRole("switch", { name: "Developer mode for acme-web" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Turned developer mode On for acme-web." })).toBeVisible();
    await expectFits(page);
  });
});

test("機能の使われ方: 使われ方の少ない機能を先に出し、ほかの機能と日ごとの回数・人の数は開いて読む", async ({ page }) => {
  const server = serverOf([USER_ID]);
  server.usage = {
    // 1 月 13 日は数えていない日
    counted_days: ["2026-01-15", "2026-01-14", "2026-01-12"],
    judged_days: 14,
    low_below: 10,
    features: [
      { kind: "flag", name: "local_browser", status: "low", uses: 2, days: [{ day: "2026-01-14", uses: 2, people: 1 }] },
      { kind: "flag", name: "element_pick", status: "recent", uses: 0, days: [] },
      { kind: "operation", name: "consultations.create", status: "low", uses: 0, days: [] },
      { kind: "operation", name: "local_inputs.create", status: "used", uses: 58, days: [{ day: "2026-01-15", uses: 58, people: 3 }] },
      { kind: "operation", name: "teams.delete", status: "not_judged", uses: 1, days: [{ day: "2026-01-15", uses: 1, people: 1 }] },
    ],
  };
  await open(page, "/admin", server);
  await page.getByRole("button", { name: "機能の使われ方" }).click();
  expect(new URL(page.url()).search).toBe("?item=usage");
  const low = page.locator('[data-usage="low"]');
  await expect(low.getByRole("heading")).toHaveText("使われ方の少ない機能 2 件");
  await expect(low).toContainText("新しい 14 日の合計が 10 回より少ないもの");
  await expect(low).toContainText("どれかを選んで Issue にしてください");
  await expect(low.locator("[data-feature]")).toHaveCount(2);

  // 日ごとの数。使われなかった日は 0 で、数えていない日は行が無い
  const browser = low.locator('[data-feature="local_browser"]');
  await expect(browser.locator("summary")).toContainText("14 日で 2 回");
  await expect(browser.getByRole("table")).toBeHidden();
  await browser.locator("summary").click();
  await expect(browser.locator("tbody tr")).toHaveText([/2026\/01\/15\s*0\s*0$/, /2026\/01\/14\s*2\s*1$/, /2026\/01\/12\s*0\s*0$/]);

  // ほかの機能は、判定ごとの件数だけを出し、開くと並ぶ
  await expect(page.locator('[data-usage="recent"] > summary')).toHaveText("数えた日が 14 日に満たない機能 1 件");
  await expect(page.locator('[data-usage="not_judged"] > summary')).toHaveText("多い少ないを判定しない操作 1 件");
  const used = page.locator('[data-usage="used"]');
  await expect(used.locator('[data-feature="local_inputs.create"]')).toBeHidden();
  await used.locator("summary").first().click();
  await expect(used.locator('[data-feature="local_inputs.create"]')).toContainText("14 日で 58 回");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectFits(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await expectFits(page);
});

test("機能の使われ方: 1 日も数えていなければ、使われていないとは言わず、まだ数えていないと出す", async ({ page }) => {
  await open(page, "/admin?item=usage", serverOf([USER_ID]));
  await expect(page.locator('[data-part="usage"]')).toHaveText("まだ数えていません。1 日に 1 回、前の日までの分を数えます。");
});

test("SaaS オーナーでない人には区分が出ず、URL を直に開くと最初のページ（R2）へ移る", async ({ page }) => {
  const world = await open(page, "/me", serverOf([BOB]));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  const tabs = page.getByRole("navigation", { name: "設定の区分" });
  await expect(tabs.getByRole("link", { name: "アカウント" })).toBeVisible();
  await expect(tabs.getByRole("link", { name: "SaaS 管理" })).toHaveCount(0);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("セッション");
  expect(new URL(page.url()).pathname).toBe("/");
  await page.goto("/admin?item=usage");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("セッション");
  await expect(page.getByText("機能の使われ方")).toHaveCount(0);
  // SaaS 管理の操作を 1 つも呼ばない
  expect(world.calls.filter((c) => c.name.startsWith("saas_"))).toEqual([]);
});
