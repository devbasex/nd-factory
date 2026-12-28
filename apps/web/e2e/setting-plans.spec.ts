import AxeBuilder from "@axe-core/playwright";
import { type SettingPlanRequest, settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { createRuntimeRig } from "./support/nd-runtime.ts";
import { fakeSignout, signIn, stubNetwork } from "./support/network.ts";

// ミッションのセッションの会話の末尾に出る、AI が書いた設定の案（#1934。docs/nd-factory/detail/api.md の「設定の案」）。
// 案を読み、直し、選んだ変更だけを確定すること、読んだだけでは何も送らないことと、GitHub・退会まで続く道を確かめる。
// カードに出す変更の種類と、権限の無い変更で止まることは test/setting-plans.test.tsx が見る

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
const PROJECT_CREATE = { ...UNASSIGNED, team_id: TEAM };
const INVITE = { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" };
const ARCHIVE = { kind: "project_archive", project_id: WORK };
const INVITE_TITLE = "ops@example.com をチーム「acme」に招待（メンバー）";
const inviting = () => entry(INVITE, { names: { ...NAMES, team: "acme" } });
const CHANGES = () => [
  inviting(),
  entry(UNASSIGNED),
  entry(ARCHIVE, { before: { name: "acme-web" }, names: { ...NAMES, project: "acme-web" } }),
];

const installation = (repositories: readonly string[]): Row => ({ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories, private_repositories: [], readers: null });

type State = { plans: Row[]; allowed?: string[]; teams?: Row[] };

async function open(page: Page, state: State, mission = true): Promise<LocalWorld> {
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
      consultation: mission ? { theme_id: id("thm", "c421"), web: false, mission: true, push: null } : null,
      state: "running",
      step: null,
      problem: null,
      unsaved: null,
      created_at: "2026-01-02T23:00:00.000Z",
      updated_at: "2026-01-02T23:59:00.000Z",
    },
  ]);
  w.replies["setting_plans.list"] = () => listOf(state.plans);
  w.replies["teams.list"] = () => listOf(state.teams ?? [{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  // チームの導入で許したリポジトリ
  w.replies["github_installations.list"] = () => listOf((state.allowed ?? ["acme/docs"]).length === 0 ? [] : [installation(state.allowed ?? ["acme/docs"])]);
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

/** 狭い幅でも横にはみ出さず、文字の対比を満たす */
async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="setting-plans"]').analyze()).violations).toEqual([]);
}

test("AI が書いた案を読み、名前を直し、選んだ変更だけを確定できる。確定の前には何も送らない", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const w = await open(page, { plans: [planOf(PLAN, CHANGES())] });
  await expect(card(page)).toContainText("確定するまで何も変わりません");
  await expect(card(page).getByRole("checkbox", { name: INVITE_TITLE })).toBeChecked();
  await expect(card(page).getByRole("checkbox", { name: "チーム「acme」に、プロジェクト「acme-docs」を作成（メイン acme/docs）" })).toBeChecked();
  expect(callsOf(w, "setting_plans.list")[0]).toMatchObject({ machine_id: MACHINE, session_id: SESSION });
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);
  await sound(page);

  await card(page).getByLabel("プロジェクトの名前").fill("acme-handbook");
  await card(page).getByRole("checkbox", { name: "プロジェクト「acme-web」を永久にアーカイブ" }).uncheck();
  await card(page).getByRole("button", { name: "確定する（2 件）" }).click();
  await expect(card(page)).toContainText("設定を変更しました");
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(2);
  expect(callsOf(w, "setting_plans.apply")).toEqual([
    expect.objectContaining({ plan_id: PLAN, index: 0, change: INVITE }),
    expect.objectContaining({ plan_id: PLAN, index: 1, change: { ...PROJECT_CREATE, name: "acme-handbook" } }),
  ]);
  // 選ばなかった変更は案のまま残る
  await expect(card(page).locator('[data-change="project_archive"]')).toHaveAttribute("data-state", "open");
});

