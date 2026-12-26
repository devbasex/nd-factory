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
type Options = { on?: boolean; changes?: Row[]; result?: string; afterAsked?: boolean };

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

async function open(page: Page, { on = true, changes = [NPM], result, afterAsked = false }: Options = {}): Promise<LocalWorld> {
  const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
  answerSecrets(w);
  w.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "mission_scenarios", on }] } };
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
const ASKS: ReadonlyArray<[string, string, (page: Page) => Promise<void>]> = [
  ["会話の文で頼む", "npm のトークンを登録したい", async (page) => {
    await page.locator(".nd-composer textarea").fill("npm のトークンを登録したい");
    await page.locator(".nd-composer").getByRole("button", { name: "送る", exact: true }).click();
  }],
  ["「設定を進める」から選ぶ", "/nd-factory:register-secret", async (page) => {
    await page.locator(".nd-head-menu .nd-menu-button").click();
    await page.locator(".nd-head-menu").getByRole("button", { name: "設定を進める", exact: true }).click();
    await page.getByRole("dialog", { name: "設定を進める" }).getByRole("button", { name: "シークレットの登録とテスト" }).click();
  }],
];
for (const [name, text, ask] of ASKS) {
  test(`${name}と、カードが出て、登録から接続の結果まで会話の中で進む。押すまで登録も確認もせず、値は会話へ送らない`, async ({ page }) => {
    const w = await open(page, { changes: [{ ...NPM, place: { holder: "user", project_ids: [PROJECT] } }], result: "connected", afterAsked: true });
    await expect.poll(() => w.calls.some(({ name: called }) => called === "setting_plans.list")).toBe(true);
    await expect(card(page)).toHaveCount(0);

    await ask(page);
    await expect(card(page)).toBeVisible({ timeout: 15_000 });
    expect(w.calls.filter(({ name: called }) => SENDS.includes(called))).toEqual([]);
    await card(page).getByLabel("アクセストークン", { exact: true }).fill(VALUE);
    await card(page).getByRole("button", { name: "登録して接続を確認", exact: true }).click();
    await expect(card(page).locator('[data-part="secret-check"]')).toHaveAttribute("data-result", "connected", { timeout: 15_000 });
    pushLines(w, [said("NPM_TOKEN: 登録済み・接続できた")]);
    await expect(page.locator(".nd-local-session")).toContainText("登録済み・接続できた", { timeout: 15_000 });

    // 結果は、頼んだ会話へ知らせる
    expect(w.calls.find(({ name: called }) => called === "secret_checks.create")?.item).toMatchObject({ project_id: PROJECT, notify: { machine_id: MACHINE, session_id: SESSION } });
    expect(w.calls.filter(({ name: called }) => called === "local_inputs.create").map(({ item }) => (item as Row)["answers"])).toEqual([[text]]);
    expect(JSON.stringify(w.calls.filter(({ name: called }) => called !== "secrets.create"))).not.toContain(VALUE);
    expect(await placesOf(page, VALUE)).toEqual([]);
  });
}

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

test("登録に続けて接続を確認し、値が違えば入れ直せる。値は端末に残らず、どの幅でもはみ出さない", async ({ page }) => {
  const w = await open(page, { changes: [{ ...NPM, place: { holder: "user", project_ids: [PROJECT] } }], result: "wrong_value" });
  const field = card(page).getByLabel("アクセストークン", { exact: true });
  const checkButton = card(page).getByRole("button", { name: "登録して接続を確認", exact: true });
  await expect(card(page)).toContainText("動いているセッション「ログインの改善」に渡し");
  await field.fill(VALUE);
  expect(w.calls.filter(({ name }) => SENDS.includes(name))).toEqual([]);
  await checkButton.click();

  const result = card(page).locator('[data-part="secret-check"]');
  await expect(result).toHaveAttribute("data-result", "wrong_value", { timeout: 15_000 });
  expect(w.calls.filter(({ name }) => SENDS.includes(name)).map(({ name }) => name)).toEqual(["secrets.create", "setting_plans.apply", "session_secrets.give", "secret_checks.create"]);
  expect(await placesOf(page, VALUE)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (page.viewportSize()!.width === 360) expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-entry"]').analyze()).violations).toEqual([]);

  await result.getByRole("button", { name: "値を入力し直す" }).click();
  await expect(field).toHaveValue("");
  await field.fill(VALUE);
  await checkButton.click();
  await expect.poll(() => w.calls.filter(({ name }) => SENDS.includes(name)).slice(4).map(({ name }) => name)).toEqual(["secrets.update", "session_secrets.give", "secret_checks.create"]);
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
