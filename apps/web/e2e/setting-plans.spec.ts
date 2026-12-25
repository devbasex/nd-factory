import AxeBuilder from "@axe-core/playwright";
import { type SettingPlanRequest, settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { createRuntimeRig } from "./support/nd-runtime.ts";
import { fakeSignout, signIn, stubNetwork } from "./support/network.ts";

// ミッションのセッションの会話の末尾に出る、AI が書いた設定の案（#1934。docs/nd-factory/detail/api.md の「設定の案」）。
// 案を読み、直し、選んだ変更だけを確定すること、読んだだけでは何も送らないこと、権限の無い変更は理由を出して止まること、
// 確定なしで変えたものを「元に戻す」で戻すことを確かめる

type Row = Record<string, unknown>;

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const TALK = "organizer-1";
const TEAM = id("team", "a001");
const WORK = id("prj", "a102");
const PLAN = id("spl", "f601");
const DIRECT = id("spl", "f602");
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

const TEAM_CREATE = { kind: "team_create", name: "acme-lab" };
const PROJECT_CREATE = { kind: "project_create", team_id: TEAM, name: "acme-docs", primary_repository: "acme/docs" };
const MADE_PROJECT = id("prj", "a103");
const SESSION_CREATE = { kind: "session_create", machine_id: MACHINE, repository: "acme/docs", name: "手引きの最初の版", first_message: "README を読み、手引きの目次を書いてください。\n\n- 章は 3 つまで" };
const CONCURRENCY = { kind: "machine_concurrency", machine_id: MACHINE, container: 4, machine: null };
const CHANGES = () => [
  entry(TEAM_CREATE),
  entry(PROJECT_CREATE, { names: { ...NAMES, team: "acme" } }),
  entry(CONCURRENCY, { before: { container: 2, machine: null }, names: { ...NAMES, machine: "acme-pc" } }),
];

const installation = (repositories: readonly string[]): Row => ({ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories, private_repositories: [], readers: null });

type State = { plans: Row[]; allowed?: string[]; refuse?: { index: number; status: number; reason: string } };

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
  // チームの導入で許したリポジトリ
  w.replies["github_installations.list"] = () => listOf((state.allowed ?? ["acme/docs"]).length === 0 ? [] : [installation(state.allowed ?? ["acme/docs"])]);
  // サーバーと同じく、確定した変更の状態を案に残す。チームかプロジェクトを作ったら、番号で指していた変更は作ったものを指す
  w.replies["setting_plans.apply"] = (item: Row) => {
    const { refuse } = state;
    if (refuse !== undefined && refuse.index === item["index"]) return { ok: false, status: refuse.status, reason: refuse.reason };
    const made = item["change"] as Row;
    const after = (one: Row, i: number): Row => {
      if (i === item["index"]) return { ...one, change: made, state: "applied" };
      const { team_change, project_change, ...change } = one["change"] as Row;
      const names = one["names"] as Row;
      if (made["kind"] === "team_create" && team_change === item["index"]) return { ...one, change: { ...change, team_id: TEAM }, names: { ...names, team: made["name"] } };
      return made["kind"] === "project_create" && project_change === item["index"] ? { ...one, change: { ...change, project_id: MADE_PROJECT }, names: { ...names, project: made["name"] } } : one;
    };
    state.plans = state.plans.map((plan) => (plan["plan_id"] === item["plan_id"] ? { ...plan, changes: (plan["changes"] as Row[]).map(after) } : plan));
    return { ok: true, item: { plan_id: item["plan_id"], index: item["index"] } };
  };
  w.replies["setting_plans.revert"] = (item: Row) => {
    state.plans = state.plans.map((plan) => (plan["plan_id"] === item["plan_id"] ? { ...plan, changes: (plan["changes"] as Row[]).map((one) => ({ ...one, state: "reverted" })) } : plan));
    return { ok: true, item: { plan_id: item["plan_id"] } };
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

test("AI が書いた案を読み、名前を直し、選んだ変更だけを確定できる。確定の前には何も送らない", async ({ page }) => {
  const w = await open(page, { plans: [planOf(PLAN, CHANGES())] });
  await expect(card(page)).toContainText("確定するまで何も変わりません");
  await expect(card(page).getByRole("checkbox", { name: "チーム「acme-lab」を作成" })).toBeChecked();
  await expect(card(page).getByRole("checkbox", { name: "チーム「acme」に、プロジェクト「acme-docs」を作成（メイン acme/docs）" })).toBeChecked();
  await expect(card(page).locator('[data-change="machine_concurrency"]')).toContainText("コンテナごと: 2 → 4");
  expect(callsOf(w, "setting_plans.list")[0]).toMatchObject({ machine_id: MACHINE, session_id: SESSION });
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);

  await card(page).getByLabel("チームの名前").fill("acme-research");
  await card(page).getByRole("checkbox", { name: "PC「acme-pc」の同時実行の上限を変更" }).uncheck();
  await card(page).getByRole("button", { name: "確定する（2 件）" }).click();
  await expect(card(page)).toContainText("設定を変更しました");
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(2);
  expect(callsOf(w, "setting_plans.apply")).toEqual([
    expect.objectContaining({ plan_id: PLAN, index: 0, change: { ...TEAM_CREATE, name: "acme-research" } }),
    expect.objectContaining({ plan_id: PLAN, index: 1, change: PROJECT_CREATE }),
  ]);
  // 選ばなかった変更は案のまま残る
  await expect(card(page).locator('[data-change="machine_concurrency"]')).toHaveAttribute("data-state", "open");
});

test("コンテナの中の nd-settings で出した案が、nd ランタイムを通って会話の末尾のカードに出て、確定できる。権限の無い案は、理由がコマンドに出て、カードは出ない（#2078）", async ({ page }) => {
  // nd ランタイムの子プロセスを何度も起こすので、既定の 30 秒より長く待つ
  test.setTimeout(90_000);
  const state: State = { plans: [] };
  // サーバーの代わり: チームの名前の変更だけを、持ち主でないとして断る。ほかは案の行に写す
  const received: SettingPlanRequest[] = [];
  const rig = await createRuntimeRig({
    sessions: [SESSION],
    answer: async (route, body) => {
      if (route !== "setting_plans/create") return null;
      const request = settingPlanRequest.parse(body);
      received.push(request);
      const { changes } = request;
      const refused = changes.findIndex((change) => change.kind === "team_rename");
      if (refused !== -1) return { result: { result: "refused", reason: "role_insufficient", index: refused } };
      state.plans = [planOf(PLAN, changes.map((change) => entry(change, { before: change.kind === "account" ? { display_name: "acme-dev" } : change.kind === "machine_concurrency" ? { container: 2, machine: null } : {} })))];
      return { result: { result: "planned", plan_id: PLAN } };
    },
  });
  try {
    await rig.start();
    const w = await open(page, state);
    const refused = await rig.runSettings(SESSION, "plan", { changes: [{ kind: "team_rename", team_id: TEAM, name: "acme-lab" }] });
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain("持ち主ではない");
    await expect(card(page)).toHaveCount(0);

    const changes = [TEAM_CREATE, PROJECT_CREATE, { kind: "account", display_name: "acme-owner" }, CONCURRENCY];
    const planned = await rig.runSettings(SESSION, "plan", { changes });
    expect(planned).toMatchObject({ code: 0, err: "" });
    expect(planned.out).toContain("確定するまで何も変わりません");
    expect(received.at(-1)).toEqual({ session_id: SESSION, changes });
    // カードは 5 秒ごとに読み直す
    await expect(card(page)).toBeVisible({ timeout: 15_000 });
    expect(callsOf(w, "setting_plans.apply")).toEqual([]);
    await card(page).getByRole("button", { name: "確定する（4 件）" }).click();
    await expect(card(page)).toContainText("設定を変更しました");
    expect(callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual(changes);
  } finally {
    await rig.close();
  }
});

test("チームの作成・GitHub App の接続・プロジェクトの作成・セッションの開始を、会話のカードだけをたどって終えられる。GitHub から戻った後は、済んだ手順をやり直さずに続きから進む", async ({ page }) => {
  const project = { kind: "project_create", team_change: 0, name: "acme-docs", primary_repository: "acme/docs", sub_repositories: ["acme/site"] };
  const state: State = {
    plans: [planOf(PLAN, [entry(TEAM_CREATE), entry(project, { names: { ...NAMES, team: "acme-lab" } }), entry(CONCURRENCY, { before: { container: 2, machine: null }, names: { ...NAMES, machine: "acme-pc" } }), entry({ ...SESSION_CREATE, project_change: 1 }, { names: { ...NAMES, project: "acme-docs", machine: "acme-pc" } })])],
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

  // チームができるまで、プロジェクトの作成は送らない。直した名前と、外した変更は、GitHub から戻っても残る
  await card(page).getByLabel("チームの名前").fill("acme-research");
  await card(page).getByLabel("プロジェクトの名前").fill("acme-handbook");
  // 最初の文は全文を読めて、前後の空白と改行も書いたまま残る
  const message = card(page).getByLabel("最初の文");
  const edited = "  目次だけを書いてください。\n\n\t- 章は 2 つまで  \n";
  await expect(message).toHaveValue(SESSION_CREATE.first_message);
  await message.fill(edited);
  await card(page).getByLabel("セッションの名前").fill("手引きの目次");
  await expect(card(page).locator('[data-change="session_create"]')).toContainText("プロジェクトを作成した後に開始します");
  await expect(card(page).getByRole("checkbox", { name: "プロジェクト「acme-handbook」のセッション「手引きの目次」を PC「acme-pc」で開始（acme/docs）" })).toBeChecked();
  await card(page).getByRole("checkbox", { name: "PC「acme-pc」の同時実行の上限を変更" }).uncheck();
  await expect(card(page).locator('[data-change="project_create"]')).toContainText("チームを作成した後に、GitHub App に接続して作成します");
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  const github = card(page).locator('[data-part="plan-github"]');
  await expect(github).toContainText("acme-research");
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
  await expect(card(page).getByRole("checkbox", { name: "PC「acme-pc」の同時実行の上限を変更" })).not.toBeChecked();
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(2);
  // プロジェクトができたら、同じカードでセッションを始める
  await expect(message).toHaveValue(edited);
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(3);
  const { team_change: _, ...rest } = project;
  expect(callsOf(w, "setting_plans.apply")).toEqual([
    expect.objectContaining({ index: 0, change: { ...TEAM_CREATE, name: "acme-research" } }),
    expect.objectContaining({ index: 1, change: { ...rest, team_id: TEAM, name: "acme-handbook" } }),
    expect.objectContaining({ index: 3, change: { ...SESSION_CREATE, project_id: MADE_PROJECT, name: "手引きの目次", first_message: edited } }),
  ]);
});

test("今あるプロジェクトのセッションを始める案は、全文を直して確定できる。最初の文が空なら確定できない。幅が狭くてもはみ出さない", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const change = { ...SESSION_CREATE, project_id: WORK, branch: "develop" };
  const w = await open(page, { plans: [planOf(PLAN, [entry(change, { names: { ...NAMES, project: "acme-web", machine: "acme-pc" } })])] });
  await expect(card(page).getByRole("checkbox", { name: "プロジェクト「acme-web」のセッション「手引きの最初の版」を PC「acme-pc」で開始（acme/docs、ブランチ develop）" })).toBeChecked();
  const message = card(page).getByLabel("最初の文");
  const confirm = card(page).getByRole("button", { name: "確定する（1 件）" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="setting-plans"]').analyze()).violations).toEqual([]);
  await message.fill(" \n");
  await expect(confirm).toBeDisabled();
  await message.fill("目次だけ");
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);
  await confirm.click();
  await expect(card(page)).toContainText("設定を変更しました");
  expect(callsOf(w, "setting_plans.apply")).toEqual([expect.objectContaining({ index: 0, change: { ...change, first_message: "目次だけ" } })]);
});

test("要るリポジトリの一部しか許されていなければ、足りないものだけを示し、足りている変更は先に確定できる", async ({ page }) => {
  const project = { ...PROJECT_CREATE, sub_repositories: ["acme/site"] };
  const w = await open(page, { plans: [planOf(PLAN, [entry(TEAM_CREATE), entry(project, { names: { ...NAMES, team: "acme" } })])], allowed: ["Acme/Docs"] });
  await expect(card(page).locator('[data-part="plan-github"]').getByRole("listitem")).toHaveText(["acme/site"]);
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(1);
  expect(callsOf(w, "setting_plans.apply").map((item) => item["index"])).toEqual([0]);
});

test("アカウントと PC の設定の変更も、変える前後の値を読んで確定でき、変えた言語はその場でフロントに当たる", async ({ page }) => {
  const account = { kind: "account", locale: "en" };
  const machineTeam = { kind: "machine_team", machine_id: MACHINE, team_id: TEAM, use: "on" };
  const w = await open(page, {
    plans: [
      planOf(PLAN, [
        entry(CONCURRENCY, { before: { container: 2, machine: null }, names: { ...NAMES, machine: "acme-pc" } }),
        entry(machineTeam, { before: { use: "off" }, names: { ...NAMES, machine: "acme-pc", team: "acme" } }),
        entry(account, { before: { locale: "ja" } }),
      ]),
    ],
  });
  await expect(card(page).locator('[data-change="account"]')).toContainText("日本語 → 英語");
  await expect(card(page).getByRole("checkbox", { name: "PC「acme-pc」をチーム「acme」で使う" })).toBeChecked();
  await card(page).getByRole("button", { name: "確定する（3 件）" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([CONCURRENCY, machineTeam, account]);
});

test("PC を使うチームから外す案は、動いているセッションを続けるか今すぐ止めるかを、確定の前に読める", async ({ page }) => {
  const off = (use: string) => ({ kind: "machine_team", machine_id: MACHINE, team_id: TEAM, use });
  const names = { ...NAMES, machine: "acme-pc", team: "acme" };
  const w = await open(page, { plans: [planOf(PLAN, [entry(off("off_keep"), { before: { use: "on" }, names }), entry(off("off_stop"), { before: { use: "on" }, names })])] });
  await expect(card(page).getByRole("checkbox", { name: "PC「acme-pc」をチーム「acme」で使わない（動いているセッションは終わるまで続ける）" })).toBeChecked();
  // 今すぐ止める方だけを外して確定する
  await card(page).getByRole("checkbox", { name: "PC「acme-pc」をチーム「acme」で使わない（動いているセッションを今すぐ止める）" }).uncheck();
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect(card(page)).toContainText("設定を変更しました");
  expect(callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([off("off_keep")]);
});

test("権限の無い変更は、理由を出してそこで止まり、残りを送らない", async ({ page }) => {
  const w = await open(page, { plans: [planOf(PLAN, CHANGES())], refuse: { index: 1, status: 403, reason: "role_insufficient" } });
  await card(page).getByRole("button", { name: "確定する（3 件）" }).click();
  await expect(card(page).getByRole("alert")).toContainText("この操作をする役割がありません");
  expect(callsOf(w, "setting_plans.apply").map((item) => item["index"])).toEqual([0, 1]);
  await expect(card(page).locator('[data-state="open"]')).toHaveCount(2);
});

test("確定なしで変えた表示の言語はその場でフロントに当たり、「元に戻す」で前の値に戻る", async ({ page }) => {
  const state: State = { plans: [] };
  const w = await open(page, state);
  await expect.poll(() => callsOf(w, "setting_plans.list").length).toBeGreaterThan(0);
  await expect(card(page)).toHaveCount(0);
  // 会話で頼んだ返事の中で、AI が変えた
  state.plans = [planOf(DIRECT, [entry({ kind: "account", locale: "en" }, { before: { locale: "ja" }, state: "applied" })], { direct: true })];
  await expect(page.locator("html")).toHaveAttribute("lang", "en", { timeout: 15_000 });
  await card(page).getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(card(page)).toContainText("元に戻しました");
  expect(callsOf(w, "setting_plans.revert")).toEqual([expect.objectContaining({ plan_id: DIRECT })]);
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);
});

test("PC から転送の案は件数だけを出し、登録先の置き場ごとの「シークレット」のページへ送る。会話からは確定できない", async ({ page }) => {
  const target = (over: Row): Row => ({ candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [], delivery: "ask", replace: false, note: "acme-web で使う", ...over });
  const change = { kind: "secret_transfer", machine_id: MACHINE, scan_id: id("scn", "e901"), entries: [target({}), target({ candidate: 1, holder: "team", team_id: TEAM })] };
  await open(page, { plans: [planOf(PLAN, [entry(change)])] });
  await expect(card(page)).toContainText("PC から転送の案が 2 件あります");
  await expect(card(page)).not.toContainText("ACME_API_TOKEN");
  await expect(card(page).getByRole("button")).toHaveCount(0);
  await expect(card(page).getByRole("link", { name: "チームの PC から転送を開く" })).toHaveAttribute("href", `/t/${TEAM}?item=secrets`);
  await card(page).getByRole("link", { name: "PC から転送を開く", exact: true }).click();
  await expect(page).toHaveURL(/\/me\?item=secrets$/);
});

test("設定の控えの取り込みの案の種類が混ざっても、カードは壊れず、このカードの変更だけを正しい番号で確定できる。その種類だけの案は出さない", async ({ page }) => {
  const imported = entry({ kind: "ndf_user_setting", key: "run.repairs", value: "3" }, { before: { value: null } });
  const state: State = { plans: [planOf(DIRECT, [imported]), planOf(PLAN, [imported, entry(TEAM_CREATE), entry({ kind: "project_create", team_change: 1, name: "acme-docs", primary_repository: "acme/docs" })])] };
  const w = await open(page, state);
  await expect(card(page).locator("[data-plan]")).toHaveCount(1);
  await expect(card(page)).toContainText("チーム「acme-lab」に、プロジェクト「acme-docs」を作成");
  await expect(card(page)).not.toContainText("run.repairs");
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect.poll(() => callsOf(w, "setting_plans.apply")).toEqual([expect.objectContaining({ plan_id: PLAN, index: 1, change: TEAM_CREATE })]);
});

test("ミッションのセッションでなければ、案を読まない", async ({ page }) => {
  const w = await open(page, { plans: [planOf(PLAN, CHANGES())] }, false);
  await expect.poll(() => callsOf(w, "local_messages.list").length).toBeGreaterThan(2);
  await expect(card(page)).toHaveCount(0);
  expect(callsOf(w, "setting_plans.list")).toEqual([]);
});

test("案のカードは、幅が狭くても横にはみ出さず、文字の対比を満たす", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page, { plans: [planOf(PLAN, CHANGES())] });
  await expect(card(page).getByRole("button", { name: "確定する（3 件）" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="setting-plans"]').analyze()).violations).toEqual([]);
});

// ---- 割り当てと見られる範囲を変える変更（K6）と、消すと戻せない変更（K7）（#2499） ----

const LAB = id("team", "a002");
const OLD = id("ses", "e422");
const names = (over: Row): Row => ({ names: { ...NAMES, ...over } });

test("割り当てと見られる範囲を変える案は、対象の呼び名と変える前後の値を読んで確定できる", async ({ page }) => {
  const changes: [Row, Row, string][] = [
    [{ kind: "project_transfer", project_id: WORK, to_team_id: LAB }, { before: { name: "acme-web" }, ...names({ project: "acme-web", team: "acme-lab" }) }, "プロジェクト「acme-web」をチーム「acme-lab」へ移管（動いているセッションを止める）"],
    [{ kind: "project_transfer_accept", transfer_id: id("trf", "a401"), team_id: TEAM }, { before: { name: "acme-api" }, ...names({ project: "acme-api", team: "acme" }) }, "プロジェクト「acme-api」の移管を、チーム「acme」で受け入れる"],
    [{ kind: "project_archive", project_id: WORK }, { before: { name: "acme-web" }, ...names({ project: "acme-web" }) }, "プロジェクト「acme-web」を永久にアーカイブ"],
    [{ kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "owner" }, names({ team: "acme" }), "ops@example.com をチーム「acme」に招待（オーナー）"],
    [{ kind: "shared_document_place", project_id: WORK, github_repo: "acme/shared" }, { before: { github_repo: null }, ...names({ project: "acme-web" }) }, "プロジェクト「acme-web」の共有文書の置き場を acme/shared にする"],
    [{ kind: "work_repository_create", team_id: LAB, github_repo: "acme/ndf-home" }, names({ team: "acme-lab" }), "チーム「acme-lab」に、ndf-home として acme/ndf-home を登録"],
    [{ kind: "work_repository_update", project_id: WORK, github_repo: "acme/home-next" }, { before: { github_repo: "acme/ndf-home" }, ...names({ project: "ndf-home" }) }, "ndf-home「ndf-home」を acme/home-next に変更"],
    [{ kind: "work_repository_delete", project_id: WORK }, { before: { github_repo: "acme/ndf-home" }, ...names({ project: "ndf-home" }) }, "ndf-home「ndf-home」の登録を解除"],
  ];
  const w = await open(page, { plans: [planOf(PLAN, changes.map(([change, over]) => entry(change, over)))] });
  for (const [, , title] of changes) await expect(card(page).getByRole("checkbox", { name: title, exact: true })).toBeChecked();
  await expect(card(page).locator('[data-change="work_repository_update"]')).toContainText("リポジトリ: acme/ndf-home → acme/home-next");
  await expect(card(page).locator('[data-change="shared_document_place"]')).toContainText("リポジトリ: なし → acme/shared");
  // 戻せないことは、戻せない変更にだけ出す
  const lost = card(page).locator('[data-part="lost"]');
  await expect(lost).toHaveCount(3);
  for (const kind of ["project_archive", "work_repository_update", "work_repository_delete"]) await expect(card(page).locator(`[data-change="${kind}"] [data-part="lost"]`)).toContainText("元に戻せません");
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);
  await card(page).getByRole("button", { name: "確定する（8 件）" }).click();
  await expect(card(page)).toContainText("設定を変更しました");
  await expect.poll(() => callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual(changes.map(([change]) => change));
});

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
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="setting-plans"]').analyze()).violations).toEqual([]);

  // 外した変更は確定しない
  await card(page).getByRole("checkbox", { name: "PC「acme-pc」のセッション「別の作業」を削除" }).uncheck();
  expect(callsOf(w, "setting_plans.apply")).toEqual([]);
  await card(page).getByRole("button", { name: "確定する（3 件）" }).click();
  await expect.poll(() => callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([team, machine, session]);
  await expect(lost).toHaveCount(1);
});

test("退会の案は、ほかの変更の後に確定し、確定するとサインアウトしてサインインのページへ移る", async ({ page, baseURL }) => {
  const leave = { kind: "account_delete" };
  const w = await open(page, { plans: [planOf(PLAN, [entry(leave, { before: { display_name: "acme-dev" } }), entry(TEAM_CREATE)])] });
  w.replies["sessions.delete"] = () => ({ ok: true, item: { revoked_at: "2026-01-02T03:04:05.000Z" } });
  await fakeSignout(page);
  await expect(card(page).getByRole("group", { name: "退会してアカウント「acme-dev」を削除" })).toContainText("確定するとサインアウトします");
  await card(page).getByRole("button", { name: "確定する（2 件）" }).click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`, { timeout: 15_000 });
  expect(callsOf(w, "setting_plans.apply").map((item) => item["change"])).toEqual([TEAM_CREATE, leave]);
});
