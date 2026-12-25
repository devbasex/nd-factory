import type { CarryListReply } from "@nd-factory/contracts/session-carry";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { serveEditorRelay } from "./support/editor-relay.ts";
import { humanLine, type LocalWorld, listOf, machineRow, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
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

  become(world, container({ moving_to: HOME }), target({ state: "resuming", step: "carry", moved_from: OFFICE }));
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
  const problem = { code: "carry_invalid", text: "" };
  const fail = (w: LocalWorld) => become(w, container({ problem }), target({ state: "moved", moved_to: OFFICE, step: "carry", problem }));
  const world = await openTalk(page, fail);
  const failed = notices(page).locator('[data-part="move-failed"]');
  await expect(failed).toContainText("家の Mac mini で再開できませんでした", { timeout: 10_000 });
  await expect(failed).toHaveAttribute("data-code", "carry_invalid");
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

// 家の Mac mini へ移った後の会話。元の PC の行は移動済みになる
const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const EDITOR = id("edt", "ed94");
const COPIED_AT = "2026-01-02T09:42:00.000Z";
const LEFT = [
  { path: "web/.env.local", bytes: 812, reason: "ignored" as const },
  { path: "web/tmp/dump.sql", bytes: 180 * 1024 ** 2, reason: "file_limit" as const },
  { path: "web/old.jsonl", bytes: 1536, reason: "part_limit" as const },
];
const arrive = (world: LocalWorld, carried: Row = {}) => become(world, container({ machine_id: OFFICE, state: "moved", moved_to: HOME, carry: undefined }), target({ state: "running", moved_from: OFFICE, carried: { created_at: COPIED_AT, omitted: 3, receiving: false, ...carried } }));
async function openArrived(page: Page, { on = true, carried = {}, homeState = "online", locale = "ja", path = `/m/${HOME}/c/${SES}/sessions/claude-1`, prepare = () => {}, reply }: { on?: boolean; reply?: () => CarryListReply; carried?: Row; homeState?: string; locale?: string; path?: string; prepare?: (world: LocalWorld) => void } = {}): Promise<{ world: LocalWorld; sockets: string[] }> {
  if (isPhone(page)) await page.setViewportSize({ width: 390, height: 780 });
  const world = newWorld({ machine: home({ state: homeState }), session: sessionRow({ machine_id: HOME, container_id: SES, place: { name: "web" }, session_id: "claude-1" }) });
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "session_move", on }] } },
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "users.get": { ok: true, item: { ...SELF, locale } },
    "session_editors.open": { ok: true, item: { editor_id: EDITOR, session_id: SES, relay_url: RELAY_URL, ticket: "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke", ticket_expires_at: "2099-01-01T00:00:00.000Z" } },
    "session_editors.close": { ok: true, item: { editor_id: EDITOR } },
  };
  own(world, office(), home({ state: homeState }));
  arrive(world, carried);
  prepare(world);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  const sockets: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  // 後の分を受け取り終えるまでは、最初の分の 2 件だけを答える
  await serveEditorRelay(page, RELAY_URL, {}, reply ?? (() => ({ ok: true, omitted: (world.replies["session_containers.list"] as { items: Row[] }).items.some((row) => (row["carried"] as Row | undefined)?.["receiving"] === true) ? LEFT.slice(0, 2) : LEFT })));
  await signIn(page, path);
  // 狭い幅でパネルを開いた URL では、パネルが会話を覆う
  if (path.startsWith("/m/") && !path.includes("panel=")) await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  return { world, sockets };
}
const arrivedNote = (page: Page) => notices(page).locator('[data-part="move-arrived"]');

test("再開した後は、引き継がなかったものの数を 1 行で出し、開くと名前・大きさ・理由を出し、閉じるまで残す", async ({ page }) => {
  const { world } = await openArrived(page);
  const note = arrivedNote(page);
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

  await page.reload();
  await expect(note).toBeVisible({ timeout: 10_000 });
  await note.getByRole("button", { name: "閉じる" }).click();
  await expect(note).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => world.calls.filter((c) => c.name === "feature_flags.get").length).toBeGreaterThan(2);
  await expect(page.locator('[data-part="move-arrived"]')).toHaveCount(0);
});

