import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { type LocalWorld, listOf, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 停止中のセッションを別の PC で再開する（#2250。docs/nd-factory/session-move.md の「フロント」）。フロントは指示を送るだけで、PC が進めた結果は、一覧の行を差し替えて表す

type Row = Record<string, unknown>;
const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const OFFICE = id("mch", "e201");
const HOME = id("mch", "e202");
const TRIP = id("mch", "e203");
// 自分の一覧に無い PC（ほかの人の PC）
const OTHERS = id("mch", "e2ff");
const SES = id("ses", "e410");
const TEAM = id("team", "a001");
const PROJECT = id("prj", "a101");
const TALK = `/m/${OFFICE}/c/${SES}/sessions/claude-1`;
const CARRY = { expires_at: "2099-01-05T09:42:00.000Z", recipients: [HOME, TRIP], omitted: 3 };

let rewritten = 0;
const container = (over: Row = {}): Row => ({
  machine_id: OFFICE,
  session_id: SES,
  project_id: PROJECT,
  repository: "acme/web",
  branch: null,
  state: "stopped",
  step: null,
  problem: null,
  unsaved: null,
  name: null,
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: null,
  carry: CARRY,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: new Date(Date.now() + (rewritten += 1)).toISOString(),
  ...over,
});
const target = (over: Row): Row => container({ machine_id: HOME, carry: undefined, ...over });
const become = (world: LocalWorld, ...rows: Row[]) => {
  world.replies["session_containers.list"] = listOf(rows);
};
const office = (over: Row = {}) => machineRow({ machine_id: OFFICE, name: "会社の MacBook", session_move: true, ...over });
const home = (over: Row = {}) => machineRow({ machine_id: HOME, name: "家の Mac mini", session_move: true, ...over });
const own = (world: LocalWorld, ...machines: Row[]) => {
  world.replies["machines.list"] = listOf(machines);
};
const sent = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === `session_containers.${name}`).map((c) => c.item);
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 640;
// 進みと理由は、スマートフォンの幅では入力欄の上に、ほかの幅では見出しに出す
const notices = (page: Page): Locator => page.locator(isPhone(page) ? '[data-part="dock-restart"]' : ".nd-local-head");
const picker = (page: Page) => page.locator('[data-part="move-pick"]:visible');
const select = (page: Page) => picker(page).getByRole("combobox", { name: "再開する PC" });
const resume = (page: Page) => page.locator('[data-control="resume"]:visible');
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function openTalk(page: Page, prepare: (world: LocalWorld) => void = () => {}, isOn = true): Promise<LocalWorld> {
  // スマートフォンの枠は、Issue の受け入れ条件の 390 px にする
  if (isPhone(page)) await page.setViewportSize({ width: 390, height: 780 });
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "stopped", session_id: "claude-1" }) });
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "session_move", on: isOn }] } },
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "ndf_auths.get": ({ machine_id }: Row) => ({ ok: true, item: { machine_id, statuses: machine_id === TRIP ? [] : ["claude", "github"].map((kind) => ({ kind, name: null, state: "ready", ndf_state: "ok", checked_at: new Date().toISOString() })), reported_at: new Date().toISOString(), unused: [], running_sessions: 0, logins: [] } }),
    "session_containers.resume": { ok: true, item: { session_id: SES, state: "resuming" } },
    "session_containers.stop": { ok: true, item: { session_id: SES, state: "stopped" } },
  };
  own(world, office(), home());
  become(world, container());
  prepare(world);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, TALK);
  await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(`${TALK}$`));
  return world;
}

