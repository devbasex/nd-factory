import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 設定の「アカウント」と「チーム」の「シークレット」の「PC から転送」（docs/nd-factory/secret-transfer.md の「フロント」）。PC に探すよう頼み、
// 返った候補の名前・種類・場所・推す扱いが出て、値の欄がどこにも無いこと、選んで確定した分だけを送り、候補ごとの結果と、登録しなかった理由と
// 代わりの方法が出ることを確かめる。候補は作り物だけを使う

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SCAN = "scn_01935b4e-7c2a-7d10-8f3e-00000000e901";
const TRANSFER = "stf_01935b4e-7c2a-7d10-8f3e-00000000e911";
const PLAN_ID = "spl_01935b4e-7c2a-7d10-8f3e-00000000f601";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

type Row = Record<string, unknown>;

const candidate = (over: Row): Row => ({ name: null, kind: "env", location: "~/.zshrc", bytes: null, advice: "copy", reason: "secret_suffix", tool: null, delivery: "ask", selected: true, ...over });
const CANDIDATES = [
  candidate({ name: "ACME_API_TOKEN" }),
  candidate({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_ed25519", bytes: 411, reason: "ssh_key", tool: "ssh", selected: false }),
  candidate({ name: null, kind: "file", location: "~/.aws/sso/cache", advice: "login", reason: "session_login", tool: "aws_sso", selected: false }),
  candidate({ name: "GH_TOKEN", advice: "refused", reason: "name_not_allowed", selected: false }),
  candidate({ name: "EDITOR", advice: "unneeded", reason: "local_setting", selected: false }),
];

// 探した結果。scanned が偽なら、まだ PC が返していない。plan は「ndf-home」の会話で AI が作った案
const scan = (scanned: boolean, plan: Row | null = null): Row => ({
  scan_id: SCAN,
  machine_id: MACHINE,
  state: scanned ? "scanned" : "requested",
  candidates: scanned ? CANDIDATES : [],
  scanned_at: scanned ? CREATED_AT : null,
  plan,
  created_at: CREATED_AT,
  expires_at: "2099-01-01T00:00:00.000Z",
});

// PC が値を送った後の、候補の名前ごとの結果。無ければ、まだ送っていない。plan があれば、探した結果を初めから案つきで返す（セッションの中のコマンドで探した結果）
type State = { scanned: boolean; results?: Record<string, Row>; secrets?: Row[]; plan?: Row };

// 確定した転送。確定の呼び出しの入力から作る
function transferOf(world: LocalWorld, state: State): Row[] {
  const call = world.calls.find((c) => c.name === "secret_transfers.create" || c.name === "setting_plans.apply");
  if (call === undefined) return [];
  // 案の確定では、転送の中身が変更（change）の中にある
  const sent = (call.item["change"] ?? call.item) as Row;
  const entries = (sent["entries"] as Row[]).map((target) => {
    const found = CANDIDATES[target["candidate"] as number] ?? {};
    return { target, kind: found["kind"], location: found["location"], source_name: found["name"], result: state.results?.[String(target["name"])] ?? null };
  });
  const delivered = state.results !== undefined;
  return [{ transfer_id: TRANSFER, machine_id: MACHINE, scan_id: SCAN, state: delivered ? "delivered" : "confirmed", entries, created_at: CREATED_AT, deliver_by: "2099-01-01T00:00:00.000Z", delivered_at: delivered ? CREATED_AT : null }];
}

async function serve(page: Page, state: State): Promise<LocalWorld> {
  const world = newWorld();
  const requested = () => world.calls.some((call) => call.name === "secret_scans.create");
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "users.get": {
      ok: true,
      item: {
        user_id: USER_ID,
        display_name: "acme",
        locale: "ja",
        conversation_language: "ja",
        color_theme: "standard",
        time_zone: "Asia/Tokyo",
        created_at: CREATED_AT,
        logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }],
        version: 1,
      },
    },
    "notification_targets.list": listOf([]),
    "allowed_domains.list": listOf([]),
    "teams.get": { ok: true, item: { team_id: TEAM, name: "acme", version: 1, created_at: CREATED_AT } },
    "seats.list": listOf([{ team_id: TEAM, user_id: USER_ID, display_name: "acme", role: "owner", created_at: CREATED_AT, version: 1 }]),
    "invitations.list": listOf([]),
    "project_transfers.list": listOf([]),
    get "secrets.list"() {
      return listOf(state.secrets ?? []);
    },
    get "secret_transfers.list"() {
      return listOf(transferOf(world, state));
    },
    get "secret_transfers.create"() {
      return { ok: true, item: transferOf(world, state)[0] };
    },
    "setting_plans.apply": { ok: true, item: { plan_id: PLAN_ID, index: 0, transfer_id: TRANSFER } },
    get "secret_scans.list"() {
      if (state.plan !== undefined) return listOf([scan(true, state.plan)]);
      return listOf(requested() ? [scan(state.scanned)] : []);
    },
    get "secret_scans.create"() {
      return { ok: true, item: scan(false) };
    },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}