test("後の分を受け取っている間はそのことだけを添え、受け取り終えたら一覧を受け取り直す", async ({ page }) => {
  const { world } = await openArrived(page, { carried: { omitted: 2, receiving: true } });
  const note = arrivedNote(page);
  await expect(note.locator('[data-part="move-receiving"]')).toHaveText("前の会話ログを受け取っています", { timeout: 10_000 });
  await note.locator("summary").click();
  await expect(note.getByRole("listitem")).toHaveCount(2, { timeout: 10_000 });
  arrive(world);
  await expect(note.locator('[data-part="move-receiving"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(note.getByRole("listitem")).toHaveCount(3, { timeout: 10_000 });
});

test("PC につながらない間は、つなぎに行かず、数だけを出す", async ({ page }) => {
  const { world, sockets } = await openArrived(page, { homeState: "offline" });
  const note = arrivedNote(page);
  await expect(note.locator("summary")).toContainText("引き継がなかったもの 3 件", { timeout: 10_000 });
  await note.locator("summary").click();
  await expect(note.locator('[data-part="move-omitted-state"]')).toHaveText("家の Mac mini がオフラインか応答しないため、名前と理由を表示できません");
  await expect(note.getByRole("listitem")).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "session_editors.open")).toEqual([]);
  expect(sockets.filter((url) => url.startsWith(RELAY_URL))).toEqual([]);
});

test("再開した後も、フィーチャートグルが Off の間は何も出さない", async ({ page }) => {
  const { world } = await openArrived(page, { on: false });
  await expect.poll(() => world.calls.some((c) => c.name === "feature_flags.get") && world.calls.some((c) => c.name === "session_containers.list")).toBe(true);
  await expect(page.locator('[data-control="stop"], .nd-session-menu').first()).toBeAttached();
  await expect(page.locator('[data-part^="move-"]')).toHaveCount(0);
});

test("英語でも、再開した後の知らせと理由を出す", async ({ page }) => {
  await openArrived(page, { locale: "en", carried: { receiving: true, omitted: 2 } });
  const note = arrivedNote(page);
  await expect(note.locator("summary")).toHaveText("Resumed on 家の Mac mini ・ Items not carried over: 2", { timeout: 10_000 });
  await expect(note.locator('[data-part="move-receiving"]')).toHaveText("Receiving earlier conversation logs");
  await note.locator("summary").click();
  await expect(note.getByRole("listitem").first()).toContainText("Matched by .gitignore", { timeout: 10_000 });
});

// 元の PC で 4 つ、移した先で 2 つの発言を書いた会話。会話の ID と会話ログは同じで、移した先はコピーの続きから送る
const HOME_TALK = `/m/${HOME}/c/${SES}/sessions/claude-1`;
function talkOnBoth(world: LocalWorld): void {
  const all = newWorld();
  pushLines(all, [1, 2, 3, 4, 5, 6].map((n) => humanLine(n)));
  world.chunksOf = { [`${OFFICE}/claude-1`]: all.chunks.slice(0, 4), [`${HOME}/claude-1`]: all.chunks.slice(4) };
  // 左の一覧は、最近使った会話だけを並べる
  const recent = new Date().toISOString();
  world.session = { ...world.session, started_at: "2026-01-02T10:00:00.000Z", last_chunk_at: recent };
  world.others = [sessionRow({ machine_id: OFFICE, container_id: SES, place: { name: "web" }, place_state: "stopped", session_id: "claude-1", last_chunk_at: recent, state: { kind: "ended", at: COPIED_AT } })];
}
const said = (page: Page) => page.locator('main .nd-chat-flow [data-kind="human"]');
// 畳んだ「停止中」の中の行も数える
const listed = (page: Page) => page.locator(".nd-sessions [data-local-session]");
// スマートフォンの幅では、左の一覧をヘッダーの入口から開く
const showList = async (page: Page) => (isPhone(page) ? await page.locator('[data-nav="list"]').click() : undefined);