test("「再開」の横で PC を選んで押すと、確認を出さずに段階を出し、移った後は移した先を開ける", async ({ page }) => {
  const world = await openTalk(page);
  // 初めは元の PC を選び、コピーを開ける PC と期限を出す
  await expect(select(page)).toHaveValue(OFFICE);
  // 作り物のコピーは TRIP も宛先に持つ。所有PC の一覧に無い PC は、ID も出さない
  await expect(picker(page).locator('[data-part="move-ready"]')).toContainText("別の PC（家の Mac mini）でも再開できます");
  await expect(select(page).locator(`option[value="${HOME}"]`)).toBeEnabled();
  await select(page).selectOption(HOME);
  await expect(picker(page).locator('[data-part="move-carries"]')).toContainText("引き継がないものが 3 件");
  const [button, pick] = [await resume(page).boundingBox(), await select(page).boundingBox()];
  // 幅が足りなくても、「再開」の文字を折り返さない
  expect(button!.width).toBeGreaterThan(button!.height);
  if (isPhone(page)) {
    // 「再開」の下に、幅いっぱいで置く
    expect(pick!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
    expect(pick!.width).toBeGreaterThan(300);
  } else expect(pick!.x).toBeGreaterThanOrEqual(button!.x + button!.width);
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="move-pick"]').analyze()).violations).toEqual([]);

  become(world, container({ moving_to: HOME }), target({ state: "resuming", step: "image", moved_from: OFFICE }));
  await resume(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const stages = notices(page).locator('[data-part="move-stages"]');
  await expect(stages).toHaveAttribute("data-stage", "receive");
  await expect(stages).toContainText("家の Mac mini で再開しています");
  expect(sent(world, "resume")).toEqual([{ machine_id: OFFICE, session_id: SES, to_machine_id: HOME }]);
  // 移している間は、「再開」も PC の選択も出さない
  await expect(resume(page)).toHaveCount(0);
  await expect(picker(page)).toHaveCount(0);
  await expect(stages.getByRole("button", { name: "キャンセル" })).toBeInViewport();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  become(world, container({ moving_to: HOME }), target({ state: "resuming", step: "repository", moved_from: OFFICE }));
  await expect(stages.locator('[aria-current="step"]')).toContainText("作業場所を戻しています", { timeout: 10_000 });
  // 会話を起こしてよいと API が確かめた後は、取りやめられない
  become(world, container({ state: "moved", moved_to: HOME }), target({ state: "resuming", step: "claude", moved_from: OFFICE }));
  await expect(stages.locator('[aria-current="step"]')).toContainText("会話を起動しています", { timeout: 10_000 });
  await expect(stages.getByRole("button", { name: "キャンセル" })).toHaveCount(0);

  become(world, container({ state: "moved", moved_to: HOME }), target({ state: "running", moved_from: OFFICE }));
  const done = notices(page).locator('[data-part="move-done"]');
  await expect(done).toContainText("家の Mac mini に移りました", { timeout: 10_000 });
  await expect(done.getByRole("link", { name: "再開した PC の会話を開く" })).toHaveAttribute("href", new RegExp(`/m/${HOME}/c/${SES}/`));
  await expect(resume(page)).toHaveCount(0);
});

test("移している途中に「キャンセル」を押すと、確認を出さずに停止中へ戻り、元の PC で再開できる", async ({ page }) => {
  const world = await openTalk(page, (w) => become(w, container({ moving_to: HOME }), target({ state: "resuming", step: "container", moved_from: OFFICE })));
  const cancel = notices(page).getByRole("button", { name: "キャンセル" });
  await expect(cancel).toBeVisible({ timeout: 10_000 });
  become(world, container(), target({ state: "moved", moved_to: OFFICE }));
  await cancel.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(resume(page)).toBeEnabled({ timeout: 10_000 });
  expect(sent(world, "stop")).toEqual([{ machine_id: OFFICE, session_id: SES }]);
  await expect(notices(page).locator('[data-part="move-stages"]')).toHaveCount(0);
  await expect(select(page)).toHaveValue(OFFICE);
});

test("失敗したら理由を出し、「もう一度試す」は同じ PC へ、「元の PC で再開する」は元の PC へ、確認を出さずに送る", async ({ page }) => {
  const problem = { code: "repo_not_writable", text: "" };
  const fail = (w: LocalWorld) => become(w, container({ problem }), target({ state: "moved", moved_to: OFFICE, step: "access", problem }));
  const world = await openTalk(page, fail);
  const failed = notices(page).locator('[data-part="move-failed"]');
  await expect(failed).toContainText("家の Mac mini で再開できませんでした", { timeout: 10_000 });
  await expect(failed).toHaveAttribute("data-code", "repo_not_writable");
  await expect(failed).toContainText("元の PC の作業はそのまま残っています");
  // 同じ理由を 2 か所に出さない
  await expect(page.locator('[data-part="control-problem"]')).toHaveCount(0);
  const retry = failed.getByRole("button", { name: "もう一度試す" });
  await expect(retry).toBeEnabled({ timeout: 10_000 });
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await retry.click();
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: OFFICE, session_id: SES, to_machine_id: HOME }]);
  await failed.getByRole("button", { name: "元の PC で再開する" }).click();
  await expect.poll(() => sent(world, "resume").at(-1)).toEqual({ machine_id: OFFICE, session_id: SES });
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("元の PC が切れていれば、使える別の PC を選んでおき、押すとその PC で再開する", async ({ page }) => {
  const world = await openTalk(page, (w) => own(w, office({ state: "offline" }), home()));
  await expect(select(page)).toHaveValue(HOME, { timeout: 10_000 });
  await expect(select(page).locator(`option[value="${OFFICE}"]`)).toHaveText("会社の MacBook（元の PC） ・ オフライン");
  await expect(resume(page)).toBeEnabled();
  await resume(page).click();
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: OFFICE, session_id: SES, to_machine_id: HOME }]);
});

