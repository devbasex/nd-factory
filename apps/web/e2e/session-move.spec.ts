import type { CarryListReply } from "@nd-factory/contracts/session-carry";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { serveEditorRelay } from "./support/editor-relay.ts";
import { humanLine, type LocalWorld, listOf, machineRow, newWorld, pushLines, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 停止中のセッションを別の PC で再開する（#2250。docs/nd-factory/session-move.md の「フロント」）。フロントは指示を送るだけで、PC が進めた結果は、一覧の行を差し替えて表す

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
const arrive = (world: LocalWorld) => become(world, container({ machine_id: OFFICE, state: "moved", moved_to: HOME, carry: undefined }), target({ state: "running", moved_from: OFFICE, carried: { created_at: COPIED_AT, omitted: 3, receiving: false } }));
async function openArrived(page: Page, { path = `/m/${HOME}/c/${SES}/sessions/claude-1`, prepare = () => {}, reply }: { reply?: () => CarryListReply; path?: string; prepare?: (world: LocalWorld) => void } = {}): Promise<{ world: LocalWorld }> {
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
  arrive(world);
  prepare(world);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await serveEditorRelay(page, RELAY_URL, {}, reply ?? (() => ({ ok: true, omitted: LEFT })));
  await signIn(page, path);
  if (path.startsWith("/m/")) await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  return { world };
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

test("元の PC の URL を開くと移した先の会話へ移り、元の PC の会話が続けて出て、左の一覧は 1 行になる", async ({ page }) => {
  const { world } = await openArrived(page, { path: TALK, prepare: talkOnBoth });
  await expect(said(page)).toHaveText([1, 2, 3, 4, 5, 6].map((n) => new RegExp(`発言 ${n}`)), { timeout: 15_000 });
  await expect(page.locator("main .nd-chat-flow")).not.toContainText("保存の期限");
  // 会話の本文は、それぞれの PC の行から読む
  expect(new Set(world.calls.filter((c) => c.name === "local_messages.list").map((c) => c.item["machine_id"]))).toEqual(new Set([OFFICE, HOME]));
  await expect(page).toHaveURL(new RegExp(`${HOME_TALK}$`));
  // 畳んだ「停止中」の中の行も数える
  await expect(page.locator(".nd-sessions [data-local-session]")).toHaveCount(1);
  expect(await fits(page)).toBe(true);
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

// ---- 元の PC に残る分の削除（#2388） ----

const LEFT_BYTES = 8 * 1024 ** 3;
const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };
const leftRow = (over: Row = {}): Row => container({ state: "moved", moved_to: HOME, carry: undefined, carry_settled: true, name: "ログインの改善", ...over });
const homeRow = (over: Row = {}): Row => target({ state: "running", moved_from: OFFICE, name: "ログインの改善", carried: { created_at: COPIED_AT, omitted: 3, receiving: false }, ...over });
const leftPart = (page: Page) => page.locator('[data-part="move-left"]:visible');
const deleteLeft = (page: Page) => leftPart(page).getByRole("button", { name: "元の PC の分を削除" });

/** 移した後の世界。元の PC は、中継で残した一覧と大きさを答える */
async function openLeft(page: Page, ...rows: Row[]) {
  return await openArrived(page, { path: `/me/machines?machine=${OFFICE}&item=environment`, prepare: (world) => {
    become(world, ...rows);
    world.replies["session_containers.delete"] = { ok: true, item: { session_id: SES, state: "deleting" } };
  }, reply: () => ({ ok: true, omitted: LEFT, left_bytes: LEFT_BYTES }) });
}

test("所有PC のページのストレージの所に、移動済みのセッションを片付けの候補として大きさと並べ、確かめてから削除する", async ({ page }) => {
  const { world } = await openLeft(page, leftRow({ unsaved: UNSAVED }), homeRow());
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
  await receive(page);
  await expect(leftPart(page)).toHaveText("会社の MacBook に残っている分を削除しています", { timeout: 10_000 });
  become(world, homeRow({ moved_from: OFFICE }));
  await receive(page);
  await expect(list).toHaveCount(0, { timeout: 10_000 });
});
