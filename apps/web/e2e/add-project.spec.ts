import { settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ミッションシナリオ「プロジェクトの追加」（#2188。docs/nd-factory/mission-scenarios.md の「プロジェクトの追加」）。
// AI の返事と、AI が直に呼ぶ操作は作り物で、操作の要素と案は API の受ける形に通す。チームの作成から最初のセッションまでを、手順書の順に進める

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const FIRST_SESSION = id("ses", "e422");
const HOME = id("prj", "a102");
const PROJECT = id("prj", "a103");
const TEAM = id("team", "a001");
const NEW_TEAM = id("team", "a002");
const KEY = "01935b4e-7c2a-4d10-8f3e-00000000c001";
const REPOSITORY = "acme/acme-shop";
const DOCUMENTS = "acme/acme-docs";
const ASK = "/nd-factory:add-project";

const container = (over: Row): Row => ({
  machine_id: MACHINE,
  session_id: SESSION,
  project_id: HOME,
  repository: "acme/ndf-home",
  branch: `mission/${SESSION}`,
  name: "設定",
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
  ...over,
});

/** サーバーに残る設定。途中でやめても、ここにあるものだけから続ける */
type Settings = { teams: Row[]; projects: Row[]; sessions: Row[]; plans: Row[] };

async function open(page: Page): Promise<{ w: LocalWorld; settings: Settings; asAi: (name: string, item: Row) => void; plan: (change: Row) => void }> {
  const settings: Settings = { teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }], projects: [], sessions: [container({})], plans: [] };
  const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
  w.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "mission_scenarios", on: true }] } };
  w.replies["local_inputs.create"] = { ok: true, item: { input_id: id("inp", "e301"), state: "pending" } };
  w.replies["session_containers.list"] = () => listOf(settings.sessions);
  w.replies["teams.list"] = () => listOf(settings.teams);
  w.replies["projects.list"] = () => listOf(settings.projects);
  w.replies["setting_plans.list"] = () => listOf(settings.plans);
  w.replies["github_installations.list"] = (item: Row) => listOf([{ installation_id: 1001, team_id: item["team_id"], account: "acme", state: "active", repositories: [REPOSITORY, DOCUMENTS], private_repositories: [REPOSITORY, DOCUMENTS], readers: null }]);
  w.replies["setting_plans.apply"] = (item: Row) => {
    const change = item["change"] as Row;
    if (change["kind"] === "project_create") settings.projects.push({ project_id: PROJECT, team_id: change["team_id"], name: change["name"], shared_document_repository: null });
    settings.plans = settings.plans.map((one) => ({ ...one, changes: (one["changes"] as Row[]).map((entry) => ({ ...entry, change, state: "applied" })) }));
    return { ok: true, item: { plan_id: item["plan_id"], index: item["index"], project_id: PROJECT } };
  };
  // 会話の AI が、フロントを通らずに直に変える分
  const asAi = (name: string, item: Row): void => {
    const { item: shape } = OPERATIONS.find((op) => op.name === name) as unknown as { item: { parse: (value: unknown) => Row } };
    const { idempotency_key: _, first_message: __, ...values } = shape.parse(item);
    if (name === "teams.create") settings.teams.push({ ...values, team_id: NEW_TEAM, my_role: "owner" });
    else settings.sessions.push(container({ ...values, session_id: FIRST_SESSION, branch: "main", consultation: null }));
  };
  const plan = (change: Row): void => {
    const { changes } = settingPlanRequest.parse({ session_id: SESSION, changes: [change] });
    const names = { team: null, project: change["kind"] === "project_create" ? null : "acme-shop", machine: null };
    settings.plans = [{ plan_id: id("spl", `f60${settings.plans.length + settings.projects.length + 1}`), machine_id: MACHINE, session_id: SESSION, direct: false, changes: changes.map((one) => ({ change: one, before: change["kind"] === "project_create" ? {} : { github_repo: null }, names, state: "open" })), created_at: "2026-01-02T23:59:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }];
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1`);
  await expect(page.locator(".nd-local-session")).toBeVisible({ timeout: 15_000 });
  return { w, settings, asAi, plan };
}

// カードも会話も 5 秒ごとに読み直すので、既定の 30 秒より長く待つ
test.describe.configure({ timeout: 90_000 });

const card = (page: Page) => page.locator('[data-part="setting-plans"]');
const applied = (w: LocalWorld) => w.calls.filter(({ name }) => name === "setting_plans.apply").map(({ item }) => item["change"]);
const asked = (w: LocalWorld) => w.calls.filter(({ name }) => name === "local_inputs.create").map(({ item }) => item["answers"]);
/** フロントが、カードの確定を通さずに設定を変えたか、セッションを始めた呼び出し */
const directWrites = (w: LocalWorld) => w.calls.filter(({ name }) => /^(teams|projects|session_containers|shared_document_places|secrets)\.(create|update|start)$/.test(name)).map(({ name }) => name);
const said = (n: number, text: string): string => JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { id: `msg-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text }] } });
async function choose(page: Page): Promise<void> {
  await page.locator(".nd-head-menu .nd-menu-button").click();
  await page.locator(".nd-head-menu").getByRole("button", { name: "設定を進める", exact: true }).click();
  await page.getByRole("dialog", { name: "設定を進める" }).getByRole("button", { name: "プロジェクトの追加" }).click();
}
const PROJECT_PLAN = { kind: "project_create", name: "acme-shop", primary_repository: REPOSITORY };
const firstSession = { project_id: PROJECT, machine_id: MACHINE, repository: REPOSITORY, name: "acme-shop の開発", first_message: "README を読み、最初に作るものを相談したい", idempotency_key: KEY };
const startedRow = (page: Page) => page.locator(".nd-sessions").getByText("acme-shop の開発");

