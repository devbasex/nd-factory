import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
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
const PROJECT = id("prj", "a102");
const PROJECT_SESSION = id("ses", "e422");
const NPM = { kind: "secret_entry", place: { holder: "user", project_ids: [] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm", description: "非公開のパッケージの取得" };

/** result を渡すと、確認できる PC でプロジェクトのセッションが動き、確認がその結果になる。afterAsked なら、会話へ文を送るまで AI の案が無い */
type Options = { on?: boolean; changes?: Row[]; result?: string; afterAsked?: boolean; groups?: Row[] };

const checkOf = ({ project_id, secret_id }: Row, result: string | null): Row => ({
  check_id: id("sck", "eb01"),
  project_id,
  secret_id,
  name: "NPM_TOKEN",
  state: result === null ? "handed" : "done",
  session: { machine_id: MACHINE, session_id: PROJECT_SESSION },
  result,
  created_at: "2026-01-03T00:01:00.000Z",
  updated_at: "2026-01-03T00:01:00.000Z",
});

async function open(page: Page, { on = true, changes = [NPM], result, afterAsked = false, groups }: Options = {}): Promise<LocalWorld> {
  const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
  answerSecrets(w);
  w.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "mission_scenarios", on }, { name: "account_groups", on: groups !== undefined }] } };
  if (groups !== undefined) w.replies["account_groups.list"] = listOf(groups);
  const talk: Row = {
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
  };
  w.replies["session_containers.list"] = listOf(result === undefined ? [talk] : [talk, { ...talk, session_id: PROJECT_SESSION, project_id: PROJECT, repository: "acme/web", branch: "main", name: "ログインの改善", consultation: null }]);
  if (result !== undefined) {
    w.machine["secret_check"] = true;
    w.replies["session_secrets.give"] = { ok: true, item: { session_id: PROJECT_SESSION, state: "running" } };
    w.replies["secret_checks.create"] = (item: Row) => ({ ok: true, item: checkOf(item, null) });
    // 1 回目の読み出しでは確認の途中、次からは結果を返す
    let reads = 0;
    w.replies["secret_checks.list"] = () => listOf(w.calls.filter(({ name }) => name === "secret_checks.create").map(({ item }) => checkOf(item as Row, reads++ === 0 ? null : result)));
  }
  let rows: Row[] = changes.map((change) => ({ change, before: {}, names: { team: null, project: null, machine: null }, state: "open" }));
  if (afterAsked) w.replies["local_inputs.create"] = { ok: true, item: { input_id: id("inp", "e301"), state: "pending" } };
  const isAsked = () => !afterAsked || w.calls.some(({ name }) => name === "local_inputs.create");
  w.replies["setting_plans.list"] = () => listOf(!isAsked() ? [] : [{ plan_id: PLAN, machine_id: MACHINE, session_id: SESSION, direct: false, changes: rows, created_at: "2026-01-02T23:59:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }]);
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
const SENDS = [...WRITES, "session_secrets.give", "secret_checks.create"];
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

// ミッションシナリオ「シークレットの登録とテスト」（#2187）。AI の返事は作り物で、手順書のとおりに案を出したときの、頼んでから結果までの道を確かめる
const said = (text: string): string => JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:00.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text }] } });
test("「設定を進める」から選ぶと、カードが出て、登録から接続の結果まで会話の中で進む。押すまで登録も確認もせず、値は会話へ送らない", async ({ page }) => {
  const w = await open(page, { changes: [{ ...NPM, place: { holder: "user", project_ids: [PROJECT] } }], result: "connected", afterAsked: true });
  await expect.poll(() => w.calls.some(({ name: called }) => called === "setting_plans.list")).toBe(true);
  await expect(card(page)).toHaveCount(0);

  await page.locator(".nd-head-menu .nd-menu-button").click();
  await page.locator(".nd-head-menu").getByRole("button", { name: "設定を進める", exact: true }).click();
  await page.locator('[data-mission-scenario="register-secret"] > button').click();
  await expect(card(page)).toBeVisible({ timeout: 15_000 });
  expect(w.calls.filter(({ name: called }) => SENDS.includes(called))).toEqual([]);
  await card(page).getByLabel("アクセストークン", { exact: true }).fill(VALUE);
  await card(page).getByRole("button", { name: "登録して接続を確認", exact: true }).click();
  await expect(card(page).locator('[data-part="secret-check"]')).toHaveAttribute("data-result", "connected", { timeout: 15_000 });
  pushLines(w, [said("NPM_TOKEN: 登録済み・接続できた")]);
  await expect(page.locator(".nd-local-session")).toContainText("登録済み・接続できた", { timeout: 15_000 });

  // 結果は、頼んだ会話へ知らせる
  expect(w.calls.find(({ name: called }) => called === "secret_checks.create")?.item).toMatchObject({ project_id: PROJECT, notify: { machine_id: MACHINE, session_id: SESSION } });
  expect(w.calls.filter(({ name: called }) => called === "local_inputs.create").map(({ item }) => (item as Row)["answers"])).toEqual([["/nd-factory:register-secret"]]);
  expect(JSON.stringify(w.calls.filter(({ name: called }) => called !== "secrets.create"))).not.toContain(VALUE);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

test("アカウントグループが 2 つ以上の人は、選ぶまで登録できず、選んだグループに入る", async ({ page }) => {
  const B = { account_group: id("acg", "fa01"), name: "取引先 B" };
  const w = await open(page, { groups: [{ account_group: "default", name: "default" }, B] });
  await card(page).getByLabel("アクセストークン", { exact: true }).fill(VALUE);
  const register = card(page).getByRole("button", { name: "登録", exact: true });
  await expect(register).toBeDisabled();
  await card(page).getByLabel("アカウントグループ", { exact: true }).selectOption({ label: B.name });
  await register.click();
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(1);
  expect(w.calls.find(({ name: called }) => called === "secrets.create")?.item).toMatchObject({ holder: "user", account_group: B.account_group });
  // 案の確定には、選んだグループを送らない
  expect(w.calls.find(({ name: called }) => called === "setting_plans.apply")?.item).not.toHaveProperty("change.account_group");
});

test("アカウントグループが 1 つだけの人のカードには、「グループ」の語も欄も出ない", async ({ page }) => {
  const w = await open(page, { groups: [{ account_group: "default", name: "default" }] });
  await card(page).getByLabel("アクセストークン", { exact: true }).fill(VALUE);
  await expect(card(page)).not.toContainText("グループ");
  await card(page).getByRole("button", { name: "登録", exact: true }).click();
  await expect(card(page).locator('[data-state="applied"]')).toHaveCount(1);
  expect(w.calls.find(({ name: called }) => called === "secrets.create")?.item).not.toHaveProperty("account_group");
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