test("コンテナの中の nd-settings で出した案が、nd ランタイムを通って会話の末尾のカードに出て、確定できる。権限の無い案は、理由がコマンドに出て、カードは出ない（#2078）", async ({ page }) => {
  // nd ランタイムの子プロセスを何度も起こすので、既定の 30 秒より長く待つ
  test.setTimeout(90_000);
  const state: State = { plans: [] };
  // サーバーの代わり: チームの削除だけを、持ち主でないとして断る。ほかは案の行に写す
  const received: SettingPlanRequest[] = [];
  const rig = await createRuntimeRig({
    sessions: [SESSION],
    answer: async (route, body) => {
      if (route !== "setting_plans/create") return null;
      const request = settingPlanRequest.parse(body);
      received.push(request);
      const { changes } = request;
      const refused = changes.findIndex((change) => change.kind === "team_delete");
      if (refused !== -1) return { result: { result: "refused", reason: "role_insufficient", index: refused } };
      state.plans = [planOf(PLAN, changes.map((change) => entry(change)))];
      return { result: { result: "planned", plan_id: PLAN } };
    },
  });
  try {
    await rig.start();
    const w = await open(page, state);
    const refused = await rig.runSettings(SESSION, "plan", { changes: [{ kind: "team_delete", team_id: TEAM }] });
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain("持ち主ではない");
    await expect(card(page)).toHaveCount(0);

    // AI が API で直に変える設定は、サーバーへ送る前に断り、カードに出ない
    const direct = await rig.runSettings(SESSION, "plan", { changes: [{ kind: "team_create", name: "acme-lab" }] });
    expect(direct).toMatchObject({ code: 2, out: "", err: expect.stringContaining("teams/create") });
    expect(received).toHaveLength(1);
    await expect(card(page)).toHaveCount(0);

    const changes = [INVITE, UNASSIGNED, ARCHIVE];
    const planned = await rig.runSettings(SESSION, "plan", { changes });
    expect(planned).toMatchObject({ code: 0, err: "" });
    expect(planned.out).toContain("確定するまで何も変わりません");
    expect(received.at(-1)).toEqual({ session_id: SESSION, changes });
    // カードは 5 秒ごとに読み直す
    await expect(card(page)).toBeVisible({ timeout: 15_000 });
    expect(callsOf(w, "setting_plans.apply")).toEqual([]);
    await card(page).getByRole("button", { name: "確定する（3 件）" }).click();
    await expect(card(page)).toContainText("設定を変更しました");
    expect(callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([INVITE, PROJECT_CREATE, ARCHIVE]);
  } finally {
    await rig.close();
  }
});

test("GitHub App の接続とプロジェクトの作成を、会話のカードだけをたどって終えられる。GitHub から戻った後は、続きから進む", async ({ page }) => {
  const project = { ...UNASSIGNED, sub_repositories: ["acme/site"] };
  const state: State = {
    plans: [planOf(PLAN, [entry(project), inviting()])],
    allowed: [],
  };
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
  const github = card(page).locator('[data-part="plan-github"]');
  await expect(github.getByRole("listitem")).toHaveText(["acme/docs", "acme/site"]);
  await expect(card(page).getByRole("button", { name: "確定する（0 件）" })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);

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

test("ミッションのセッションでなければ、案を読まない", async ({ page }) => {
  const w = await open(page, { plans: [planOf(PLAN, CHANGES())] }, false);
  await expect.poll(() => callsOf(w, "local_messages.list").length).toBeGreaterThan(2);
  await expect(card(page)).toHaveCount(0);
  expect(callsOf(w, "setting_plans.list")).toEqual([]);
});

// ---- 割り当てと見られる範囲を変える変更（K6）と、消すと戻せない変更（K7）（#2499） ----

const LAB = id("team", "a002");
const OLD = id("ses", "e422");
const names = (over: Row): Row => ({ names: { ...NAMES, ...over } });

test("消すと戻せない案は、対象の呼び名と失うものを読んで確定できる。幅が狭くてもはみ出さない", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const team = { kind: "team_delete", team_id: LAB };
  const machine = { kind: "machine_delete", machine_id: MACHINE, removal_kind: "compromised" };
  const session = { kind: "session_delete", machine_id: MACHINE, session_id: OLD };
  const w = await open(page, {
    plans: [
      planOf(PLAN, [
        entry(team, { before: { name: "acme-lab" }, ...names({ team: "acme-lab" }) }),
        entry(machine, { before: { name: "acme-pc" }, ...names({ machine: "acme-pc" }) }),
        entry(session, { before: { unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false } }, ...names({ machine: "acme-pc", session: "古い作業" }) }),
        entry({ ...session, session_id: id("ses", "e423") }, { before: { unsaved: null }, ...names({ machine: "acme-pc", session: "別の作業" }) }),
      ]),
    ],
  });
  await expect(card(page).getByRole("checkbox", { name: "チーム「acme-lab」を削除" })).toBeChecked();
  await expect(card(page).getByRole("checkbox", { name: "PC「acme-pc」の登録を解除（盗難・紛失・不正利用の疑い）" })).toBeChecked();
  const lost = card(page).locator('[data-part="lost"]');
  await expect(lost).toHaveCount(4);
  for (const one of await lost.all()) await expect(one).toContainText("元に戻せません");
  await expect(card(page).getByRole("group", { name: "PC「acme-pc」のセッション「古い作業」を削除" })).toContainText("保存していない変更 2 件 ・ push していないコミット 1 件");
  await expect(card(page).getByRole("group", { name: "PC「acme-pc」のセッション「別の作業」を削除" })).toContainText("未保存の変更があれば、削除せずに残します");
  await sound(page);

  // 外した変更は確定しない
  await card(page).getByRole("checkbox", { name: "PC「acme-pc」のセッション「別の作業」を削除" }).uncheck();
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);
  await card(page).getByRole("button", { name: "確定する（3 件）" }).click();
  await expect.poll(() => callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([team, machine, session]);
  await expect(lost).toHaveCount(1);
});

test("退会の案は、ほかの変更の後に確定し、確定するとサインアウトしてサインインのページへ移る", async ({ page, baseURL }) => {
  const leave = { kind: "account_delete" };
  const w = await open(page, { plans: [planOf(PLAN, [entry(leave, { before: { display_name: "acme-dev" } }), inviting()])] });
  w.replies["sessions.delete"] = () => ({ ok: true, item: { revoked_at: "2026-01-02T03:04:05.000Z" } });
  await fakeSignout(page);
  await expect(card(page).getByRole("group", { name: "退会してアカウント「acme-dev」を削除" })).toContainText("確定するとサインアウトします");
  await card(page).getByRole("button", { name: "確定する（2 件）" }).click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`, { timeout: 15_000 });
  expect(callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([INVITE, leave]);
});

for (const [name, viewport] of [["PC", { width: 1280, height: 800 }], ["phone", { width: 360, height: 780 }]] as const) {
  test(`AI が出したシークレットを移す案は、本人が移す先を選ぶまで確定できず、選ぶと選んだ先へ移る（${name} の幅）`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const [B, C] = [id("acg", "fa01"), id("acg", "fa02")];
    // サーバーの代わりに持つ、2 つの鍵の今のアカウントグループ
    const held: Row = { [id("sec", "f411")]: B, [id("sec", "f412")]: B };
    const [first, second] = Object.keys(held) as [string, string];
    const state: State = { plans: [planOf(PLAN, [first, second].map((secret_id, n) => entry({ kind: "secret_move", secret_id }, { before: { name: `ACME_KEY_${n + 1}`, account_group: B } })))] };
    const w = await open(page, state);
    w.replies["account_groups.list"] = listOf([{ account_group: "default", name: "取引先 A" }, { account_group: B, name: "取引先 B" }, { account_group: C, name: "取引先 C" }]);
    const applied = w.replies["setting_plans.apply"] as (item: Row) => unknown;
    w.replies["setting_plans.apply"] = (item: Row) => {
      const { secret_id, account_group } = item["change"] as { secret_id: string; account_group: string };
      held[secret_id] = account_group;
      return applied({ ...item, change: { kind: "secret_move", secret_id } });
    };
    await page.reload();
    const row = (n: number) => card(page).getByRole("group", { name: `シークレット「ACME_KEY_${n}」のアカウントグループを変更` });
    await expect(row(1)).toContainText("今のアカウントグループ: 取引先 B", { timeout: 15_000 });
    await expect(row(1).getByLabel("変更後のアカウントグループ").locator("option")).toHaveText(["アカウントグループを選択", "取引先 A", "取引先 C", "どのグループでも使う"]);
    await expect(card(page).getByRole("button", { name: "確定する（0 件）" })).toBeDisabled();
    await sound(page);

    await row(1).getByLabel("変更後のアカウントグループ").selectOption({ label: "取引先 C" });
    await expect(card(page).getByRole("button", { name: "確定する（1 件）" })).toBeEnabled();
    await row(2).getByLabel("変更後のアカウントグループ").selectOption({ label: "どのグループでも使う" });
    expect(callsOf(w, "setting_plans.apply")).toEqual([]);
    await card(page).getByRole("button", { name: "確定する（2 件）" }).click();
    await expect(card(page)).toContainText("設定を変更しました");
    expect(held).toEqual({ [first]: C, [second]: "any" });
  });
}