const part = (page: Page) => page.locator('main [data-item="secrets"] [data-part="secret-transfer"]');

test("PC に探すよう頼むと、PC が返した候補の名前・種類・場所・推す扱いが出て、値の欄はどこにも無い", async ({ page }) => {
  const state = { scanned: false };
  const world = await serve(page, state);
  await signIn(page, "/me?item=secrets");
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  await expect(part(page)).toContainText("PC がオンラインになると探します");
  expect(world.calls.filter((call) => call.name === "secret_scans.create").map((call) => call.item)).toEqual([expect.objectContaining({ machine_id: MACHINE })]);

  // PC が返すと、読み直して候補を出す
  state.scanned = true;
  const copy = part(page).locator('[data-advice="copy"]');
  await expect(copy).toContainText("コピーする（2 件）");
  await expect(copy.locator('[data-candidate="ACME_API_TOKEN"]')).toContainText("環境変数");
  await expect(copy.locator('[data-candidate="ACME_API_TOKEN"]')).toContainText("~/.zshrc");
  await expect(copy.locator('[data-candidate="SSH_PRIVATE_KEY_FILE"]')).toContainText("411 バイト");
  await expect(copy.locator('[data-candidate="SSH_PRIVATE_KEY_FILE"]')).toContainText("はじめは選びません");
  await expect(part(page).locator('[data-advice="login"]')).toContainText("aws_sso のログイン");
  await expect(part(page).locator('[data-advice="refused"] [data-candidate="GH_TOKEN"]')).toContainText("NDF の認証を使ってください");
  // 「不要」は畳む
  const unneeded = part(page).locator('[data-advice="unneeded"] details');
  await expect(unneeded).not.toHaveAttribute("open", "");
  await expect(unneeded.locator('[data-candidate="EDITOR"]')).toBeHidden();
  // 値の欄は形の上で無い。あるのは選ぶ欄・渡し方と、選んである候補の「何のキーか」だけ
  await expect(part(page).locator('textarea, input:not([type="checkbox"])')).toHaveCount(1);
  await expect(part(page).getByLabel("ACME_API_TOKEN は何のキーか")).toBeVisible();
  await expect(part(page).getByRole("button", { name: "もう一度探す" })).toBeEnabled();
});

test("候補の一覧は、幅が狭くても横にはみ出さず、文字の対比を満たす", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await serve(page, { scanned: true });
  await signIn(page, "/me?item=secrets");
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  await expect(part(page).locator("[data-candidate]").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-transfer"]').analyze()).violations).toEqual([]);
});

const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item as Row);
const PURPOSE = "社内の在庫 API の読み取り用";
const purposeOf = (page: Page, name: string) => part(page).getByLabel(`${name} は何のキーか`);
const entry = (over: Row): Row => ({ holder: "user", team_id: null, project_ids: [PROJECT], delivery: "ask", replace: false, ...over });

