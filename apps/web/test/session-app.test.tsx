import { heldInput } from "@nd-factory/contracts/rows/local";
import approvalsGet from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsList from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import projectsList from "@nd-factory/contracts/generated/dummy/projects.list.json";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushLines, sessionRow, urlOf } from "../e2e/support/local-server.ts";
import { all, button, dialog, field, link, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { at, closeTab, kindTab, press, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, receive, received, settle } from "./support/whole-app.tsx";

// セッションの開始・再起動・一時停止・削除・引っ越し・中継の切り替わりで、一覧・見出し・会話・URL がそろって変わることを、フロントの全体を描いて確かめる。
// 部品ごとの分かれ道は session-control・session-move-view・session-pause・new-session-screens・session-chain のテスト、
// 停止と再開の主な流れと配置は e2e の session-control・session-move・new-session の spec が見る

type Row = Record<string, unknown>;
const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const [MACHINE, HOME] = [String(machineRow()["machine_id"]), id("mch", "e202")];
const [SES, OTHER] = [id("ses", "e410"), id("ses", "e411")];
const [TEAM, PROJECT] = [id("team", "a001"), id("prj", "a101")];
const AT = "2026-01-02T23:00:00.000Z";
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const IDS = { machine_id: MACHINE, session_id: SES };

const container = (over: Row = {}): Row => ({
  ...IDS, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null,
  continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: AT, updated_at: AT, ...over,
});
const become = (world: LocalWorld, ...rows: Row[]) => void (world.replies["session_containers.list"] = listOf(rows));
const accept = (world: LocalWorld, name: string) => void (world.replies[`session_containers.${name}`] = { ok: true, item: { session_id: SES, state: "stopping" } });
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const talkRow = (over: Row = {}) => sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", last_chunk_at: new Date().toISOString(), ...over });
/** 会話に text が出るまで読み直す */
const hears = (text: string) => received(() => expect(all("main .nd-chat-flow").map(textOf).join()).toContain(text));

function worldOf(over: Partial<LocalWorld> = {}): LocalWorld {
  const world = newWorld({ session: talkRow(), ...over });
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([{ repo_id: id("repo", "a201"), project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: AT, doc_branch: null, doc_paths: ["docs"] }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "local_inputs.list": listOf([]),
    "session_containers.list": listOf([container()]),
    ...over.replies,
  };
  pushLines(world, [humanLine(1)]);
  return world;
}
async function openTalk(world: LocalWorld, path = TALK): Promise<LocalWorld> {
  await openWorld(path, world, { samples: false });
  await hears("発言 1");
  return world;
}

const head = () => one(".nd-local-head");
const part = (name: string, within?: ParentNode) => () => one(`[data-part="${name}"]`, within);
const shows = (find: () => HTMLElement, text: string) => settle(() => expect(textOf(find())).toContain(text));
const composer = () => one(".nd-composer textarea") as HTMLTextAreaElement;
const flow = () => textOf(one("main .nd-chat-flow"));
/** 古い分を読み足す。jsdom は寸法を持たず、上の端に近づいたことを測れないので、ボタンを押す */
const readOlder = () => press(() => one(".nd-chat-older button"), ["click"]);
/** 見出しの「⋯」を開き、項目を押す */
async function choose(name: string): Promise<void> {
  if (all(".nd-menu-panel", head()).length === 0) await press(() => button(/操作$/, head()), ["click"]);
  await press(() => button(name, head()), ["click"]);
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(`${TALK}?panel=queue`, worldOf(), { samples: false });
  await until(() => void one("main .nd-chat-flow"), 50_000);
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("「⋯」からの操作", () => {
  it("「再起動」は確かめずに 1 回だけ送り、途中は停止と削除で取りやめられ、動き出すと会話へ戻る（#1494）", async () => {
    const world = await openTalk(worldOf());
    accept(world, "restart");
    become(world, container({ state: "stopping", step: "stop", restarting: true }));
    await choose("再起動");
    noDialog();
    await shows(part("control-progress", head()), "再起動しています");
    expect(sent(world, "session_containers.restart")).toEqual([IDS]);
    await press(() => button(/操作$/, head()), ["click"]);
    await settle(() => expect([button("再起動をキャンセルして停止", head()), button("削除", head())]).toHaveLength(2));
    become(world, container());
    await received(() => expect(composer().disabled).toBe(false));
    expect(url()).toBe(TALK);
  });

  it("「一時停止」と「再開」は確かめずに送り、一覧と見出しが一時停止中になって、会話へ戻る（#3007）", async () => {
    const world = await openTalk(worldOf({ session: talkRow({ state: { kind: "working", at: new Date().toISOString() } }), replies: { "session_containers.list": listOf([container({ pausable: true })]) } }));
    await settle(() => void one(".nd-activity"));
    accept(world, "pause");
    become(world, container({ state: "pausing", paused_at: new Date().toISOString() }));
    await choose("一時停止");
    noDialog();
    await shows(part("control-progress", head()), "一時停止しています");
    become(world, container({ state: "paused", paused_at: new Date().toISOString() }));
    await received(() => expect(one(".nd-badge", head()).dataset["tone"]).toBe("paused"));
    await settle(() => expect(one('.nd-sessions [data-local-session="claude-1"]').dataset["state"]).toBe("paused"));
    // 凍った会話を、動いているとも切断とも出さない
    expect(all(".nd-activity")).toEqual([]);
    accept(world, "unpause");
    become(world, container({ state: "unpausing" }));
    await press(() => one('.nd-local-actions > .nd-control-buttons [data-control="unpause"]', head()), ["click"]);
    noDialog();
    await shows(part("control-progress", head()), "再開しています");
    expect([sent(world, "session_containers.pause"), sent(world, "session_containers.unpause"), sent(world, "session_containers.resume")]).toEqual([[IDS], [IDS], []]);
    become(world, container({ pausable: true }));
    await received(() => expect(textOf(head())).not.toContain("一時停止中"));
  });

  it("一時停止中に送った文は「再開すると渡します」と添えて残り、帯と進捗は止めた時点の値と出す（#3236）", async () => {
    const pausedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const run = { repo: "web", issue: 34, result: "running", step: "build", reason: null, pr: null, usd: 0, started_at: new Date(Date.parse(pausedAt) - 12 * 60_000 - 1_000).toISOString(), updated_at: pausedAt, steps: null };
    const item = { kind: "issue", repo: "web", github: "acme/web", name: "#34", result: "running", reason: null, title: "一覧を直す", position: null, waits: null };
    const world = worldOf();
    become(world, container({ state: "paused", paused_at: pausedAt }));
    world.replies["session_queues.list"] = listOf([{ ...IDS, received_at: pausedAt, queue: { status_version: "1", state: "running", concurrency: 1, running: 1, items: [item], runs: [run] } }]);
    world.replies["local_inputs.create"] = ({ answers }: Row) => {
      const input_id = id("inp", "e303");
      world.replies["local_inputs.list"] = listOf([{ input_id, question_id: null, answers, state: "pending", created_at: new Date().toISOString() }]);
      return { ok: true, item: { input_id } };
    };
    await openTalk(world, `${TALK}?panel=queue`);
    await shows(() => one('.nd-queue-band [data-group="frozen"]'), "一時停止中");
    await shows(part("queue-frozen"), "一時停止中のため、止めた時点の値です");
    expect(textOf(one('[data-entry="web/#34"] [data-part="row-elapsed"]'))).toBe("12 分");
    await on(composer).fill("続きもお願い");
    await press(() => button("送る"), ["click"]);
    await settle(() => expect(textOf(all("main .nd-chat-flow li").find((row) => textOf(row).includes("続きもお願い")))).toContain("再開すると渡します"));
  });

  it("未保存の変更があるセッションは、数を確かめるまで削除されず、数が変わったら聞き直す", async () => {
    const world = await openTalk(worldOf());
    accept(world, "delete");
    const deletes = () => sent(world, "session_containers.delete");
    const first = { changes: 2, commits: 1, stashes: 0, unknown: false };
    const second = { ...first, changes: 3 };
    // 1 回目は数を持たずに送る。マシンは消さずに数を返す
    await choose("削除");
    become(world, container({ unsaved: first }));
    await press(() => button("削除する", dialog()), ["click"]);
    await received(() => expect(textOf(part("control-unsaved", head())())).toContain("保存していない変更 2 件 ・ push していないコミット 1 件 ・ stash 0 件"));
    await settle(() => expect(deletes()).toEqual([IDS]));
    // 取りやめれば何も送らない
    await choose("削除");
    await shows(dialog, "保存していない変更 2 件");
    await press(() => button("キャンセル", dialog()), ["click"]);
    expect(deletes()).toHaveLength(1);
    // 見せた数を添えて送り、その間に数が変わっていれば聞き直す
    await choose("削除");
    become(world, container({ unsaved: second }));
    await press(() => button("変更も含めて削除する", dialog()), ["click"]);
    await settle(() => expect(deletes().at(-1)).toEqual({ ...IDS, confirmed: first }));
    await received(() => expect(textOf(part("control-unsaved", head())())).toContain("保存していない変更 3 件"));
    await choose("削除");
    become(world);
    await press(() => button("変更も含めて削除する", dialog()), ["click"]);
    await settle(() => expect(deletes().at(-1)).toEqual({ ...IDS, confirmed: second }));
    await received(() => expect(all('[data-control="delete"]', head())).toEqual([]));
  });
});

describe("待機モードと裏の作業", () => {
  const queueOf = (...runs: Row[]) => listOf([{ ...IDS, received_at: new Date().toISOString(), queue: { status_version: "1", state: null, concurrency: 2, running: 0, items: [], runs } }]);
  const standby = () => all('[data-part="queue-band"] [data-group="standby"]');

  it("待機モードの間は、帯と一覧の行に出し、押すものを置かない。戻るか、止まったセッションでは出さない（#1568）", async () => {
    const world = worldOf();
    world.replies["session_queues.list"] = queueOf();
    become(world, container({ standby_at: new Date().toISOString() }));
    await openTalk(world);
    await settle(() => expect(textOf(standby()[0])).toMatch(/待機モード（.+ から）.*メッセージを送ると、見張りとバトラーが戻ります/));
    expect(all("button, a", standby()[0])).toEqual([]);
    expect(textOf(one('[data-part="queue-band"] [data-group="none"]'))).toBe("実行はありません");
    const rowState = () => all('.nd-sessions [data-local-session="claude-1"] [data-part="container-state"]').map(textOf);
    await settle(() => expect(rowState()).toEqual(["待機モード"]));
    become(world, container());
    await received(() => expect([standby(), rowState()]).toEqual([[], []]));
    become(world, container({ state: "stopped", standby_at: new Date().toISOString() }));
    await received(() => expect([textOf(one(".nd-badge", head())), standby()]).toEqual([expect.stringContaining("停止中"), []]));
  });

  it("会話に新しい行が無くても、裏の ndf run の数を会話と一覧の行に出し、押すと進捗が開く。終わると消える（#762）", async () => {
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const run = (issue: number, result: string) => ({ repo: "acme", issue, title: null, result, step: "check", reason: null, pr: null, usd: 0.5, started_at: ago(603), updated_at: ago(300), steps: null });
    const world = worldOf();
    world.replies["session_queues.list"] = queueOf(run(569, "running"), run(976, "running"));
    await openTalk(world);
    const mark = () => all('.nd-sessions [data-local-session="claude-1"] [data-part="moving"]');
    await settle(() => expect(textOf(one(".nd-activity"))).toContain("裏で作業中（2 件"));
    await settle(() => expect(mark()).toHaveLength(1));
    await press(() => one(".nd-activity a"), ["click"]);
    await at(`${TALK}?panel=queue`);
    await settle(() => void one('[data-entry="acme/#569"]'));
    world.replies["session_queues.list"] = queueOf(run(569, "done"), run(976, "done"));
    await received(() => expect([all(".nd-activity"), mark()]).toEqual([[], []]));
    expect(textOf(part("activity-status")())).toBe("作業が終わりました");
  });
});

it("進捗のパネルは、スマートフォンの幅で閉じても覚えず、パネルの配置で閉じると開き直しても閉じたままになる（#2656）", async () => {
  const world = worldOf();
  const run = { repo: "acme", issue: 569, title: null, result: "running", step: "check", reason: null, pr: null, usd: 0, started_at: AT, updated_at: AT, steps: null };
  world.replies["session_queues.list"] = listOf([{ ...IDS, received_at: AT, queue: { status_version: "1", state: null, concurrency: 1, running: 1, items: [], runs: [run] } }]);
  const panel = () => all('.nd-panel[data-panel="queue"]');
  const close = async () => {
    await settle(() => expect(panel()).toHaveLength(1));
    if (all('.nd-panels [data-layout-tab="progress"]').length > 0) await closeTab(kindTab("progress"));
    else await press(() => button("閉じる", panel()[0]), ["click"]);
    await settle(() => expect(panel()).toEqual([]));
  };
  widen(390);
  await openTalk(world, `${TALK}?panel=queue`);
  await close();
  widen(1280);
  await openTalk(world);
  await close();
  await openTalk(world);
  await shows(part("queue-band"), "実行中 1");
  expect(panel()).toEqual([]);
});

describe("始める", () => {
  const START = `/m/${MACHINE}/c/${SES}/sessions/${SES}`;
  const auths = { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map((kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null })), reported_at: AT, running_sessions: 0, unused: [], logins: [] } };

  it("引継ぎ文書を選んで始めると、準備で文書を置く段を出し、開始のページの勧めは続きから始める文を入力欄へ入れるだけで送らない（#1162）", async () => {
    const continued = { continue_from: { session_id: OTHER, name: "organizer-acme" } };
    const world = worldOf({ session: sessionRow(), replies: { "session_containers.list": listOf([]), "ndf_auths.get": auths } });
    world.replies["session_containers.create"] = { ok: true, item: { session_id: SES, state: "preparing" } };
    world.replies["session_handoffs.list"] = listOf([{ machine_id: MACHINE, session_id: OTHER, short_id: 12, session_name: "ログインの改善", session_state: "running", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: AT, received_at: AT }]);
    await openWorld("/", world, { samples: false });
    await press(() => button("新しいセッション", one(".nd-sessions")), ["click"]);
    await on(() => one('[data-handoff="organizer-acme"] input', dialog())).click();
    await shows(part("handoff-stops"), "始めると、前のセッション S12 を停止します");
    become(world, container({ state: "preparing", step: "handoff", ...continued }), container({ session_id: OTHER, short_id: 12, state: "stopping", step: "stop" }));
    await on(() => button("開始", dialog())).click();
    await at(START);
    expect(sent(world, "session_containers.create")).toEqual([expect.objectContaining({ machine_id: MACHINE, repository: "acme/web", project_id: PROJECT, ...continued })]);
    await settle(() => expect(all("[data-step]").find((step) => textOf(step).includes("引継ぎ文書を置く"))?.dataset["stepState"]).toBe("running"));

    become(world, container({ ...continued }), container({ session_id: OTHER, short_id: 12, state: "stopped" }));
    world.session = talkRow();
    world.chunks = [];
    await receive();
    await at(TALK);
    await settle(() => expect(one('[data-part="start"]').dataset["situation"]).toBe("continued"));
    await press(() => one('[data-part="start"] [data-suggestion]'), ["click"]);
    await settle(() => expect(composer().value).toContain("前のセッション（S12）の引継ぎ文書 .ndf/handoff/organizer-acme.md を読み"));
    expect(sent(world, "local_inputs.create")).toEqual([]);
  });

  it("停止中のセッションの再開を 1 回で選ぶと、動き始めた後に、空のセッションだけを削除する（#868・#897）", async () => {
    const world = worldOf({ session: talkRow({ container_id: OTHER, session_id: "claude-2" }), others: [talkRow()] });
    world.chunks = [];
    accept(world, "resume");
    accept(world, "delete");
    become(world, container({ state: "stopped", name: "元のセッション" }), container({ session_id: OTHER }));
    await openWorld(`/m/${MACHINE}/c/${OTHER}/sessions/claude-2`, world, { samples: false });
    await shows(() => one('[data-suggestion="stopped"]'), "空のセッションは自動で削除します");
    await press(() => one('[data-suggestion="stopped"]'), ["click"]);
    await at(START);
    expect([sent(world, "session_containers.resume"), sent(world, "session_containers.delete")]).toEqual([[IDS], []]);
    become(world, container({ name: "元のセッション" }), container({ session_id: OTHER }));
    await received(() => expect(sent(world, "session_containers.delete")).toEqual([{ machine_id: MACHINE, session_id: OTHER }]));
    world.session = talkRow();
    world.others = [];
    become(world, container({ name: "元のセッション" }));
    await receive();
    await at(TALK);
    await settle(() => expect(all(".nd-sessions [data-local-session]")).toHaveLength(1));
  });
});

describe("別の PC で再開したセッション（#2250）", () => {
  const office = (over: Row = {}) => machineRow({ name: "会社の MacBook", session_move: true, ...over });
  const home = (over: Row = {}) => machineRow({ machine_id: HOME, name: "家の Mac mini", session_move: true, ...over });
  const target = (over: Row = {}) => container({ machine_id: HOME, moved_from: MACHINE, ...over });
  const moved = (over: Row = {}) => container({ state: "moved", moved_to: HOME, ...over });
  const homeTalk = `/m/${HOME}/c/${SES}/sessions/claude-1`;
  const movable = (over: Partial<LocalWorld> = {}) =>
    worldOf({ ...over, replies: { "feature_flags.get": { ok: true, item: { flags: [{ name: "session_move", on: true }] } }, "machines.list": listOf([office(), home()]), ...over.replies } });

  it("元の PC の URL を開くと移した先の会話へ移り、元の PC の会話が続けて出て、一覧は 1 行になる", async () => {
    const world = movable({ session: talkRow({ machine_id: HOME, started_at: "2026-01-02T10:00:00.000Z" }), others: [talkRow({ place_state: "stopped", state: { kind: "ended", at: AT } })] });
    pushLines(world, [2, 3, 4].map((n) => humanLine(n)));
    world.chunksOf = { [`${MACHINE}/claude-1`]: world.chunks.slice(0, 2), [`${HOME}/claude-1`]: world.chunks.slice(2) };
    become(world, moved(), target());
    await openWorld(TALK, world, { samples: false });
    await hears("発言 4");
    await readOlder();
    await settle(() => expect(all('main .nd-chat-flow [data-kind="human"]').map((said) => /発言 \d/.exec(textOf(said))?.[0])).toEqual([1, 2, 3, 4].map((n) => `発言 ${n}`)));
    await at(homeTalk);
    await settle(() => expect(all(".nd-sessions [data-local-session]")).toHaveLength(1));
  });

  it("再開した後の知らせは、開き直しても残り、「閉じる」を押すと、開き直しても出ない", async () => {
    const world = movable({ session: talkRow({ machine_id: HOME }) });
    become(world, moved(), target({ carried: { created_at: AT, omitted: 3, receiving: false } }));
    const note = part("move-arrived");
    await openTalk(world, homeTalk);
    await shows(note, "家の Mac mini で再開しました ・ 引き継がなかったもの 3 件");
    await openTalk(world, homeTalk);
    await settle(() => void note());
    await press(() => button("閉じる", note()), ["click"]);
    await settle(() => expect(all('[data-part="move-arrived"]')).toEqual([]));
    const reads = () => sent(world, "feature_flags.get").length;
    const before = reads();
    await openTalk(world, homeTalk);
    await settle(() => expect(reads()).toBeGreaterThan(before));
    expect(all('[data-part="move-arrived"]')).toEqual([]);
  });

  it("元の PC が切れていてコピーも無ければ、引継ぎ文書を選んだダイアログから、つながっている PC で始められる", async () => {
    const handoff = { ...IDS, short_id: 12, session_name: null, session_state: "stopped", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: AT, received_at: AT };
    const statuses = ["claude", "github"].map((kind) => ({ kind, name: null, state: "ready", ndf_state: "ok", checked_at: AT }));
    const world = movable({
      replies: {
        "machines.list": listOf([office({ state: "offline" }), home()]),
        "ndf_auths.get": { ok: true, item: { machine_id: HOME, statuses, reported_at: AT, unused: [], running_sessions: 0, logins: [] } },
        "session_handoffs.list": listOf([{ ...handoff, session_id: OTHER, short_id: 13, name: "other" }, handoff]),
        "session_containers.create": { ok: true, item: { session_id: id("ses", "e412"), state: "preparing" } },
      },
    });
    become(world, container({ state: "stopped" }));
    await openTalk(world);
    await press(() => button("前のセッションの引継ぎ文書から始める", part("move-handoff")()), ["click"]);
    await settle(() => expect((field("PC", dialog()) as HTMLSelectElement).value).toBe(HOME));
    await settle(() => expect((one('[data-handoff="organizer-acme"] input', dialog()) as HTMLInputElement).checked).toBe(true));
    // 再開できない元のセッションを、開くように勧めない
    expect(all('[data-part="existing-session"]', dialog())).toEqual([]);
    await on(() => button("開始", dialog())).click();
    await settle(() => expect(sent(world, "session_containers.create")).toEqual([expect.objectContaining({ machine_id: HOME, repository: "acme/web", continue_from: { session_id: SES, name: "organizer-acme" } })]));
    expect(["resume", "stop", "delete"].flatMap((name) => sent(world, `session_containers.${name}`))).toEqual([]);
  });

  it("所有PC のページに、移動済みのセッションを片付けの候補として並べ、削除が済むと消える", async () => {
    const world = movable({ session: talkRow({ machine_id: HOME }) });
    become(world, moved({ carry_settled: true, name: "ログインの改善" }), target({ name: "ログインの改善" }));
    await openWorld(`/me/machines?machine=${MACHINE}&item=environment`, world, { samples: false });
    const list = part("machine-left");
    await shows(list, "自動では削除しません");
    expect(all("li", list()).filter((row) => textOf(row).includes("ログインの改善"))).toHaveLength(1);
    become(world, moved({ state: "deleting", carry_settled: true, name: "ログインの改善" }), target({ name: "ログインの改善" }));
    await received(() => expect(textOf(list())).toContain("会社の MacBook に残っている分を削除しています"));
    become(world, target({ name: "ログインの改善" }));
    await received(() => expect(all('[data-part="machine-left"]')).toEqual([]));
  });
});

describe("人が話さない会話", () => {
  it("バトラーの会話は、セッションの一覧に出さない（#1445）", async () => {
    const world = worldOf({ others: [talkRow({ session_id: "butler-1", name: "acme-butler", role: "butler" })] });
    await openTalk(world);
    await press(() => button("PC 別"), ["click"]);
    await settle(() => void one('.nd-sessions [data-machine] [data-local-session="claude-1"]'));
    expect(all('[data-local-session="butler-1"]')).toEqual([]);
    expect(textOf(one(".nd-sessions"))).not.toContain("acme-butler");
  });

  it("実行の詳細から、その実行の AI の会話を読むだけの形で開け、「戻る」で詳細へ戻る（#1458）", async () => {
    const TALK_ID = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
    const now = new Date().toISOString();
    const talk = { form: "secretary", session: TALK_ID, steps: ["design", "build"], started_at: now, ended_at: null, keep_until: null, transcript: true, fallback: null };
    const run = { repo: "-", issue: 569, title: "一覧の並び順を直す", result: "running", step: "build", reason: null, pr: null, usd: 0.5, started_at: now, updated_at: now, steps: null, talks: [talk] };
    const body = Buffer.from(`${humanLine(9)}\n`).toString("base64");
    const world = worldOf();
    world.replies["session_queues.list"] = listOf([{ ...IDS, received_at: now, queue: { command: "supervisor", status_version: "1", state: "running", concurrency: 2, running: 1, items: [], runs: [run] } }]);
    world.replies["run_talk_messages.list"] = ({ cursor }: Row) => listOf(cursor === undefined ? [{ offset: 0, length: Buffer.from(body, "base64").length, received_at: now, body }] : []);
    await openTalk(world, `${TALK}?panel=run&repo=-&issue=569`);
    const row = () => one(`[data-part="run-talks"] [data-talk="${TALK_ID}"]`);
    await shows(row, "常駐の会話");
    expect(textOf(row())).toContain("design・build");
    await press(() => link("会話を読む", row()), ["click"]);
    const history = part("run-talk");
    await shows(part("talk-flow"), "発言 9");
    expect(url()).toContain(`talk=${TALK_ID}`);
    expect(sent(world, "run_talk_messages.list")[0]).toMatchObject({ talk: TALK_ID, session_id: SES });
    // 文を送る欄も、止める・再開する・削除するなどの操作も無い
    expect(textOf(part("talk-readonly", history())())).toContain("読むだけ");
    expect(all("form, textarea, input", history())).toEqual([]);
    expect(all("button", history()).map(textOf).filter((name) => /送る|送信|止める|停止|再開|削除|答える/.test(name))).toEqual([]);
    await press(() => link("戻る", history().closest<HTMLElement>("aside")!), ["click"]);
    await settle(() => void row());
  });
});

describe("停止中の会話へ送る（#3634）", () => {
  it("入力欄から送ると、再開を待つ理由が出て、取り下げると文が欄へ戻る", async () => {
    const world = worldOf();
    become(world, container({ state: "stopped" }));
    const inputId = id("inp", "0001");
    const row = (state: string) => ({ input_id: inputId, question_id: null, answers: ["続きをお願い"], state, created_at: new Date().toISOString(), ...(state === "pending" ? { held: heldInput("session_resuming") } : {}) });
    world.replies["local_inputs.create"] = () => {
      world.replies["local_inputs.list"] = listOf([row("pending")]);
      become(world, container({ state: "resuming" }));
      return { ok: true, item: { input_id: inputId } };
    };
    world.replies["local_inputs.withdraw"] = () => {
      world.replies["local_inputs.list"] = listOf([row("withdrawn")]);
      return { ok: true, item: { input_id: inputId, state: "withdrawn" } };
    };
    await openTalk(world);
    await shows(part("composer-resume"), "停止中です。送ると再開して渡します");
    await on(composer).fill("続きをお願い");
    await press(() => button("送る"), ["click"]);
    await received(() => expect(textOf(part("sent")())).toContain("再開しています。始まると渡します"));
    expect(sent(world, "local_inputs.create")).toEqual([expect.objectContaining({ container_id: SES, answers: ["続きをお願い"] })]);
    // 再開を指示するのは API で、フロントは重ねて指示しない
    expect(sent(world, "session_containers.resume")).toEqual([]);
    await press(() => button("送信を取り消す", part("sent")()), ["click"]);
    await settle(() => expect(composer().value).toBe("続きをお願い"));
  });
});

describe("中継が会話を切り替えたとき（#811）", () => {
  const reply = (key: string, text: string) => JSON.stringify({ type: "assistant", uuid: key, timestamp: "2026-01-02T01:00:01.000Z", message: { id: `m-${key}`, role: "assistant", model: "example-model", content: [{ type: "text", text }] } });
  const urlTo = (session: string) => urlOf().replace("organizer-1", session);
  const listed = (session: string) => () => link(/./, one(`.nd-sessions [data-local-session="${session}"]`));
  const recent = () => new Date().toISOString();
  const started = () => {
    const world = worldOf({ session: sessionRow({ name: "請求の直し", last_chunk_at: recent() }) });
    become(world);
    return world;
  };
  /** 前の会話が終わり、新しい ID の会話が引継ぎの文から始まる */
  function switchOver(world: LocalWorld, from: string, to: string, hour: number, text: string): void {
    const next = newWorld();
    pushLines(next, [humanLine(hour * 10).replace(`発言 ${hour * 10}`, "見本: ここまでの引継ぎ"), reply(`a-${hour}`, text)], `${String(hour).repeat(16)}-0`);
    world.chunksOf[to] = next.chunks;
    const begun = `2026-01-02T0${hour}:00:00.000Z`;
    const end = (row: Row) => (row["session_id"] === from ? { ...row, state: { kind: "ended", at: begun } } : row);
    world.session = end(world.session!);
    world.others = [...world.others.map(end), sessionRow({ session_id: to, name: "請求の直し", continues: from, started_at: begun, last_chunk_at: recent() })];
  }

  it("開いたまま切り替わると、区切りの 1 行と続きが出て、URL と名前は変わらず、一覧は 1 行のまま、続けて送れる", async () => {
    const world = await openTalk(started(), urlOf());
    switchOver(world, "organizer-1", "next-1", 1, "続きの応答");
    await received(() => expect(flow()).toMatch(/発言 1.*続きの応答/));
    await settle(() => expect(all('main .nd-chat-flow [data-kind="relay_switch"]').map(textOf)).toEqual([expect.stringContaining("文脈を整理して続けています")]));
    expect(url()).toBe(urlOf());
    expect(textOf(one("main h1"))).toContain("請求の直し");
    expect(composer().disabled).toBe(false);
    await settle(() => expect(all(".nd-sessions [data-local-session]").map((row) => row.dataset["localSession"])).toEqual(["next-1"]));
  });

  it("続けて切り替わった会話が、前の ID の URL でも今の ID の URL でも、同じ 1 本で先頭まで読める", async () => {
    const world = started();
    switchOver(world, "organizer-1", "next-1", 1, "1 回目の続き");
    switchOver(world, "next-1", "next-2", 2, "2 回目の続き");
    switchOver(world, "next-2", "next-3", 3, "3 回目の続き");
    for (const session of ["organizer-1", "next-3"]) {
      await openWorld(urlTo(session), world, { samples: false });
      await hears("3 回目の続き");
      for (const text of ["2 回目の続き", "1 回目の続き", "発言 1"]) {
        if (!flow().includes(text)) await readOlder();
        await hears(text);
      }
      expect(flow()).toMatch(/発言 1.*1 回目の続き.*2 回目の続き.*3 回目の続き/);
      expect(all('main .nd-chat-flow [data-kind="relay_switch"]')).toHaveLength(3);
    }
  });

  it("前の会話へ巻き戻って起動し直されると、開いたままでも、どの ID の URL でも、今動いている会話が出る（#1901）", async () => {
    const world = started();
    switchOver(world, "organizer-1", "next-1", 1, "巻き戻る前の応答");
    await openWorld(urlOf(), world, { samples: false });
    await hears("巻き戻る前の応答");
    // 同じ ID のまま --resume で起動し直され、続きを書く
    const again = "2026-01-02T03:00:00.000Z";
    world.session = { ...world.session, started_at: again, state: { kind: "working", at: again } };
    world.others = world.others.map((other) => ({ ...other, state: { kind: "ended", at: again } }));
    pushLines(world, [reply("b", "巻き戻った後の応答")]);
    await hears("巻き戻った後の応答");
    expect(url()).toBe(urlOf());
    await openWorld(urlTo("next-1"), world, { samples: false });
    await hears("巻き戻った後の応答");
    expect(composer().disabled).toBe(false);
  });

  it("止まっているセッションの途中の会話の URL から、一覧の初めの読み出しに失敗しても、最後に動いていた会話が出る（#1901）", async () => {
    const world = started();
    switchOver(world, "organizer-1", "next-1", 1, "1 回目の続き");
    switchOver(world, "next-1", "next-2", 2, "2 回目の続き");
    const again = "2026-01-02T03:00:00.000Z";
    const stopped = { place_state: "stopped", state: { kind: "ended", at: again } };
    world.session = { ...world.session, ...stopped, started_at: again };
    world.others = world.others.map((other) => ({ ...other, ...stopped }));
    pushLines(world, [reply("b", "巻き戻った後の応答")]);
    let failed = 0;
    world.replies["local_sessions.list"] = ({ state, session_id }: Row) => {
      if (state === "ended" && failed === 0) return (failed += 1), { ok: false, status: 503, reason: "unavailable" };
      const rows = [world.session, ...world.others];
      return listOf(session_id === undefined ? (state === "active" ? [] : rows) : rows.filter((row) => row!["session_id"] === session_id));
    };
    await openWorld(urlTo("next-1"), world, { samples: false });
    await settle(() => expect(failed).toBe(1));
    await hears("巻き戻った後の応答");
  });

  it("つながりの分からない会話では、停止中とも再開とも出さず、同じセッションで動いている会話へ移れる。セッションごと止まれば再開を案内する（#885）", async () => {
    const world = started();
    switchOver(world, "organizer-1", "next-1", 1, "動いている会話の応答");
    world.session = { ...world.session, container_id: SES };
    world.others = world.others.map((other) => ({ ...other, container_id: SES, continues: null }));
    world.replies["local_inputs.list"] = listOf([{ input_id: id("inp", "0001"), question_id: null, answers: ["待っている文"], state: "pending", created_at: recent() }]);
    become(world, container());
    const ended = urlOf().replace("dev-0", SES);
    await openTalk(world, ended);
    const dock = () => one("main .nd-composer");
    const go = () => link("動いている会話を開く", dock());
    await settle(() => void go());
    expect(textOf(dock())).toContain("待っている文");
    expect(textOf(dock())).not.toMatch(/停止中|再開/);
    expect(all('[data-control="resume"]')).toEqual([]);
    await press(go, ["click"]);
    await at(ended.replace("organizer-1", "next-1"));
    await hears("動いている会話の応答");
    expect(composer().disabled).toBe(false);
    become(world, container({ state: "stopped" }));
    await openTalk(world, ended);
    await shows(dock, "停止中のセッションです");
    expect(() => go()).toThrow();
  });

  it("前に開いたタブがあれば、一覧でも、前と今のどちらの URL でも、そのタブへ移るだけで、固定・位置・書きかけが残る（#1962）", async () => {
    const world = started();
    world.others = [sessionRow({ session_id: "other-1", name: "別の仕事", last_chunk_at: recent() })];
    const tabs = () => all('.nd-panels [data-layout-tab="chat"]');
    const names = () => settle(() => expect(tabs().map(textOf)).toEqual(["請求の直し", "別の仕事"]));
    await openTalk(world, urlOf());
    await on(composer).fill("書きかけの指示");
    await press(listed("other-1"));
    await names();
    switchOver(world, "organizer-1", "next-1", 1, "続きの応答");
    await received(() => void listed("next-1")());
    await press(listed("next-1"));
    await at(urlTo("next-1"));
    await hears("続きの応答");
    await names();
    expect([composer().value, tabs()[0]!.dataset["preview"]]).toEqual(["書きかけの指示", undefined]);
    for (const session of ["next-1", "organizer-1"]) {
      await openWorld(urlTo(session), world, { samples: false });
      await hears("続きの応答");
      await names();
      await settle(() => expect(composer().value).toBe("書きかけの指示"));
    }
    await openWorld(`${urlTo("next-1")}?panel=queue`, world, { samples: false });
    await shows(part("progress-of"), "請求の直し");
    await names();
  });
});

it("会話から頼まれた再起動は、判断資料のパネルで押すまで何も送らず、押すと再起動を送ってから回答する（#1494）", async () => {
  const asked = (approvalsGet as unknown as { normal: { item: Row }[] }).normal.map(({ item }) => item).find((item) => item["gate"] === "ask")!;
  const approval = String(asked["approval_id"]);
  const material = asked["material"] as { ask: Row };
  const option = (label: string) => ({ label, changes: "見本", compare: [], sample: null });
  const ask = { ...material.ask, source: "ndf-ask:session-restart", question: "このセッションを再起動するか", options: [option("再起動する"), option("再起動しない")], recommendation: { option: "再起動する", reason: "利用者が会話で頼んだ" } };
  const world = worldOf();
  Object.assign(world.replies, {
    "projects.list": projectsList.normal[0],
    "approvals.list": listOf((approvalsList as unknown as { normal: { items: Row[] }[] }).normal[0]!.items.filter((row) => row["approval_id"] === approval)),
    "approvals.get": { ok: true, item: { ...asked, place: { ...(asked["place"] as Row), machine_id: MACHINE, container_id: SES }, material: { ...material, ask } } },
    "approvals.answer": { ok: true, item: { approval_id: approval } },
  });
  accept(world, "restart");
  await openWorld(`${TALK}?panel=question&id=${approval}`, world, { samples: false });
  const answers = () => one("[data-restart-ask]");
  await shows(answers, "「再起動」を押すまで、セッションは止まりません");
  expect([sent(world, "session_containers.restart"), sent(world, "approvals.answer")]).toEqual([[], []]);
  await press(() => one('[data-control="restart"]', answers()), ["click"]);
  await settle(() => expect(sent(world, "approvals.answer")).toEqual([expect.objectContaining({ answer: "reply", reason: "再起動を始めました" })]));
  expect(sent(world, "session_containers.restart")).toEqual([IDS]);
  expect(world.calls.findIndex((call) => call.name === "session_containers.restart")).toBeLessThan(world.calls.findIndex((call) => call.name === "approvals.answer"));
  noDialog();
});
