import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ミッションのセッションの会話の末尾に出る、AI が書いた設定の案（#1934。docs/nd-factory/detail/setting-plans.md の「設定の案」）。
// GitHub へ移って戻っても続きから進むことと、カードの配置を確かめる。
// 出す変更の種類・直して選んで確定すること・退会・権限の無い変更で止まることは test/setting-plans.test.tsx、AI がコマンドで案を出す側は nd-runtime の setting-plans のテストが見る

type Row = Record<string, unknown>;

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const TALK = "organizer-1";
const TEAM = id("team", "a001");
const WORK = id("prj", "a102");
const PLAN = id("spl", "f601");
const URL_OF = `/m/${MACHINE}/c/${SESSION}/sessions/${TALK}`;

const NAMES = { team: null, project: null, machine: null };
const entry = (change: Row, over: Row = {}): Row => ({ change, before: {}, names: NAMES, state: "open", ...over });
const planOf = (plan_id: string, changes: Row[], over: Row = {}): Row => ({
  plan_id,
  machine_id: MACHINE,
  session_id: SESSION,
  direct: false,
  changes,
  created_at: "2026-01-02T23:59:00.000Z",
  expires_at: "2099-01-01T00:00:00.000Z",
  ...over,
});

// 案はチームを持たず、本人がカードで選ぶ
const UNASSIGNED = { kind: "project_create", name: "acme-docs", primary_repository: "acme/docs" };
const INVITE = { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" };
const INVITE_TITLE = "ops@example.com をチーム「acme」に招待（メンバー）";
const inviting = () => entry(INVITE, { names: { ...NAMES, team: "acme" } });
const installation = (repositories: readonly string[]): Row => ({ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories, private_repositories: [], readers: null });

type State = { plans: Row[]; allowed: string[] };

async function open(page: Page, state: State): Promise<LocalWorld> {
  const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
  w.replies["session_containers.list"] = listOf([
    {
      machine_id: MACHINE,
      session_id: SESSION,
      project_id: WORK,
      repository: "acme/ndf-home",
      branch: `mission/${SESSION}`,
      name: "設定の相談",
      short_id: null,
      repository_facts: null,
      continued_run: null,
      dismissed_runs: [],
      dismissed_items: [],
      consultation: { theme_id: id("thm", "c421"), web: false, mission: true, push: null },
      state: "running",
      step: null,
      problem: null,
      unsaved: null,
      created_at: "2026-01-02T23:00:00.000Z",
      updated_at: "2026-01-02T23:59:00.000Z",
    },
  ]);
  w.replies["setting_plans.list"] = () => listOf(state.plans);
  w.replies["teams.list"] = () => listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  // チームの導入で許したリポジトリ
  w.replies["github_installations.list"] = () => listOf(state.allowed.length === 0 ? [] : [installation(state.allowed)]);
  w.replies["account_groups.list"] = listOf([{ account_group: "default", name: "取引先 A" }, { account_group: id("acg", "fa01"), name: "取引先 B" }]);
  // サーバーと同じく、確定した変更の状態を案に残す
  w.replies["setting_plans.apply"] = (item: Row) => {
    const made = item["change"] as Row;
    const after = (one: Row, i: number): Row => (i === item["index"] ? { ...one, change: made, state: "applied" } : one);
    state.plans = state.plans.map((plan) => (plan["plan_id"] === item["plan_id"] ? { ...plan, changes: (plan["changes"] as Row[]).map(after) } : plan));
    return { ok: true, item: { plan_id: item["plan_id"], index: item["index"] } };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, URL_OF);
  // 開くまでに、サインインと会話の読み込みを挟む
  await expect(page.locator(".nd-local-session")).toBeVisible({ timeout: 15_000 });
  return w;
}

const card = (page: Page) => page.locator('[data-part="setting-plans"]');
const callsOf = (w: LocalWorld, name: string) => w.calls.filter((call) => call.name === name).map((call) => call.item);

/** 狭い幅でも横にはみ出さず、押せる要素は下限の大きさ以上で、文字の対比を満たす */
async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="setting-plans"]').analyze()).violations).toEqual([]);
}