test("移した先の会話に、元の PC の会話が続けて出る", async ({ page }) => {
  const { world } = await openArrived(page, { prepare: talkOnBoth });
  await expect(said(page)).toHaveText([1, 2, 3, 4, 5, 6].map((n) => new RegExp(`発言 ${n}`)), { timeout: 15_000 });
  await expect(page.locator("main .nd-chat-flow")).not.toContainText("保存の期限");
  // 会話の本文は、それぞれの PC の行から読む
  expect(new Set(world.calls.filter((c) => c.name === "local_messages.list").map((c) => c.item["machine_id"]))).toEqual(new Set([OFFICE, HOME]));
  await expect(page).toHaveURL(new RegExp(`${HOME_TALK}$`));
  expect(await fits(page)).toBe(true);
});

test("元の PC の URL を開くと、移した先の会話へ移る", async ({ page }) => {
  await openArrived(page, { prepare: talkOnBoth, path: TALK });
  await expect(page).toHaveURL(new RegExp(`${HOME_TALK}$`), { timeout: 15_000 });
  await expect(said(page)).toHaveCount(6, { timeout: 15_000 });
  await expect(page.locator('[data-part="move-done"]')).toHaveCount(0);
  if ((page.viewportSize()?.width ?? 0) >= 1024) await expect(page.locator('[data-panel-host="chat"]')).toHaveCount(1);
});

test("元の PC の会話の保存の期限が過ぎていても、その URL から、開いていたパネルのまま移した先の会話へ移る", async ({ page }) => {
  await openArrived(page, { path: `${TALK}?panel=queue` });
  await expect(page).toHaveURL(new RegExp(`${HOME_TALK}\\?panel=queue$`), { timeout: 15_000 });
  await expect(page.getByRole("tabpanel", { name: "進捗" })).toBeVisible();
  // 会話のタブの名前も、移した先の会話のものにする
  if (!isPhone(page)) await expect(page.getByRole("tab", { name: "acme-organizer" })).toBeVisible();
});

test("左の一覧は、移した先の PC の 1 行だけになる", async ({ page }) => {
  await openArrived(page, { prepare: talkOnBoth });
  await expect(said(page)).toHaveCount(6, { timeout: 15_000 });
  await showList(page);
  await expect(listed(page)).toHaveCount(1);
  await expect(listed(page).getByRole("link")).toHaveAttribute("href", new RegExp(`/m/${HOME}/c/${SES}/sessions/claude-1`));
  await expect(listed(page)).toContainText("家の Mac mini");
  expect(await fits(page)).toBe(true);
});

