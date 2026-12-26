import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { createRuntimeRig, type RuntimeRig } from "./support/nd-runtime.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// オンボーディングの、リポジトリとプロジェクトを作るカード（#1812。docs/nd-factory/onboarding.md の「リポジトリとプロジェクトを作る」）。
// 本物の nd ランタイムのコマンドを、偽の gh とサーバーの代わりで動かし、リポジトリの作成からカードの確定までを通す

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const TEAM = id("team", "a001");
const LAB = id("team", "a002");
const SOLO = id("team", "a003");
const PLAN = id("spl", "f601");
const TEAMS = [
  { team_id: TEAM, name: "acme", my_role: "owner" },
  { team_id: LAB, name: "acme-lab", my_role: "owner" },
];
const REPOSITORY = "acme-user/my-game-2";

/** 偽の gh。`repos` の 1 行が 1 つのリポジトリの「名前 非公開か」。`refused` を置くと、作成を断る */
const FAKE_GH = (dir: string) => `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(join(dir, "repos"))};
const [group, target, name, ...flags] = process.argv.slice(2);
const repos = new Map(fs.readFileSync(file, "utf8").split("\\n").filter(Boolean).map((line) => line.split(" ")));
if (group === "repo" && target === "create") {
  if (fs.existsSync(${JSON.stringify(join(dir, "refused"))})) { console.error("GraphQL: cannot create a repository"); process.exit(1); }
  fs.appendFileSync(file, name + " " + flags.includes("--private") + "\\n");
} else if (target === "user") console.log("acme-user");
else if (target.startsWith("user/memberships")) process.exit(0);
else if (repos.has(target.replace("repos/", ""))) console.log(repos.get(target.replace("repos/", "")));
else { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
`;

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

type State = { plans: Row[]; allowed: string[]; teams?: Row[] };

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
  w.replies["teams.list"] = () => listOf(state.teams ?? TEAMS);
  w.replies["setting_plans.list"] = () => listOf(state.plans);
  w.replies["github_installations.list"] = () => listOf([{ installation_id: 1001, team_id: LAB, account: "acme-user", state: "active", repositories: state.allowed, private_repositories: state.allowed, readers: null }]);
  w.replies["setting_plans.apply"] = (item: Row) => {
    state.plans = state.plans.map((plan) => ({ ...plan, changes: (plan["changes"] as Row[]).map((one) => ({ ...one, change: item["change"], names: { team: "acme-lab", project: null, machine: null }, state: "applied" })) }));
    return { ok: true, item: { plan_id: item["plan_id"], index: item["index"], project_id: id("prj", "a103") } };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1`);
  await expect(page.locator(".nd-local-session")).toBeVisible({ timeout: 15_000 });
  return w;
}

const card = (page: Page) => page.locator('[data-part="setting-plans"]');
const applied = (w: LocalWorld) => w.calls.filter(({ name }) => name === "setting_plans.apply").map(({ item }) => item);

for (const [width, viewport] of [["PC", { width: 1280, height: 800 }], ["スマートフォン", { width: 390, height: 844 }]] as const) {
  test.describe(width, () => {
    test.use({ viewport });

    test("private のリポジトリができ、カードでチームを選んで 1 回押すとプロジェクトができる。確定するまでプロジェクトは作らない", async ({ page }) => {
      // nd ランタイムの子プロセスを何度も起こすので、既定の 30 秒より長く待つ
      test.setTimeout(90_000);
      const dir = await mkdtemp(join(tmpdir(), "nd-onboarding-e2e-"));
      const state: State = { plans: [], allowed: [REPOSITORY] };
      const rig: RuntimeRig = await createRuntimeRig({
        sessions: [SESSION],
        answer: async (route, body) => {
          if (route !== "setting_plans/create") return null;
          state.plans = [planRow(settingPlanRequest.parse(body).changes)];
          return { result: { result: "planned", plan_id: PLAN } };
        },
      });
      try {
        await writeFile(join(dir, "repos"), "acme-user/my-game true\n");
        await writeFile(join(dir, "gh"), FAKE_GH(dir), { mode: 0o755 });
        const file = join(dir, "requirements.md");
        const onboarding = async (...args: string[]) => {
          const { code, out, err } = await rig.runInSession(SESSION, ["onboarding", ...args], "", { PATH: `${dir}:${process.env["PATH"]}` });
          expect({ code, err }).toEqual({ code: 0, err: "" });
          return JSON.parse(out) as unknown;
        };
        await rig.start();
        const w = await open(page, state);
        await onboarding("start", dir, "browser-game");
        expect(await onboarding("repository", file)).toEqual({ state: "undecided", options: [REPOSITORY, "あとで作る"] });
        expect(await onboarding("repository", file, "acme-user/my-game")).toEqual({ state: "created", repository: REPOSITORY });
        // もう一度打っても、2 つ目は作らない
        expect(await onboarding("repository", file, "acme-user/my-game")).toEqual({ state: "created", repository: REPOSITORY });
        expect(await readFile(join(dir, "repos"), "utf8")).toBe(`acme-user/my-game true\n${REPOSITORY} true\n`);

        expect(await rig.runSettings(SESSION, "plan", { changes: [PLANNED] })).toMatchObject({ code: 0, err: "" });
        // カードは 5 秒ごとに読み直す
        await expect(card(page)).toContainText(REPOSITORY, { timeout: 15_000 });
        await expect(card(page).getByRole("button", { name: "確定する（0 件）" })).toBeDisabled();
        await card(page).getByLabel("プロジェクトを割り当てるチーム").selectOption({ label: "acme-lab" });
        await expect(card(page).locator('[data-part="plan-github"]')).toHaveCount(0);
        expect(applied(w)).toEqual([]);
        await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
        await expect(card(page)).toContainText("設定を変更しました");
        expect(applied(w)).toEqual([expect.objectContaining({ plan_id: PLAN, index: 0, change: { ...PLANNED, team_id: LAB } })]);
      } finally {
        await rig.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("リポジトリを作れていないか GitHub App から見えなければ、GitHub で作るボタンと接続のボタンが出て、横にはみ出さない", async ({ page }) => {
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
  });
}

test("AI の案に書いてあるチームは使わず、持ち主のチームが 1 人だけのチームのほかに 1 つなら、それを選んで出す", async ({ page }) => {
  const teams = [TEAMS[1]!, { team_id: SOLO, name: "acme-home", my_role: "owner", solo: true }, { team_id: TEAM, name: "acme", my_role: "member" }];
  const w = await open(page, { plans: [planRow([{ ...PLANNED, team_id: SOLO }])], allowed: [REPOSITORY], teams });
  await expect(card(page).getByLabel("プロジェクトを割り当てるチーム")).toHaveValue(LAB);
  await card(page).getByRole("button", { name: "確定する（1 件）" }).click();
  await expect(card(page)).toContainText("設定を変更しました");
  expect(applied(w)).toEqual([expect.objectContaining({ change: { ...PLANNED, team_id: LAB } })]);
});
