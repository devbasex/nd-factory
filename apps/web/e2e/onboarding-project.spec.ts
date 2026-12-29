import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// オンボーディングの、リポジトリとプロジェクトを作るカード（#1812。docs/nd-factory/onboarding.md の「リポジトリとプロジェクトを作る」）。
// 新しいタブと配置を見る。コマンドは nd ランタイムの onboarding-command.test.ts、カードの確定は test/setting-plans.test.tsx が見る

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const TEAM = id("team", "a001");
const LAB = id("team", "a002");
const PLAN = id("spl", "f601");
const TEAMS = [
  { team_id: TEAM, name: "acme", my_role: "owner" },
  { team_id: LAB, name: "acme-lab", my_role: "owner" },
];
const REPOSITORY = "acme-user/my-game-2";

const planRow = (changes: readonly Row[]): Row => ({
  plan_id: PLAN,
  machine_id: MACHINE,
  session_id: SESSION,
  direct: false,
  changes: changes.map((change) => ({ change, before: {}, names: { team: null, project: null, machine: null }, state: "open" })),
  created_at: "2026-01-02T23:59:00.000Z",
  expires_at: "2099-01-01T00:00:00.000Z",
});
const PLANNED = { kind: "project_create", name: "my-game", primary_repository: REPOSITORY };

type State = { plans: Row[]; allowed: string[] };

async function open(page: Page, state: State): Promise<LocalWorld> {
  const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
  w.replies["session_containers.list"] = listOf([
    {
      machine_id: MACHINE,
      session_id: SESSION,
      project_id: id("prj", "a102"),
      repository: "acme/ndf-home",
      branch: `mission/${SESSION}`,
      name: "新しいゲーム",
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
  w.replies["teams.list"] = listOf(TEAMS);
  w.replies["setting_plans.list"] = listOf(state.plans);
  w.replies["github_installations.list"] = listOf([{ installation_id: 1001, team_id: LAB, account: "acme-user", state: "active", repositories: state.allowed, private_repositories: state.allowed, readers: null }]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1`);
  await expect(page.locator(".nd-local-session")).toBeVisible({ timeout: 15_000 });
  return w;
}

const card = (page: Page) => page.locator('[data-part="setting-plans"]');
const applied = (w: LocalWorld) => w.calls.filter(({ name }) => name === "setting_plans.apply").map(({ item }) => item);

test("リポジトリを作れていないか GitHub App から見えなければ、GitHub で作るページを新しいタブで開け、390 px の幅で横にはみ出さない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const w = await open(page, { plans: [planRow([PLANNED])], allowed: [] });
  await card(page).getByLabel("プロジェクトを割り当てるチーム").selectOption({ label: "acme-lab" });
  const github = card(page).locator('[data-part="plan-github"]');
  await expect(github.getByRole("listitem")).toHaveText([REPOSITORY]);
  await expect(github.getByRole("button", { name: "GitHub App インストール" })).toBeEnabled();
  await expect(github.getByRole("button", { name: "GitHub App に接続" })).toBeEnabled();
  await expect(card(page).getByRole("button", { name: "確定する（0 件）" })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);

  await page.context().route("https://github.com/new**", (route) => route.fulfill({ contentType: "text/html", body: "<title>new</title>" }));
  const opened = page.waitForEvent("popup");
  await github.getByRole("button", { name: `${REPOSITORY} を GitHub で作成` }).click();
  const created = new URL((await opened).url());
  expect(Object.fromEntries(created.searchParams)).toEqual({ name: "my-game-2", visibility: "private", owner: "acme-user" });
  expect(applied(w)).toEqual([]);
});