for (const [width, viewport] of [["PC", { width: 1280, height: 800 }], ["スマートフォン", { width: 390, height: 844 }]] as const) {
  test.describe(width, () => {
    test.use({ viewport });

    test("選ぶと会話が始まり、新しいチームをカードで選んでプロジェクトを作り、共有文書の置き場を決めて、最初のセッションまで進む。押すまで何も変えない", async ({ page }) => {
      const { w, asAi, plan } = await open(page);
      expect(asked(w)).toEqual([]);
      await choose(page);
      await expect.poll(() => asked(w)).toEqual([[ASK]]);

      asAi("teams.create", { name: "acme-shop-team", idempotency_key: KEY });
      plan(PROJECT_PLAN);
      // 持ち主のチームが 2 つあるので、割り当てるチームは本人が選ぶまで決まらない（P2）
      const team = card(page).getByLabel("プロジェクトを割り当てるチーム");
      await expect(team).toContainText("acme-shop-team", { timeout: 15_000 });
      await expect(card(page).getByRole("button", { name: "確定する（0 件）" })).toBeDisabled();
      await team.selectOption({ label: "acme-shop-team" });
      expect(applied(w)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
      await expect.poll(() => applied(w)).toEqual([{ ...PROJECT_PLAN, team_id: NEW_TEAM }]);

      const place = { kind: "shared_document_place", project_id: PROJECT, github_repo: DOCUMENTS };
      plan(place);
      await expect(card(page).locator('[data-change="shared_document_place"]')).toContainText(DOCUMENTS, { timeout: 15_000 });
      expect(applied(w)).toHaveLength(1);
      await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
      await expect.poll(() => applied(w)).toEqual([{ ...PROJECT_PLAN, team_id: NEW_TEAM }, place]);

      asAi("session_containers.create", firstSession);
      pushLines(w, [said(1, "プロジェクト acme-shop を追加し、最初のセッションを始めました")]);
      await expect(page.locator(".nd-local-session")).toContainText("最初のセッションを始めました", { timeout: 15_000 });
      if (width === "PC") await expect(startedRow(page)).toBeVisible({ timeout: 15_000 });
      expect(directWrites(w)).toEqual([]);
    });
  });
}

test("プロジェクトを確定する前に離れても、選んだチームと直した名前からカードを続けられる", async ({ page }) => {
  const { w, asAi, plan } = await open(page);
  asAi("teams.create", { name: "acme-shop-team", idempotency_key: KEY });
  plan(PROJECT_PLAN);
  const name = card(page).getByRole("textbox");
  await expect(name).toHaveValue("acme-shop", { timeout: 15_000 });
  await name.fill("acme-store");
  await card(page).getByLabel("プロジェクトを割り当てるチーム").selectOption({ label: "acme-shop-team" });

  await page.reload();
  await expect(name).toHaveValue("acme-store", { timeout: 15_000 });
  await expect(card(page).getByLabel("プロジェクトを割り当てるチーム")).toHaveValue(NEW_TEAM);
  expect(applied(w)).toEqual([]);
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect.poll(() => applied(w)).toEqual([{ ...PROJECT_PLAN, name: "acme-store", team_id: NEW_TEAM }]);
});

test("プロジェクトを作った後にやめても、もう一度選ぶと続きから最初のセッションまで進み、プロジェクトは作り直さない", async ({ page }) => {
  const { w, settings, asAi, plan } = await open(page);
  plan(PROJECT_PLAN);
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
  // 持ち主のチームが 1 つなら、選んである
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect.poll(() => settings.projects.length).toBe(1);

  await page.reload();
  await expect(page.locator(".nd-local-session")).toBeVisible({ timeout: 15_000 });
  await expect(card(page).getByRole("button", { name: /^確定する/ })).toHaveCount(0);
  await choose(page);
  await expect.poll(() => asked(w), { timeout: 15_000 }).toEqual([[ASK]]);
  asAi("session_containers.create", firstSession);
  await expect(startedRow(page)).toBeVisible({ timeout: 15_000 });
  expect(settings.projects).toHaveLength(1);
  expect(applied(w)).toEqual([{ ...PROJECT_PLAN, team_id: TEAM }]);
  expect(directWrites(w)).toEqual([]);
});