test("使えない PC は理由を添えて選べず、直すページへ移れる。ほかの人の PC は、選択肢にも文にも出ない", async ({ page }) => {
  await openTalk(page, (w) => {
    own(w, office(), home({ session_move: false }), machineRow({ machine_id: TRIP, name: "出張用の ThinkPad", session_move: true }));
    // ほかの人の PC の行は API が返さない（API のテスト）。セッションの行に紛れても、選択肢は自分の所有PC からだけ作る
    become(w, container(), container({ machine_id: OTHERS, state: "moved", carry: undefined }));
  });
  const options = select(page).locator("option");
  await expect(options.filter({ hasText: "ThinkPad" })).toContainText("必須の NDF の認証", { timeout: 10_000 });
  expect(Object.fromEntries(await options.evaluateAll((all) => all.map((o) => [(o as HTMLOptionElement).value, (o as HTMLOptionElement).disabled])))).toEqual({ [OFFICE]: false, [TRIP]: true, [HOME]: true });
  await expect(options.filter({ hasText: "家の Mac mini" })).toContainText("nd ランタイムが古く");
  await expect(page.getByText(OTHERS)).toHaveCount(0);
  await expect(picker(page).getByRole("link", { name: "出張用の ThinkPad を認証する" })).toHaveAttribute("href", new RegExp(`machine=${TRIP}&item=auth`));
  await expect(picker(page).getByRole("link", { name: "家の Mac mini の nd ランタイムを更新する" })).toHaveAttribute("href", new RegExp(`machine=${HOME}&item=environment`));
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("所有PC が 1 台なら PC の選択を出さず、「再開」は今と同じに送る", async ({ page }) => {
  const world = await openTalk(page, (w) => own(w, office()));
  await expect(resume(page)).toBeEnabled();
  await expect(page.locator('[data-part="move-pick"]')).toHaveCount(0);
  await resume(page).click();
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: OFFICE, session_id: SES }]);
});

test("フィーチャートグルが Off の間は、何も出さず、ほかの PC の認証も読まず、「再開」は今と同じに送る", async ({ page }) => {
  const world = await openTalk(page, () => {}, false);
  await expect.poll(() => world.calls.some((c) => c.name === "feature_flags.get")).toBe(true);
  await expect(resume(page)).toBeEnabled();
  await expect(page.locator('[data-part^="move-"]')).toHaveCount(0);
  await resume(page).click();
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: OFFICE, session_id: SES }]);
  expect(world.calls.filter((c) => c.name === "ndf_auths.get" && c.item["machine_id"] === HOME)).toEqual([]);
});

test("英語でも、PC の選択・段階・取りやめを出す", async ({ page }) => {
  const world = await openTalk(page, (w) => {
    w.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
  });
  const pick = picker(page).getByRole("combobox", { name: "Resume on" });
  await expect(pick.locator(`option[value="${HOME}"]`)).toBeEnabled({ timeout: 10_000 });
  become(world, container({ moving_to: HOME }), target({ state: "resuming", step: "image", moved_from: OFFICE }));
  await expect(notices(page).locator('[data-part="move-stages"]')).toContainText("Receiving the copy", { timeout: 10_000 });
  await expect(notices(page).getByRole("button", { name: "Cancel" })).toBeVisible();
});