test("選んで確定した候補だけを登録先とともに送り、候補ごとの結果と、登録しなかった理由と代わりの方法が出る", async ({ page }) => {
  const state: State = { scanned: true };
  const world = await serve(page, state);
  await signIn(page, "/me?item=secrets");
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  const copy = part(page).locator('[data-advice="copy"]');
  // 推す候補は選んであり、SSH の鍵は選んでいない。コピーできない候補には選ぶ欄が無い
  await expect(copy.getByRole("checkbox", { name: "ACME_API_TOKEN を登録する" })).toBeChecked();
  await expect(copy.getByRole("checkbox", { name: "SSH_PRIVATE_KEY_FILE を登録する" })).not.toBeChecked();
  await expect(part(page).locator('[data-advice="refused"]').getByRole("checkbox")).toHaveCount(0);
  await expect(part(page).getByRole("button", { name: "選んだ 1 件を登録する" })).toBeVisible();

  await copy.getByRole("checkbox", { name: "SSH_PRIVATE_KEY_FILE を登録する" }).check();
  await copy.getByLabel("SSH_PRIVATE_KEY_FILE の渡し方").selectOption({ label: "いつも渡す" });
  await part(page).getByRole("group", { name: "渡すプロジェクト" }).getByRole("checkbox", { name: "acme-web" }).check();
  // ツールの名前には欄を出さない。ほかの名前は「何のキーか」が空なら送らず、その欄へ移る
  await expect(purposeOf(page, "SSH_PRIVATE_KEY_FILE")).toHaveCount(0);
  await part(page).getByRole("button", { name: "選んだ 2 件を登録する" }).click();
  await expect(copy.locator('[data-candidate="ACME_API_TOKEN"]')).toContainText("何のキーかを入力してください");
  await expect(purposeOf(page, "ACME_API_TOKEN")).toBeFocused();
  expect(callsOf(world, "secret_transfers.create")).toEqual([]);
  await purposeOf(page, "ACME_API_TOKEN").fill(PURPOSE);
  await part(page).getByRole("button", { name: "選んだ 2 件を登録する" }).click();
  await expect(part(page).locator('[data-part="transfer-results"]')).toContainText("PC が値を送ると登録します");
  expect(callsOf(world, "secret_transfers.create")).toEqual([
    expect.objectContaining({
      machine_id: MACHINE,
      scan_id: SCAN,
      entries: [entry({ candidate: 0, name: "ACME_API_TOKEN", description: PURPOSE }), entry({ candidate: 1, name: "SSH_PRIVATE_KEY_FILE", delivery: "always", description: "サーバーへの SSH の接続" })],
    }),
  ]);

  // PC が値を送ると、候補ごとの結果が出る
  state.results = { ACME_API_TOKEN: { status: "registered", reason: null, secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401" }, SSH_PRIVATE_KEY_FILE: { status: "refused", reason: "unreadable", secret_id: null } };
  const results = part(page).locator('[data-part="transfer-results"]');
  await expect(results.locator('[data-result="ACME_API_TOKEN"]')).toContainText("登録しました");
  await expect(results.locator('[data-result="SSH_PRIVATE_KEY_FILE"]')).toContainText("登録しませんでした");
  await expect(results.locator('[data-result="SSH_PRIVATE_KEY_FILE"]')).toContainText("シークレットの登録から入力してください");
  await expect(results).not.toContainText("PC が値を送ると登録します");
});

test("チームの「PC から転送」は、チームを登録先にし、同じ名前のシークレットは選んだときだけ置き換える", async ({ page }) => {
  const existing = { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f402", holder_id: TEAM, name: "ACME_API_TOKEN", description: null, kind: "env", delivery: "ask", project_ids: [], has_value: true, tool: null, value_updated_at: null, sso_region: null, updated_by: USER_ID, updated_at: CREATED_AT, version: 1 };
  const state: State = { scanned: true, secrets: [existing] };
  const world = await serve(page, state);
  await signIn(page, `/t/${TEAM}?item=secrets`);
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  const token = part(page).locator('[data-advice="copy"] [data-candidate="ACME_API_TOKEN"]');
  // 登録済みの名前は、はじめは選ばない
  await expect(token).toContainText("同じ名前のシークレットがあります");
  await expect(token.getByRole("checkbox")).not.toBeChecked();
  await token.getByRole("checkbox").check();
  // 置き換えでは今の用途を残すので、欄を出さず、用途を送らない
  await expect(purposeOf(page, "ACME_API_TOKEN")).toHaveCount(0);
  await part(page).getByRole("button", { name: "選んだ 1 件を登録する" }).click();
  await expect(part(page).locator('[data-part="transfer-results"]')).toBeVisible();
  expect(callsOf(world, "secret_transfers.create")).toEqual([
    expect.objectContaining({ entries: [entry({ candidate: 0, name: "ACME_API_TOKEN", holder: "team", team_id: TEAM, project_ids: [], replace: true })] }),
  ]);
  state.results = { ACME_API_TOKEN: { status: "replaced", reason: null, secret_id: existing.secret_id } };
  await expect(part(page).locator('[data-result="ACME_API_TOKEN"]')).toContainText("置き換えました");
});

test("登録先と結果の欄は、幅が狭くても横にはみ出さず、文字の対比を満たす", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const state: State = { scanned: true };
  await serve(page, state);
  await signIn(page, "/me?item=secrets");
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  await part(page).locator('[data-advice="copy"]').getByRole("checkbox", { name: "SSH_PRIVATE_KEY_FILE を登録する" }).check();
  await expect(part(page).getByRole("button", { name: "選んだ 2 件を登録する" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-transfer"]').analyze()).violations).toEqual([]);
  // 空のまま確定を押したときの文も、はみ出さず、対比を満たす
  await part(page).getByRole("button", { name: "選んだ 2 件を登録する" }).click();
  await expect(part(page)).toContainText("何のキーかを入力してください");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-transfer"]').analyze()).violations).toEqual([]);
  await purposeOf(page, "ACME_API_TOKEN").fill(PURPOSE);
  state.results = { ACME_API_TOKEN: { status: "refused", reason: "name_taken", secret_id: null }, SSH_PRIVATE_KEY_FILE: { status: "refused", reason: "value_too_long", secret_id: null } };
  await part(page).getByRole("button", { name: "選んだ 2 件を登録する" }).click();
  await expect(part(page).locator('[data-result="SSH_PRIVATE_KEY_FILE"]')).toContainText("必要な項目だけに減らして");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-transfer"]').analyze()).violations).toEqual([]);
});

// 「ndf-home」の会話で AI が作った案（docs/nd-factory/secret-transfer.md の「相談しながら送る」）。SSH の鍵を、名前を変えて、行ごとのプロジェクトで送る案
const PLAN = {
  plan_id: PLAN_ID,
  session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e801",
  entries: [{ candidate: 1, holder: "user", team_id: null, name: "ACME_DEPLOY_KEY", project_ids: [PROJECT], delivery: "always", replace: false, note: "acme-web の反映に使う" }],
  created_at: CREATED_AT,
};
// 案が出るまでに、サインインと一覧の読み込みを挟む
const OPENED = { timeout: 15_000 };

test("「ndf-home」の会話で AI が作った案を読み、直して確定できる。確定の前には何も送らない", async ({ page }) => {
  const state: State = { scanned: true, plan: PLAN };
  const world = await serve(page, state);
  await signIn(page, "/me?item=secrets");
  // 案は一覧の上に出し、行の名前と理由を読める。探すよう頼まなくても、セッションの中のコマンドが探した結果を出す
  const plan = part(page).locator('[data-part="transfer-plan"]');
  await expect(plan).toContainText("AI の案", OPENED);
  await expect(plan.locator('[data-plan="ACME_DEPLOY_KEY"]')).toContainText("acme-web の反映に使う");
  await expect(plan).toContainText("登録するまで何も送りません");
  // 案の行だけを選び、案の名前・渡し方・渡すプロジェクトを初期値にする。案に無い推す候補は選ばない
  const copy = part(page).locator('[data-advice="copy"]');
  await expect(copy.getByRole("checkbox", { name: "SSH_PRIVATE_KEY_FILE を登録する" })).toBeChecked();
  await expect(copy.getByRole("checkbox", { name: "ACME_API_TOKEN を登録する" })).not.toBeChecked();
  await expect(copy.getByLabel("SSH_PRIVATE_KEY_FILE の登録名")).toHaveValue("ACME_DEPLOY_KEY");
  await expect(copy.getByLabel("SSH_PRIVATE_KEY_FILE の渡し方")).toHaveValue("always");
  await expect(copy.getByRole("group", { name: "SSH_PRIVATE_KEY_FILE を渡すプロジェクト" }).getByRole("checkbox", { name: "acme-web" })).toBeChecked();
  // 案が付けた名前はツールの名前でないので、案の理由を「何のキーか」に初めから入れる
  await expect(purposeOf(page, "SSH_PRIVATE_KEY_FILE")).toHaveValue("acme-web の反映に使う");
  // 値の欄は無い。チェックボックスのほかの入力は、案が変えた登録名と「何のキーか」の欄だけ。案を読んだだけでは、確定も探す依頼も送らない（T2・T3）
  await expect(part(page).locator("textarea")).toHaveCount(0);
  await expect(part(page).locator('input:not([type="checkbox"])')).toHaveCount(2);
  expect(callsOf(world, "secret_transfers.create")).toEqual([]);
  expect(callsOf(world, "setting_plans.apply")).toEqual([]);
  expect(callsOf(world, "secret_scans.create")).toEqual([]);

  // 人が直して（案に無い候補を足し、渡し方を変え）確定すると、ページに出した行の明示だけを送る
  await copy.getByRole("checkbox", { name: "ACME_API_TOKEN を登録する" }).check();
  await purposeOf(page, "ACME_API_TOKEN").fill(PURPOSE);
  await copy.getByLabel("SSH_PRIVATE_KEY_FILE の渡し方").selectOption({ label: "開始時に選んだ回だけ渡す" });
  await part(page).getByRole("button", { name: "選んだ 2 件を登録する" }).click();
  await expect(part(page).locator('[data-part="transfer-results"]')).toContainText("PC が値を送ると登録します");
  const entries = [entry({ candidate: 0, name: "ACME_API_TOKEN", project_ids: [], description: PURPOSE }), entry({ candidate: 1, name: "ACME_DEPLOY_KEY", delivery: "ask", description: "acme-web の反映に使う" })];
  expect(callsOf(world, "setting_plans.apply")).toEqual([expect.objectContaining({ plan_id: PLAN_ID, index: 0, change: { kind: "secret_transfer", machine_id: MACHINE, scan_id: SCAN, entries } })]);
  expect(callsOf(world, "secret_transfers.create")).toEqual([]);
  // PC が値を送ると、案の無い転送と同じく候補ごとの結果が出る
  state.results = { ACME_API_TOKEN: { status: "registered", reason: null, secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401" }, ACME_DEPLOY_KEY: { status: "registered", reason: null, secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f402" } };
  await expect(part(page).locator('[data-result="ACME_DEPLOY_KEY"]')).toContainText("登録しました");
});

test("前の版が書いた案（plan_id が無い）は、転送の確定として直に送る", async ({ page }) => {
  const world = await serve(page, { scanned: true, plan: { ...PLAN, plan_id: null } });
  await signIn(page, "/me?item=secrets");
  await expect(part(page).locator('[data-part="transfer-plan"]')).toContainText("acme-web の反映に使う", OPENED);
  await part(page).getByRole("button", { name: "選んだ 1 件を登録する" }).click();
  await expect(part(page).locator('[data-part="transfer-results"]')).toContainText("PC が値を送ると登録します");
  expect(callsOf(world, "secret_transfers.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, scan_id: SCAN, entries: [entry({ candidate: 1, name: "ACME_DEPLOY_KEY", delivery: "always", description: "acme-web の反映に使う" })] })]);
  expect(callsOf(world, "setting_plans.apply")).toEqual([]);
});

test("AI の案は、幅が狭くても横にはみ出さず、文字の対比を満たす", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await serve(page, { scanned: true, plan: PLAN });
  await signIn(page, "/me?item=secrets");
  await expect(part(page).locator('[data-part="transfer-plan"]')).toBeVisible(OPENED);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-transfer"]').analyze()).violations).toEqual([]);
});