test("フィーチャートグルが Off の間は、会話をつながず、元の PC の URL のまま開き、一覧も今のままにする", async ({ page }) => {
  await openArrived(page, { on: false, prepare: talkOnBoth, path: TALK });
  await expect(said(page)).toHaveText([1, 2, 3, 4].map((n) => new RegExp(`発言 ${n}`)), { timeout: 15_000 });
  await expect(page).toHaveURL(new RegExp(`${TALK}$`));
  await showList(page);
  await expect(listed(page)).toHaveCount(2);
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

// 元の PC が切れていて、コピーも無い停止中のセッション。ほかのセッションの新しい引継ぎ文書も一覧にある
const handoffRow = (over: Row = {}): Row => ({ machine_id: OFFICE, session_id: SES, short_id: 12, session_name: null, session_state: "stopped", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: "2026-01-02T09:40:00.000Z", received_at: "2026-01-02T09:42:00.000Z", ...over });
const strand = (world: LocalWorld): void => {
  own(world, office({ state: "offline" }), home({ handoff: true }));
  become(world, container({ carry: undefined }));
  world.replies["repositories.list"] = listOf(["acme/api", "acme/web"].map((github_repo, i) => ({ repo_id: id("repo", `a20${i}`), project_id: PROJECT, github_repo, primary: i === 0, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] })));
  world.replies["session_handoffs.list"] = ({ repository }: Row) => listOf(repository === "acme/web" ? [handoffRow({ session_id: id("ses", "e411"), short_id: 13, name: "other", purpose: "別の作業", written_at: "2026-01-03T09:40:00.000Z" }), handoffRow()] : []);
  world.replies["session_containers.create"] = { ok: true, item: { session_id: id("ses", "e412"), state: "preparing" } };
};
const offer = (page: Page) => notices(page).locator('[data-part="move-handoff"]');

test("元の PC が切れていてコピーも無ければ、続くものと続かないものを出し、押すとそのセッションを選んだダイアログから始められる", async ({ page }) => {
  const world = await openTalk(page, strand);
  await expect(offer(page)).toBeVisible({ timeout: 10_000 });
  const facts = offer(page).getByRole("definition");
  await expect(facts.nth(0)).toContainText(/ログインの改善を続ける.*最後に届いた時刻: .*2026.*push 済みのブランチ/);
  await expect(facts.nth(1)).toHaveText("会話の続き・push していない変更・途中の ndf run");
  const button = offer(page).getByRole("button", { name: "前のセッションの引継ぎ文書から始める" });
  await expect(button).toBeInViewport();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="move-handoff"]').analyze()).violations).toEqual([]);

  await button.click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(dialog.getByLabel("リポジトリ", { exact: true })).toHaveValue("acme/web");
  await expect(dialog.getByLabel("PC", { exact: true })).toHaveValue(HOME);
  await expect(dialog.locator('[data-handoff="organizer-acme"] input')).toBeChecked();
  // 再開できない元のセッションを、開くように勧めない
  await expect(dialog.locator('[data-part="existing-session"]')).toHaveCount(0);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect.poll(() => sent(world, "create")).toHaveLength(1);
  expect(sent(world, "create")[0]).toMatchObject({ project_id: PROJECT, machine_id: HOME, repository: "acme/web", continue_from: { session_id: SES, name: "organizer-acme" } });
  // 元のセッションには何も送らない
  expect([...sent(world, "resume"), ...sent(world, "stop"), ...sent(world, "delete")]).toEqual([]);
});

test("このセッションの引継ぎ文書が届いていなければ、引継ぎ文書から始める案内を出さない", async ({ page }) => {
  const world = await openTalk(page, (w) => {
    strand(w);
    w.replies["session_handoffs.list"] = listOf([handoffRow({ session_id: id("ses", "e411") })]);
  });
  await expect.poll(() => world.calls.some((c) => c.name === "session_handoffs.list")).toBe(true);
  await expect(picker(page)).toBeVisible();
  await expect(page.locator('[data-part="move-handoff"]')).toHaveCount(0);
});

test("フィーチャートグルが Off の間は、コピーが無くても引継ぎ文書から始める案内を出さず、一覧も読まない", async ({ page }) => {
  const world = await openTalk(page, strand, false);
  await expect.poll(() => world.calls.some((c) => c.name === "feature_flags.get")).toBe(true);
  await expect(page.locator('[data-control="resume"]:visible')).toBeDisabled();
  await expect(page.locator('[data-part^="move-"]')).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "session_handoffs.list")).toEqual([]);
});

test("英語でも、引継ぎ文書から始める案内を出す", async ({ page }) => {
  await openTalk(page, (w) => {
    strand(w);
    w.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
  });
  await expect(offer(page).getByRole("button", { name: "Start from the previous session's handoff document" })).toBeVisible({ timeout: 10_000 });
  await expect(offer(page).getByRole("definition").nth(1)).toContainText("unpushed changes");
});

// ---- 所有PC のページの、コピーの切り替え（#2251） ----

