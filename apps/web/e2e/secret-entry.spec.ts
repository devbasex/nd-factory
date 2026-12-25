import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { placesOf } from "./support/secret-eye.ts";
import { answerSecrets } from "./support/secrets-world.ts";

// ミッションのセッションの会話の末尾に出る、シークレットの入力のカード（#2184。docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」）。
// 会話の中で登録でき、値が secrets.create のほかのどこにも残らないことを確かめる。値は作り物

type Row = Record<string, unknown>;

const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const PLAN = id("spl", "f601");
const URL_OF = `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1`;
const VALUE = "example-secret-value-2184";
const NPM = { kind: "secret_entry", place: { holder: "user", project_ids: [] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm", description: "非公開のパッケージの取得" };

type Options = { on?: boolean; changes?: Row[] };

async function open(page: Page, { on = true, changes = [NPM] }: Options = {}): Promise<LocalWorld> {
  const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
  answerSecrets(w);
  w.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "mission_scenarios", on }] } };
  w.replies["session_containers.list"] = listOf([
    {
      machine_id: MACHINE,
      session_id: SESSION,
      project_id: id("prj", "a102"),
      repository: "acme/ndf-home",
      branch: `mission/${SESSION}`,
      name: "シークレットの登録",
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
  let rows: Row[] = changes.map((change) => ({ change, before: {}, names: { team: null, project: null, machine: null }, state: "open" }));
  w.replies["setting_plans.list"] = () => listOf([{ plan_id: PLAN, machine_id: MACHINE, session_id: SESSION, direct: false, changes: rows, created_at: "2026-01-02T23:59:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }]);
  w.replies["setting_plans.apply"] = (item: Row) => {
    const { secret_id, ...change } = item["change"] as Row;
    rows = rows.map((row, index) => (index === item["index"] ? { ...row, change, state: "applied" } : row));
    return { ok: true, item: { plan_id: PLAN, index: item["index"], secret_id } };
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, w);
  await signIn(page, URL_OF);
  await expect(page.locator(".nd-local-session")).toBeVisible({ timeout: 15_000 });
  return w;
}

const card = (page: Page) => page.locator('[data-part="secret-entry"]');
const WRITES = ["secrets.create", "secrets.update", "setting_plans.apply"];
const writesOf = (w: LocalWorld) => w.calls.filter(({ name }) => WRITES.includes(name));
const register = (page: Page) => card(page).getByRole("button", { name: "登録", exact: true });

test("会話の中で、値を入れて登録できる。値は secrets.create だけが運び、書いている間も、移って戻った後も、登録した後も端末に残らない", async ({ page }) => {
  const w = await open(page);
  const field = card(page).getByLabel("アクセストークン", { exact: true });
  await expect(field).toHaveAttribute("type", "password");
  await expect(register(page)).toBeDisabled();
  expect(writesOf(w)).toEqual([]);

  await card(page).getByLabel("名前", { exact: true }).fill("ACME_NPM_TOKEN");
  await field.fill(VALUE);
  expect(await placesOf(page, VALUE)).toEqual([]);
  await page.reload();
  await expect(card(page).getByLabel("名前", { exact: true })).toHaveValue("ACME_NPM_TOKEN", { timeout: 15_000 });
  await expect(field).toHaveValue("");

  await field.fill(VALUE);
  await register(page).click();
  await expect(card(page)).toContainText("ACME_NPM_TOKEN");
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(1);
  await expect(card(page).getByRole("textbox")).toHaveCount(0);
  const [created, applied, ...rest] = writesOf(w);
  expect(rest).toEqual([]);
  expect(created).toMatchObject({ name: "secrets.create", item: { name: "ACME_NPM_TOKEN", holder: "user", tool: "npm", value: VALUE } });
  expect(applied).toMatchObject({ name: "setting_plans.apply", item: { plan_id: PLAN, index: 0, change: { ...NPM, name: "ACME_NPM_TOKEN", secret_id: expect.stringMatching(/^sec_/) } } });
  expect(JSON.stringify(w.calls.filter((call) => call !== created))).not.toContain(VALUE);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

test("登録を断られたら、値の欄が空になって理由が出る。値は端末に残らず、案は確定しない", async ({ page }) => {
  const w = await open(page);
  Object.defineProperty(w.replies, "secrets.create", { value: { ok: false, status: 400, reason: "cloud_key_not_allowed" } });
  const field = card(page).getByLabel("アクセストークン", { exact: true });
  await field.fill(VALUE);
  await register(page).click();
  await expect(card(page).getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue("");
  expect(writesOf(w).map(({ name }) => name)).toEqual(["secrets.create"]);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

test("トグル mission_scenarios が Off なら、案があってもカードを出さない", async ({ page }) => {
  const w = await open(page, { on: false });
  // 案は 5 秒ごとに読み直す
  await expect.poll(() => w.calls.filter(({ name }) => name === "setting_plans.list").length, { timeout: 15_000 }).toBeGreaterThan(1);
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator(".nd-local-session")).not.toContainText("NPM_TOKEN");
});

test("値が 3 つのツールのカードが、どの幅でもはみ出さず、文字の対比を満たす", async ({ page }) => {
  const slack = (name: string) => ({ ...NPM, tool: "slack", name });
  await open(page, { changes: [slack("SLACK_BOT_TOKEN"), slack("SLACK_CHANNEL_ID"), slack("SLACK_TEAM_ID")] });
  await expect(card(page).locator("[data-entry]")).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (page.viewportSize()!.width === 360) expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-entry"]').analyze()).violations).toEqual([]);
});