test("GitHub App の接続とプロジェクトの作成を、会話のカードだけをたどって終えられる。GitHub から戻った後は、続きから進む", async ({ page }) => {
  const project = { ...UNASSIGNED, sub_repositories: ["acme/site"] };
  // 失うものを書く変更と、移す先を選ぶ変更は、行の高いカードの配置を見るために足す。確定はしない
  const lost = entry({ kind: "session_delete", machine_id: MACHINE, session_id: id("ses", "e422") }, { before: { unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false } }, names: { ...NAMES, machine: "acme-pc", session: "古い作業" } });
  const moving = entry({ kind: "secret_move", secret_id: id("sec", "f411") }, { before: { name: "ACME_KEY_1", account_group: "default" } });
  const state: State = {
    plans: [planOf(PLAN, [entry(project), inviting(), lost, moving])],
    allowed: [],
  };
  await page.setViewportSize({ width: 360, height: 780 });
  const w = await open(page, state);
  const FLOW = "01935b4e-7c2a-7d10-8f3e-00000000a401";
  const readable = ["acme/docs", "acme/site", "acme/private-notes"];
  w.replies["github_installations.start"] = { ok: true, item: { state: FLOW, install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${FLOW}`, authorize_url: `https://github.com/login/oauth/authorize?state=${FLOW}` } };
  w.replies["github_installations.verify"] = {
    ok: true,
    item: { state: FLOW, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "all", repositories: readable.map((name, i) => ({ repository_id: 2001 + i, name, linked: false, elsewhere: false, uses: [] })) }] },
  };
  w.replies["github_installations.link"] = (item: Row) => {
    state.allowed = (item["repository_ids"] as number[]).map((one) => readable[one - 2001]!);
    return { ok: true, item: { team_id: TEAM, installation_id: 1001 } };
  };
  await page.route("https://github.com/login/oauth/authorize**", (route) => route.fulfill({ status: 302, headers: { location: `${new URL(page.url()).origin}/github/return?code=acme-code&state=${FLOW}` } }));

  // 直した名前と、外した変更は、GitHub から戻っても残る
  await card(page).getByLabel("プロジェクトの名前").fill("acme-handbook");
  await card(page).getByRole("checkbox", { name: INVITE_TITLE }).uncheck();
  await card(page).getByRole("checkbox", { name: "PC「acme-pc」のセッション「古い作業」を削除" }).uncheck();
  const github = card(page).locator('[data-part="plan-github"]');
  await expect(github.getByRole("listitem")).toHaveText(["acme/docs", "acme/site"]);
  await expect(card(page).getByRole("button", { name: "確定する（0 件）" })).toBeDisabled();
  await expect(card(page).getByLabel("変更後のアカウントグループ")).toBeVisible();
  await sound(page);

  await github.getByRole("button", { name: "GitHub App に接続" }).click();
  // 戻ると同じ会話のカードで、許すリポジトリを本人が選ぶ
  await expect(github.locator('[data-link-installation="acme"] input')).toHaveCount(3, { timeout: 15_000 });
  await expect(page).toHaveURL(new RegExp(`${URL_OF}$`));
  expect(callsOf(w, "github_installations.link")).toEqual([]);
  // まだ結んでいない導入は、すべてオフで出す
  await expect(github.getByLabel("acme/private-notes")).not.toBeChecked();
  await github.getByLabel("acme/docs").check();
  await github.getByLabel("acme/site").check();
  await github.getByRole("button", { name: "選んだリポジトリを接続" }).click();
  await expect(github).toHaveCount(0);
  expect(callsOf(w, "github_installations.link")).toEqual([expect.objectContaining({ team_id: TEAM, installation_id: 1001, repository_ids: [2001, 2002] })]);

  await expect(card(page).getByLabel("プロジェクトの名前")).toHaveValue("acme-handbook");
  await expect(card(page).getByRole("checkbox", { name: INVITE_TITLE })).not.toBeChecked();
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(1);
  expect(callsOf(w, "setting_plans.apply")).toEqual([expect.objectContaining({ index: 0, change: { ...project, team_id: TEAM, name: "acme-handbook" } })]);
});
