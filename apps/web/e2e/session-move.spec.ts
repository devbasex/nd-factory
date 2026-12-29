import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { serveEditorRelay } from "./support/editor-relay.ts";
import { type LocalWorld, listOf, machineRow, newWorld, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 停止中のセッションを別の PC で再開する（#2250。docs/nd-factory/session-move.md の「フロント」）。フロントは指示を送るだけPC が進めた結果は、一覧の行を差し替えて表す。
// 見るのは PC を選んで移す流れと配置、中継（WebSocket と暗号）での受け取りだけで、URL の移り先・知らせの残り方・引継ぎ文書からの開始・元の PC の片付けは単体テスト（session-app・session-move-view）が見る

type Row = Record<string, unknown>;
const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const OFFICE = id("mch", "e201");
const HOME = id("mch", "e202");
const TRIP = id("mch", "e203");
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
const notices = (page: Page): Locator => page.locator(".nd-local-head");
const picker = (page: Page) => page.locator('[data-part="move-pick"]:visible');
const select = (page: Page) => picker(page).getByRole("combobox", { name: "再開する PC" });
const resume = (page: Page) => page.locator('[data-control="resume"]:visible');
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function openTalk(page: Page, prepare: (world: LocalWorld) => void = () => {}): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "stopped", session_id: "claude-1" }) });
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "session_move", on: true }] } },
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
  expect(pick!.x).toBeGreaterThanOrEqual(button!.x + button!.width);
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

  become(world, container({ moving_to: HOME }), target({ state: "resuming", step: "carry", moved_from: OFFICE }));
  await receive(page);
  await expect(stages.locator('[aria-current="step"]')).toContainText("セッションのファイルを戻しています", { timeout: 10_000 });
  // 会話を起こしてよいと API が確かめた後は、取りやめられない
  become(world, container({ state: "moved", moved_to: HOME }), target({ state: "resuming", step: "claude", moved_from: OFFICE }));
  await receive(page);
  await expect(stages.locator('[aria-current="step"]')).toContainText("会話を起動しています", { timeout: 10_000 });
  await expect(stages.getByRole("button", { name: "キャンセル" })).toHaveCount(0);

  become(world, container({ state: "moved", moved_to: HOME }), target({ state: "running", moved_from: OFFICE }));
  await receive(page);
  const done = notices(page).locator('[data-part="move-done"]');
  await expect(done).toContainText("家の Mac mini に移りました", { timeout: 10_000 });
  await expect(done.getByRole("link", { name: "再開した PC の会話を開く" })).toHaveAttribute("href", new RegExp(`/m/${HOME}/c/${SES}/`));
  await expect(resume(page)).toHaveCount(0);
});

// 家の Mac mini へ移った後の会話。元の PC の行は移動済みになる
const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const EDITOR = id("edt", "ed94");
const COPIED_AT = "2026-01-02T09:42:00.000Z";
const LEFT = [
  { path: "web/.env.local", bytes: 812, reason: "ignored" as const },
  { path: "web/tmp/dump.sql", bytes: 180 * 1024 ** 2, reason: "file_limit" as const },
  { path: "web/old.jsonl", bytes: 1536, reason: "part_limit" as const },
];
async function openArrived(page: Page): Promise<LocalWorld> {
  const world = newWorld({ machine: home(), session: sessionRow({ machine_id: HOME, container_id: SES, place: { name: "web" }, session_id: "claude-1" }) });
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "session_move", on: true }] } },
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "users.get": { ok: true, item: SELF },
    "session_editors.open": { ok: true, item: { editor_id: EDITOR, session_id: SES, relay_url: RELAY_URL, ticket: "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke", ticket_expires_at: "2099-01-01T00:00:00.000Z" } },
    "session_editors.close": { ok: true, item: { editor_id: EDITOR } },
  };
  own(world, office(), home());
  become(world, container({ machine_id: OFFICE, state: "moved", moved_to: HOME, carry: undefined }), target({ state: "running", moved_from: OFFICE, carried: { created_at: COPIED_AT, omitted: 3, receiving: false } }));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await serveEditorRelay(page, RELAY_URL, {}, () => ({ ok: true, omitted: LEFT }));
  await signIn(page, `/m/${HOME}/c/${SES}/sessions/claude-1`);
  await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  return world;
}

test("再開した後は、引き継がなかったものの名前・大きさ・理由を、開いたときだけ PC から中継で受け取る", async ({ page }) => {
  const world = await openArrived(page);
  const note = notices(page).locator('[data-part="move-arrived"]');
  await expect(note.locator("summary")).toHaveText("家の Mac mini で再開しました ・ 引き継がなかったもの 3 件", { timeout: 10_000 });
  // 開くまでは、PC につながない
  expect(world.calls.filter((c) => c.name.startsWith("session_editors."))).toEqual([]);
  await note.locator("summary").click();
  const rows = note.getByRole("list", { name: "引き継がなかったもの 3 件" }).getByRole("listitem");
  await expect(rows).toHaveCount(3, { timeout: 10_000 });
  await expect(rows.nth(0)).toContainText(/web\/\.env\.local\s+812.*\.gitignore の対象です/);
  await expect(rows.nth(1)).toContainText(/web\/tmp\/dump\.sql\s+180 MB.*1 ファイルの上限/);
  await expect(rows.nth(2)).toContainText(/1\.5 KB.*コピー全体の大きさの上限/);
  // 受け取ったら接続を閉じ、名前を API へ送らない
  await expect.poll(() => world.calls.filter((c) => c.name === "session_editors.close").map((c) => c.item)).toEqual([{ machine_id: HOME, session_id: SES, editor_id: EDITOR }]);
  expect(JSON.stringify(world.calls)).not.toContain(".env.local");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="move-arrived"]').analyze()).violations).toEqual([]);
});