const carrySwitch = (page: Page) => page.locator('[data-item="session-carry"]');
async function openMachine(page: Page, { on = true, locale = "ja" }: { on?: boolean; locale?: string } = {}): Promise<LocalWorld> {
  if (isPhone(page)) await page.setViewportSize({ width: 390, height: 780 });
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "stopped", session_id: "claude-1" }) });
  let enabled = true;
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "session_move", on }] } },
    "users.get": { ok: true, item: { ...SELF, locale } },
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "ndf_auths.get": ({ machine_id }: Row) => ({ ok: true, item: { machine_id, statuses: ["claude", "github"].map((kind) => ({ kind, name: null, state: "ready", ndf_state: "ok", checked_at: new Date().toISOString() })), reported_at: new Date().toISOString(), unused: [], running_sessions: 0, logins: [] } }),
    "machines.list": () => listOf([office({ session_carry: enabled }), home()]),
    // 切ると、API が置いてあるコピーも消す
    "session_containers.list": () => listOf([container(enabled ? {} : { carry: undefined })]),
    "machine_session_carry.update": (item: Row) => {
      enabled = item["enabled"] === true;
      return { ok: true, item: { machine_id: item["machine_id"], enabled } };
    },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/me/machines?machine=${OFFICE}&item=session-carry`);
  await expect(page.locator('[data-item="limits"]')).toBeVisible({ timeout: 10_000 });
  return world;
}

test("所有PC のページで切ると、確認を出さずに保存し、置いてあったコピーも消えて、別の PC を選べなくなる", async ({ page }) => {
  const world = await openMachine(page);
  const item = carrySwitch(page);
  const box = item.getByRole("checkbox", { name: "停止したとき、別の PC で再開できるようにする" });
  await expect(box).toBeChecked();
  await expect(item).toContainText("このPCから置いたコピーもすぐに消えます");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="session-carry"]').analyze()).violations).toEqual([]);
  await box.click();
  await expect(box).not.toBeChecked();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(item).toContainText("コピーを作成しない");
  expect(world.calls.filter((c) => c.name === "machine_session_carry.update").map((c) => c.item)).toEqual([{ machine_id: OFFICE, enabled: false }]);
  await page.goto(TALK);
  await expect(select(page).locator(`option[value="${HOME}"]`)).toBeDisabled({ timeout: 10_000 });
  await expect(select(page).locator(`option[value="${HOME}"]`)).toContainText("再開用のコピーがまだ無いか、期限が切れています");
});

test("切った後も、もう一度押すとコピーを作る設定に戻せる", async ({ page }) => {
  const world = await openMachine(page);
  const box = carrySwitch(page).getByRole("checkbox");
  await box.click();
  await expect(box).not.toBeChecked();
  await box.click();
  await expect(box).toBeChecked();
  expect(world.calls.filter((c) => c.name === "machine_session_carry.update").map((c) => c.item["enabled"])).toEqual([false, true]);
});

test("コピーの切り替えを英語でも出す", async ({ page }) => {
  await openMachine(page, { locale: "en" });
  await expect(carrySwitch(page).getByRole("checkbox", { name: "Make sessions resumable on another PC when they stop" })).toBeChecked({ timeout: 10_000 });
});

test("フィーチャートグルが Off の間は、所有PC のページに切り替えを出さない", async ({ page }) => {
  const world = await openMachine(page, { on: false });
  await expect.poll(() => world.calls.some((c) => c.name === "feature_flags.get")).toBe(true);
  await expect(carrySwitch(page)).toHaveCount(0);
});

// ---- 元の PC に残る分の削除（#2388） ----

const LEFT_BYTES = 8 * 1024 ** 3;
const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };
const leftRow = (over: Row = {}): Row => container({ state: "moved", moved_to: HOME, carry: undefined, carry_settled: true, name: "ログインの改善", ...over });
const homeRow = (over: Row = {}): Row => target({ state: "running", moved_from: OFFICE, name: "ログインの改善", carried: { created_at: COPIED_AT, omitted: 3, receiving: false }, ...over });
const leftPart = (page: Page) => page.locator('[data-part="move-left"]:visible');
const deleteLeft = (page: Page) => leftPart(page).getByRole("button", { name: "元の PC の分を削除" });

/** 移した後の世界。元の PC は、中継で残した一覧と大きさを答える。answers を偽にすると一覧を答えない */
async function openLeft(page: Page, { path = `/me/machines?machine=${OFFICE}&item=environment`, rows = [leftRow(), homeRow()], answers = { on: true }, ...rest }: { path?: string; rows?: Row[]; answers?: { on: boolean }; on?: boolean; locale?: string; prepare?: (world: LocalWorld) => void } = {}) {
  return await openArrived(page, { ...rest, path, prepare: (world) => {
    become(world, ...rows);
    world.replies["session_containers.delete"] = { ok: true, item: { session_id: SES, state: "deleting" } };
    rest.prepare?.(world);
  }, reply: () => (answers.on ? { ok: true, omitted: LEFT, left_bytes: LEFT_BYTES } : { ok: false, error: "not_found" }) });
}

test("所有PC のページのストレージの所に、移動済みのセッションを片付けの候補として大きさと並べ、確かめてから削除する", async ({ page }) => {
  const { world } = await openLeft(page, { rows: [leftRow({ unsaved: UNSAVED }), homeRow()] });
  const list = page.locator('[data-part="machine-left"]');
  await expect(list).toContainText("自動では削除しません", { timeout: 10_000 });
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("ログインの改善");
  await expect(leftPart(page)).toContainText("8 GB", { timeout: 10_000 });
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="machine-left"]').analyze()).violations).toEqual([]);

  await deleteLeft(page).click();
  const dialog = page.getByRole("dialog", { name: "会社の MacBook に残っている分を削除しますか" });
  await expect(dialog).toContainText("引き継がなかったもの 3 件");
  await expect(dialog.getByRole("list", { name: "引き継がなかったもの 3 件" }).getByRole("listitem").first()).toContainText(/web\/\.env\.local.*\.gitignore の対象です/);
  await expect(dialog.locator('[data-part="confirm-unsaved"]')).toContainText("push していないコミット 1 件");
  expect((await new AxeBuilder({ page }).include(".nd-dialog").analyze()).violations).toEqual([]);
  expect(sent(world, "delete")).toEqual([]);
  await dialog.getByRole("button", { name: "元の PC の分を削除" }).click();
  await expect.poll(() => sent(world, "delete")).toEqual([{ machine_id: OFFICE, session_id: SES, confirmed: UNSAVED }]);
  // 開くのは元の PC への接続だけで、名前は API へ送らない
  expect(new Set(world.calls.filter((c) => c.name === "session_editors.open").map((c) => c.item["machine_id"]))).toEqual(new Set([OFFICE]));
  expect(JSON.stringify(world.calls)).not.toContain(".env.local");
  become(world, leftRow({ state: "deleting" }), homeRow());
  await expect(leftPart(page)).toHaveText("会社の MacBook に残っている分を削除しています", { timeout: 10_000 });
  become(world, homeRow({ moved_from: OFFICE }));
  await expect(list).toHaveCount(0, { timeout: 10_000 });
});

test("移した先が受け取り終えるまで、元の PC の分の削除を押せず、つなぎにも行かない", async ({ page }) => {
  const { world } = await openLeft(page, { rows: [leftRow({ carry_settled: false }), homeRow()] });
  await expect(deleteLeft(page)).toBeDisabled({ timeout: 10_000 });
  await expect(leftPart(page)).toContainText("家の Mac mini が受け取り終えると削除できます");
  expect(world.calls.filter((c) => c.name === "session_editors.open")).toEqual([]);
  become(world, leftRow(), homeRow());
  await expect(deleteLeft(page)).toBeEnabled({ timeout: 10_000 });
});

test("引き継がなかったものの名前を受け取れない間は、ダイアログの削除を押せない。受け取り直せたら押せる", async ({ page }) => {
  const answers = { on: false };
  const { world } = await openLeft(page, { answers });
  // ページを開いたときの受け取りが失敗し終えてから開く
  await expect.poll(() => world.calls.some((c) => c.name === "session_editors.close"), { timeout: 10_000 }).toBe(true);
  await expect(leftPart(page).locator('[data-part="move-left-note"]')).toHaveCount(0);
  // 開くと受け取り直すので、その答えが来る前に「表示できない」と「もう一度」を一瞬でも出さない
  const shown = await page.evaluateHandle(() => {
    const texts: string[] = [];
    new MutationObserver(() => {
      const text = document.querySelector('[data-part="move-left-names"]')?.textContent;
      if (typeof text === "string" && text !== texts.at(-1)) texts.push(text);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    return texts;
  });
  await deleteLeft(page).click({ timeout: 10_000 });
  const dialog = page.getByRole("dialog");
  await expect.poll(async () => (await shown.jsonValue())[0]).toContain("から受け取っています");
  await expect(dialog.locator('[data-part="move-left-names"]')).toContainText("表示できるまで削除できません", { timeout: 10_000 });
  const confirm = dialog.getByRole("button", { name: "元の PC の分を削除" });
  await expect(confirm).toBeDisabled();
  answers.on = true;
  await dialog.getByRole("button", { name: "もう一度" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3, { timeout: 10_000 });
  await expect(confirm).toBeEnabled();
  expect(sent(world, "delete")).toEqual([]);
});

test("移した後の会話の知らせからも、元の PC の分を大きさを見て削除できる", async ({ page }) => {
  const { world } = await openLeft(page, { path: `/m/${HOME}/c/${SES}/sessions/claude-1` });
  const note = arrivedNote(page);
  await expect(note.locator('[data-part="move-left"]')).toContainText(/会社の MacBook に残っている分.*8 GB/, { timeout: 10_000 });
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await note.getByRole("button", { name: "元の PC の分を削除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "元の PC の分を削除" }).click();
  await expect.poll(() => sent(world, "delete")).toEqual([{ machine_id: OFFICE, session_id: SES }]);
});

test("移した先のセッションを削除すると、元の PC の分が残っていることと、削除できるページを添える", async ({ page }) => {
  await openLeft(page, { path: `/m/${HOME}/c/${SES}/sessions/claude-1`, rows: [leftRow(), homeRow({ state: "deleting", step: "delete" })] });
  const kept = page.locator('[data-part="move-left-kept"]:visible');
  await expect(kept).toContainText("元の PC（会社の MacBook）に残っている分は削除していません", { timeout: 10_000 });
  await expect(kept.getByRole("link")).toHaveAttribute("href", new RegExp(`machine=${OFFICE}&item=environment`));
});

test("元の PC の分の削除を英語でも出す", async ({ page }) => {
  await openLeft(page, { locale: "en" });
  await leftPart(page).getByRole("button", { name: "Delete the original PC's data" }).click({ timeout: 10_000 });
  await expect(page.getByRole("dialog", { name: "Delete the data left on 会社の MacBook?" })).toContainText("Items not carried over: 3", { timeout: 10_000 });
});

test("フィーチャートグルが Off の間は、元の PC に残る分を出さない", async ({ page }) => {
  const { world } = await openLeft(page, { on: false });
  await expect(page.locator('[data-part="machine-storage"]')).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => world.calls.some((c) => c.name === "session_containers.list")).toBe(true);
  await expect(page.locator('[data-part="machine-left"], [data-part^="move-left"]')).toHaveCount(0);
  expect(world.calls.filter((c) => c.name === "session_editors.open")).toEqual([]);
});

test("過去のセッションから、移した先のセッションを削除しても、元の PC の分が残っていることを結果に添える", async ({ page }) => {
  const { world } = await openLeft(page, { path: "/sessions", rows: [leftRow(), homeRow({ state: "stopped" })] });
  await page.getByRole("checkbox", { name: "ログインの改善 を選ぶ" }).check({ timeout: 10_000 });
  await page.locator(".nd-past-actions").getByRole("button", { name: /削除/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: /削除/ }).click();
  await expect(page.locator('[data-part="move-left-kept"]')).toContainText("元の PC（会社の MacBook）に残っている分は削除していません", { timeout: 10_000 });
  expect(sent(world, "delete")).toEqual([{ machine_id: HOME, session_id: SES }]);
});
