import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld } from "../e2e/support/local-server.ts";
import { ANSWER, answeringWorld, CONTAINER, DETAILS, FIRST, IDS, type Id, MERGE, MERGE_TITLE, NAMES, OPEN, SECOND, twoSessions } from "../e2e/support/waiting-world.ts";
import { all, button, field, link, named, on, one, textOf } from "./support/app-dom.ts";
import { at, back, choose, closeTab, doublePress, homes, homeText, icon, isActive, KEPT, keys, kindTab, openSettings, panes, panesAre, press, talks, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, isKept, openApp, openWorld, received, settle } from "./support/whole-app.tsx";

// 承認待ちの詳細・進捗・実行の詳細のタブが、会話・URL・覚えた配置とどうつながるか（docs/nd-factory/panel-layout-waiting.md）を、フロントの全体を描いて確かめる。
// はみ出しと重なりは e2e/dock-panels.spec.ts、開く場所の決まりは dock-places.test.ts が見る

type Kind = keyof typeof IDS;
const TITLES = Object.fromEntries(Object.entries(IDS).map(([kind, id]) => [kind, String(DETAILS.find((item) => item["approval_id"] === id)!["title"])])) as Record<Kind, string>;
const itemUrl = (kind: Kind) => `/approvals?item=approval%3A${IDS[kind]}`;
const materialUrl = (kind: Kind, rest = "") => `${FIRST}?panel=${kind}&id=${IDS[kind]}${rest}`;
const PROGRESS = `${FIRST}?panel=queue`;
const RUN = `${FIRST}?panel=run&repo=-&issue=569`;

const bell = () => one('.nd-header [data-nav="waiting"]');
// 名前に件数が付くので、印で探す
const waitingIcon = () => one('.nd-activity-bar [data-activity-item="approvals"]');
const rows = () => all('.nd-side-approvals [data-section="waiting"] [data-row]');
const rowsAre = (count: number) => settle(() => expect(rows()).toHaveLength(count));
const row = (kind: Kind) => () => one(`.nd-side-approvals [data-row="${IDS[kind]}"] a`);
const details = () => all('.nd-panels [data-layout-tab="waiting"]');
const titlesAre = (...titles: string[]) => settle(() => expect(details().map(textOf)).toEqual(titles));
const detailTab = (kind: Kind) => () => one(`.nd-panels [data-layout-panel="waiting:approval:${IDS[kind]}"]`);
const isPreview = (tab: () => HTMLElement) => tab().dataset["preview"] === "true";
const detail = () => one('.nd-panels [data-panel-host="waiting"] [data-part="detail"]');
const reads = (kind: Kind) => settle(() => expect(textOf(one('[data-part="detail-head"]', detail()))).toContain(TITLES[kind]));
const chatTab = (id: Id) => () => one(`.nd-panels [data-layout-tab="chat"][data-layout-panel$="/${id}"]`);
const listed = (id: Id) => () => one(`.nd-sessions [data-local-session="${id}"] a`);
const composer = () => one(".nd-composer textarea") as HTMLTextAreaElement;
const progressIs = (text: string) => settle(() => expect(textOf(one('[data-part="progress-of"]'))).toBe(text));
const pin = () => one('[data-part="progress-pin"]');
const reason = () => field("理由", detail()) as HTMLTextAreaElement;
const runTab = (issue: number) => () => one(`.nd-panels [data-layout-panel="run:${CONTAINER}/-/%23${issue}"]`);
const runLink = (issue: number) => one(`[data-panel-host="progress"] [data-entry="-/#${issue}"] [data-part="row-detail"]`);
const runsAre = (...titles: string[]) => settle(() => expect(all('.nd-panels [data-layout-tab="run"]').map(textOf)).toEqual(titles));
const runPanel = (issue: number) => () => named("aside", new RegExp(`^実行の詳細: #${issue} `), one('.nd-panels [data-panel-host="run"]'));
const middleClose = (find: () => HTMLElement) => act(async () => void find().dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true })));

/** ベルから一覧をサイドバーに出す */
async function openList(world: LocalWorld = twoSessions()): Promise<LocalWorld> {
  await openWorld(FIRST, world);
  await talks("発言 1");
  await press(bell, ["click"]);
  await rowsAre(OPEN.length);
  return world;
}

/** ほかの端末が承認の依頼に答え、一覧からも消えた世界に替える */
function answeredElsewhere(world: LocalWorld): void {
  const answered = answeringWorld();
  answered.calls.push({ name: "approvals.answer", item: {} });
  for (const name of ["approvals.list", "approvals.get"] as const) world.replies[name] = answered.replies[name]!;
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(itemUrl("approval"), twoSessions());
  await until(() => void one("main [data-material]"), 50_000);
  await openSettings();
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

describe("承認待ちの一覧", () => {
  it("ベルからもアイコンからも、会話を見たままサイドバーに一覧を出す。件数はベルとアイコンでそろい、行は会話と同じペインのタブに開く", async () => {
    await openWorld(PROGRESS, twoSessions());
    await talks("発言 1");
    await on(composer).fill("書きかけの指示");
    const count = (within: () => HTMLElement) => textOf(one("[data-count]", within()));
    await settle(() => expect([count(bell), count(waitingIcon)]).toEqual(["3", "3"]));
    await press(bell, ["click"]);
    await rowsAre(OPEN.length);
    expect(url()).toBe(PROGRESS);
    await press(row("approval"));
    await at(itemUrl("approval"));
    await reads("approval");
    // 詳細は材料だけを出し、一覧はサイドバーに残す
    expect(all("[data-row]", detail())).toEqual([]);
    await panesAre(["side"], ["chat", "waiting"], ["progress"]);
    // 進捗へ移っても、詳細は選んだ行のまま見えている
    await press(kindTab("progress"));
    await at(PROGRESS);
    await reads("approval");
    await press(kindTab("chat"));
    expect(composer().value).toBe("書きかけの指示");
    await press(kindTab("waiting"));
    await at(itemUrl("approval"));
    await closeTab(kindTab("waiting"));
    await at(FIRST);
    await talks("発言 1");
    // 今の中身のアイコンを押すと畳む
    await press(waitingIcon);
    await settle(() => expect(all("#side")).toEqual([]));
  });

  it("一覧の URL を直に開くと、畳んだ配置を覚えていてもサイドバーに一覧を出し、開いていた詳細は会話の後ろのタブに残る", async () => {
    const world = await openList();
    await press(row("approval"));
    await reads("approval");
    await keys("b");
    await settle(() => expect(all("#side")).toEqual([]));
    await openWorld("/approvals", world);
    await rowsAre(OPEN.length);
    await talks("発言 1");
    await titlesAre(MERGE_TITLE);
    expect(isActive(kindTab("waiting"))).toBe(false);
    expect(all('.nd-panels [data-layout-tab="page"]')).toEqual([]);
    expect(url()).toBe("/approvals");
    await press(icon("セッション"));
    await settle(() => void listed("organizer-2")());
    expect(rows()).toEqual([]);
  });

  it("会話も詳細も開いていなければ、一覧から選ぶ案内を出し、詳細を閉じるとまた出す", async () => {
    await openWorld("/approvals", twoSessions());
    const guide = () => one('.nd-panels [data-guide="choose"]');
    await settle(() => expect(textOf(guide())).toBe("サイドバーの一覧から、回答や対処をするものを選んでください"));
    await press(row("approval"));
    await reads("approval");
    expect(all('.nd-panels [data-layout-tab="page"]')).toEqual([]);
    await back();
    await at("/approvals");
    await closeTab(kindTab("waiting"));
    await settle(() => void guide());
  });

  it("通知のリンクで詳細を直に開いても、サイドバーの中身も、畳んだかも変わらない。開いた通知は既読にする", async () => {
    const world = twoSessions();
    const notice_id = "ntc_01935b4e-7c2a-7d10-8f3e-000000000001";
    world.replies["notices.mark_read"] = { ok: true, item: { notice_id, read_at: "2026-01-02T03:10:00.000Z" } };
    const notice = `${itemUrl("approval")}&notice=${notice_id}&via=slack`;
    await openWorld(notice, world);
    await reads("approval");
    await settle(() => expect(world.calls.filter((c) => c.name === "notices.mark_read").map((c) => c.item)).toEqual([{ notice_id, via: "slack" }]));
    listed("organizer-1")();
    expect(rows()).toEqual([]);
    await keys("b");
    await settle(() => expect(all("#side")).toEqual([]));
    await openWorld(notice, world);
    await reads("approval");
    expect(all("#side")).toEqual([]);
  });
});

describe("承認待ちの詳細のタブ", () => {
  it("次の行を選ぶとプレビューのタブが入れ替わり、「戻る」で前の行へ戻る。行かタブのダブルクリックで固定すると並んで残り、開いている行はそのタブへ移る", async () => {
    await openList();
    await press(row("approval"));
    await reads("approval");
    await titlesAre(MERGE_TITLE);
    expect(isPreview(detailTab("approval"))).toBe(true);
    await settle(() => expect(document.activeElement).toBe(detail()));
    await press(row("question"));
    await reads("question");
    await titlesAre(TITLES.question);
    const marked = () => all('.nd-side-approvals a[aria-current="true"]').map((a) => a.closest<HTMLElement>("[data-row]")!.dataset["row"]);
    expect(marked()).toEqual([IDS.question]);
    await back();
    await reads("approval");
    await doublePress(detailTab("approval"));
    await settle(() => expect(isPreview(detailTab("approval"))).toBe(false));
    await doublePress(row("question"));
    await titlesAre(MERGE_TITLE, TITLES.question);
    await settle(() => expect(isPreview(detailTab("question"))).toBe(false));
    await press(row("verification"));
    await titlesAre(MERGE_TITLE, TITLES.question, TITLES.verification);
    await press(row("approval"));
    await reads("approval");
    await settle(() => expect(document.activeElement).toBe(detail()));
    expect(details()).toHaveLength(3);
    expect(marked()).toEqual([IDS.approval]);
    await closeTab(detailTab("approval"));
    await titlesAre(TITLES.question, TITLES.verification);
    expect(marked()).not.toContain(IDS.approval);
  });

  it("理由を書くか、検証依頼の手順に印を付けると固定し、書きかけは次の行を選んでも残る。選択肢を選ぶだけでは固定しない", async () => {
    await openList();
    await press(row("question"));
    await reads("question");
    await on(() => one('input[type="radio"]', detail())).click();
    expect(isPreview(detailTab("question"))).toBe(true);
    await press(row("approval"));
    await reads("approval");
    await titlesAre(MERGE_TITLE);
    await on(() => button("却下", detail())).click();
    expect(isPreview(detailTab("approval"))).toBe(true);
    await on(reason).fill("書きかけの理由");
    await settle(() => expect(isPreview(detailTab("approval"))).toBe(false));
    await press(row("verification"));
    await reads("verification");
    await on(() => one(".nd-verify-mark input", detail())).click();
    await settle(() => expect(isPreview(detailTab("verification"))).toBe(false));
    await press(row("question"));
    await titlesAre(MERGE_TITLE, TITLES.verification, TITLES.question);
    await press(detailTab("approval"));
    await reads("approval");
    await settle(() => expect(reason().value).toBe("書きかけの理由"));
  });

  it("読み直すと、開いていた詳細のタブと固定が残る。題は端末に覚えず、隠れたタブの依頼は、見るまで読まない", async () => {
    const world = await openList();
    await doublePress(row("approval"));
    await settle(() => expect(isPreview(detailTab("approval"))).toBe(false));
    await press(row("question"));
    await reads("question");
    await press(kindTab("chat"));
    await at(FIRST);
    await settle(() => expect(localStorage.getItem(KEPT)).toContain(`waiting:approval:${IDS.question}`));
    expect(localStorage.getItem(KEPT)).not.toContain(MERGE_TITLE);
    const before = world.calls.length;
    await openWorld(FIRST, world);
    await talks("発言 1");
    await titlesAre(MERGE_TITLE, TITLES.question);
    expect([isPreview(detailTab("approval")), isPreview(detailTab("question"))]).toEqual([false, true]);
    expect(world.calls.slice(before).filter((c) => c.name === "approvals.get")).toEqual([]);
    await press(detailTab("approval"));
    await reads("approval");
    await at(itemUrl("approval"));
  });

  it("サブペインへ動かすと会話と並び、次の詳細もそこに開く", async () => {
    await openList();
    await press(row("approval"));
    await reads("approval");
    await choose(kindTab("waiting"), "move-to-sub");
    await settle(() => expect(panes().at(-1)).toContain("waiting"));
    await talks("発言 1");
    await reads("approval");
    expect(await homeText(kindTab("waiting"))).toBe("承認待ちの詳細はサブペインに開きます");
    await settle(() => expect(homes()).toEqual({ waiting: "sub" }));
    // 動かしたタブは固定され、次の詳細はその隣に開く
    await press(row("question"));
    await titlesAre(MERGE_TITLE, TITLES.question);
    expect(panes().at(-1)!.filter((kind) => kind === "waiting")).toHaveLength(2);
    await talks("発言 1");
  });
});

describe("会話の資料の URL", () => {
  it("承認待ちの詳細で開き、資料のタブと根拠も引き継ぐ。会話のタブを押すと会話へ戻り、選ばずに閉じても詳細は残る", async () => {
    await openWorld(materialUrl("question", "&tab=evidence&ev=0"), twoSessions());
    const shown = () => settle(() => expect(textOf(detail())).toContain("src/env.ts:10-12"));
    await shown();
    const detailUrl = `${itemUrl("question")}&tab=evidence&ev=0`;
    await at(detailUrl);
    expect(one('[data-evidence="0"]', detail()).getAttribute("aria-current")).toBe("true");
    expect(isActive(kindTab("waiting"))).toBe(true);
    expect(panes()[1]).toEqual(["chat", "waiting"]);
    await press(kindTab("chat"));
    await at(FIRST);
    await talks("発言 1");
    await press(kindTab("waiting"));
    await shown();
    await middleClose(kindTab("chat"));
    await settle(() => expect(all('.nd-panels [data-layout-tab="chat"]')).toEqual([]));
    await shown();
    expect(url()).toBe(detailUrl);
  });

  it("会話のタブを閉じても書きかけの理由が残る。「質問する」は会話のタブへ移り、下書きを書きかけの後ろに足して、送らない", async () => {
    const world = twoSessions();
    await openWorld(materialUrl("approval"), world);
    await reads("approval");
    await on(() => button("却下", detail())).click();
    await on(reason).fill("書きかけの理由");
    await middleClose(kindTab("chat"));
    await settle(() => expect(all('.nd-panels [data-layout-tab="chat"]')).toEqual([]));
    expect(reason().value).toBe("書きかけの理由");
    const draft = `「${MERGE_TITLE}」の承認資料について質問です。`;
    for (const times of [1, 2]) {
      await on(() => button("質問する", detail())).click();
      await at(FIRST);
      await settle(() => expect(composer().value.split(draft)).toHaveLength(times + 1));
      await settle(() => expect(document.activeElement).toBe(composer()));
      expect(all('.nd-panels [data-layout-tab="chat"]')).toHaveLength(1);
      await press(kindTab("waiting"));
      await settle(() => expect(reason().value).toBe("書きかけの理由"));
    }
    expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
  });

  it("承認の理由を書きかけたまま、ほかの端末で回答が済んでも閉じず、答えと、書きかけの文の全文を写せる形で出す（#3564）", async () => {
    const world = await openList();
    await press(row("approval"));
    await reads("approval");
    await on(() => button("却下", detail())).click();
    const text = `書きかけの理由\n${"長い説明".repeat(100)}`;
    await on(reason).fill(text);
    answeredElsewhere(world);
    await received(() => expect(textOf(one("[data-answered]", detail()))).toContain("acme"));
    expect(all("textarea", detail())).toEqual([]);
    const kept = one('[data-part="kept-text"]', detail());
    expect(one(".nd-plain", kept).textContent).toBe(text);
    expect(named("button", "書きかけの文をコピー", kept)).toBeTruthy();
    // 一覧からも消え、依頼を読み直した後も残る
    await received(() => expect(rows()).toHaveLength(OPEN.length - 1));
    expect(one('[data-part="kept-text"] .nd-plain', detail()).textContent).toBe(text);
  });

  it("書きかけの理由を残したままページを読み直し、その間にほかの端末で回答が済んでいても、書きかけの文を出す（#3564）", async () => {
    const world = twoSessions();
    await openWorld(itemUrl("approval"), world);
    await reads("approval");
    await on(() => button("却下", detail())).click();
    await on(reason).fill("書きかけの理由");
    answeredElsewhere(world);
    await openWorld(itemUrl("approval"), world);
    await settle(() => expect(textOf(one('[data-part="kept-text"] .nd-plain', detail()))).toBe("書きかけの理由"));
  });

  it("質問の「質問する」は、ID・区分・対象の入った問い合わせの文を会話の入力欄に入れる（#3489）", async () => {
    await openWorld(itemUrl("question"), twoSessions());
    await reads("question");
    await on(() => button("質問する", detail())).click();
    await settle(() => expect(composer().value).toMatch(/^「.+」の承認資料について質問です。\n- ID: ([0-9a-f]{32})（全文は `ndf ask show \1` で読めます）\n- 区分: 質問\n- 対象: .+$/));
  });

  it("答え済みで一覧に無い依頼も、答えを出す", async () => {
    const world = twoSessions();
    world.replies["approvals.list"] = listOf([]);
    world.replies["approvals.get"] = { ok: true, item: { ...MERGE, state: "answered", delivery: "delivered", answer: ANSWER } };
    await openWorld(materialUrl("approval"), world);
    await settle(() => expect(textOf(one("[data-answered]", detail()))).toContain("acme"));
    expect(textOf(detail())).toContain(MERGE_TITLE);
  });

  it("見られない依頼では、題も材料も出さず、もう待っていないとだけ出す。ほかのタブへ移ると、そのタブは残さない", async () => {
    const world = twoSessions();
    world.replies["approvals.list"] = listOf([]);
    world.replies["approvals.get"] = { ok: false, status: 404, reason: "not_found" };
    await openWorld(materialUrl("approval"), world);
    await settle(() => expect(textOf(detail())).toBe("もう回答や対処を待っていません"));
    expect(textOf(document.body)).not.toContain(MERGE_TITLE);
    await titlesAre("承認待ちの詳細");
    await press(kindTab("chat"));
    await titlesAre();
    await talks("発言 1");
  });
});

describe("進捗と実行の詳細", () => {
  it("進捗はフォーカスした会話に合わせ、固定するとほかの会話へ移っても、読み直しても変わらない。固定を外すと今の会話に合わせる", async () => {
    const world = twoSessions();
    await openWorld(PROGRESS, world);
    await progressIs(`今見ている会話: ${NAMES["organizer-1"]}`);
    await doublePress(chatTab("organizer-1"));
    await press(listed("organizer-2"));
    await at(SECOND);
    await progressIs(`今見ている会話: ${NAMES["organizer-2"]}`);
    await press(chatTab("organizer-1"));
    await progressIs(`今見ている会話: ${NAMES["organizer-1"]}`);
    await press(pin, ["click"]);
    await press(chatTab("organizer-2"));
    await at(SECOND);
    await progressIs(`固定中: ${NAMES["organizer-1"]}`);
    // 固定した進捗から実行の詳細を開いても、見ている会話も固定も替わらない
    await press(() => runLink(569));
    await runsAre("#569 請求の一覧");
    await talks("発言 2");
    await press(kindTab("progress"));
    await progressIs(`固定中: ${NAMES["organizer-1"]}`);
    await press(chatTab("organizer-2"));
    await at(SECOND);
    await openWorld(SECOND, world);
    await talks("発言 2");
    await progressIs(`固定中: ${NAMES["organizer-1"]}`);
    await press(pin, ["click"]);
    await progressIs(`今見ている会話: ${NAMES["organizer-2"]}`);
  });

  it("実行の行を押すとサブペインのプレビューのタブで開き、次の実行と入れ替わる。固定すると並んで残り、開いている実行はそのタブへ移る", async () => {
    await openWorld(PROGRESS, twoSessions());
    await press(() => runLink(569));
    await at(RUN);
    await runsAre("#569 請求の一覧");
    expect(isPreview(runTab(569))).toBe(true);
    expect(textOf(one('[data-panel-host="run"] [data-part="run-session"]'))).toBe(`セッション: ${NAMES["organizer-1"]}`);
    await panesAre(["side"], ["chat"], ["progress", "run"]);
    await press(kindTab("progress"));
    await settle(() => expect(runLink(569).getAttribute("aria-current")).toBe("true"));
    await press(() => runLink(570));
    await runsAre("#570 請求の締め");
    // 間の、進捗のタブへ移ったことは履歴に積まない
    await back();
    await at(PROGRESS);
    await act(async () => window.history.forward());
    await settle(() => void runPanel(570)());
    await doublePress(runTab(570));
    await settle(() => expect(isPreview(runTab(570))).toBe(false));
    await press(kindTab("progress"));
    await press(() => runLink(569));
    await runsAre("#570 請求の締め", "#569 請求の一覧");
    await press(kindTab("progress"));
    await press(() => runLink(570));
    await settle(() => expect(document.activeElement).toBe(runPanel(570)()));
    await runsAre("#570 請求の締め", "#569 請求の一覧");
    await closeTab(runTab(570));
    await press(kindTab("progress"));
    await settle(() => expect(runLink(570).getAttribute("aria-current")).toBeNull());
  });

  it("帯の回答待ちは件数を出し、承認を待つ実行の詳細からは、その依頼の資料へ進める（#1432・#2095）", async () => {
    const world = twoSessions();
    const { queue: _queue, ...place } = (world.replies["session_queues.list"] as { items: Record<string, unknown>[] }).items[0]!;
    const time = "2026-01-02T00:00:00.000Z";
    const queue = {
      status_version: "1", state: "running", concurrency: 1, running: 1,
      items: [{ kind: "issue", repo: "api", github: "acme/api", name: "#34", result: "asking", reason: null, title: null, position: null, waits: null }],
      runs: [{ repo: "api", github: "acme/api", issue: 34, result: "waiting", step: "approve_merge", reason: null, pr: 9, usd: 0.4, started_at: time, updated_at: time, steps: null }],
    };
    world.replies["session_queues.list"] = listOf([{ ...place, queue }]);
    await openWorld(PROGRESS, world);
    await settle(() => expect(textOf(one('.nd-queue-band [data-group="answer"]'))).toBe(`回答待ち ${OPEN.length}`));
    // 会話には依頼の行を並べない（#1714）
    expect(all("[data-approval]")).toEqual([]);
    await press(() => one('[data-entry="api/#34"] a.nd-run-line'));
    await press(() => link(/承認資料を読む/, one('.nd-panels [data-panel-host="run"]')), ["click"]);
    await at(itemUrl("approval"));
    await reads("approval");
  });

  it("実行の詳細を開いても、同じセッションのキューを 2 度読まない", async () => {
    const world = twoSessions();
    await openWorld(PROGRESS, world);
    await press(() => runLink(569));
    await settle(() => void runPanel(569)());
    // 開いた実行を添えて読むのは、会話・進捗・詳細の 3 つが見えていても 1 回ずつ
    const own = () => world.calls.filter((c) => c.name === "session_queues.list" && c.item["session_id"] === CONTAINER && c.item["run"] !== undefined).length;
    await settle(() => expect(own()).toBeGreaterThan(0));
    for (let i = 0; i < 2; i += 1) {
      const before = own();
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
      await settle(() => expect(own()).toBeGreaterThan(before));
      await act(async () => new Promise((resolve) => void setImmediate(resolve)));
      expect(own()).toBe(before + 1);
    }
  });

  it("設定を開いても実行の詳細のパネルは残り、選ぶと URL がそのパネルへ移る。設定を閉じると前に見ていた所へ戻る", async () => {
    const world = twoSessions();
    await openWorld(RUN, world);
    await settle(() => void runPanel(569)());
    await openSettings();
    runPanel(569)();
    expect(all("#main")).toHaveLength(1);
    await press(kindTab("run"));
    await at(RUN);
    await press(kindTab("settings"));
    await at("/me");
    await closeTab(kindTab("settings"));
    await at(FIRST);
    await talks("発言 1");
    // 会話を開かず一覧だけを見ていたときは、一覧の URL へ戻る
    localStorage.removeItem(KEPT);
    await openWorld("/approvals", world);
    await rowsAre(OPEN.length);
    expect(all('.nd-panels [data-layout-tab="chat"]')).toEqual([]);
    await openSettings();
    await rowsAre(OPEN.length);
    await closeTab(kindTab("settings"));
    await at("/approvals");
    await settle(() => void one('[data-guide="choose"]'));
  });
});

describe("スマートフォンの幅", () => {
  beforeEach(() => widen(360));

  it("進捗も資料も会話の中に 1 つずつ開き、固定の切り替えは出さない。覚えた中身が承認待ちの一覧でも、セッションの一覧を出す", async () => {
    localStorage.setItem(KEPT, JSON.stringify({ version: 3, side: { open: true, width: 300, kind: "approvals" } }));
    await openWorld(materialUrl("approval"), twoSessions());
    const tabs = () => all('main .nd-panel-head [role="tab"]');
    await settle(() => expect(tabs().map(textOf)).toEqual(["進捗", "承認資料"]));
    await press(() => tabs()[0]!, ["click"]);
    await at(PROGRESS);
    await settle(() => expect(all("main .nd-panel")).toHaveLength(1));
    expect(all('[data-part="progress-pin"], .dv-dockview, .nd-panels')).toEqual([]);
    await openWorld(FIRST, twoSessions());
    await press(() => one('[data-nav="list"]'), ["click"]);
    await settle(() => void listed("organizer-1")());
    expect(all(".nd-side-approvals [data-row]")).toEqual([]);
  });

  it("通知から承認資料の URL を直に開いても、「一覧へ戻る」で一覧へ行ける。進捗から開いた実行の詳細は「進捗へ戻る」で戻る", async () => {
    await openWorld(materialUrl("approval"), twoSessions());
    await press(() => link("一覧へ戻る", one("main")), ["click"]);
    await at("/approvals");
    await settle(() => expect(all('main [data-section="waiting"] [data-row]')).toHaveLength(OPEN.length));
    await openWorld(PROGRESS, twoSessions());
    await press(() => one('main [data-entry="-/#569"] [data-part="row-detail"]'), ["click"]);
    await at(RUN);
    await press(() => link("進捗へ戻る", one("main")), ["click"]);
    await at(PROGRESS);
  });

  it("入口はヘッダーの 1 か所だけで、押すと一覧のページへ移る。ほかの端末で答えた分は、読み直すと件数から消える（#994）", async () => {
    const world = twoSessions();
    await openWorld(FIRST, world);
    await settle(() => expect(textOf(one("[data-count]", bell()))).toBe("3"));
    expect(all('[data-nav="waiting"]')).toEqual([bell()]);
    await press(bell, ["click"]);
    await at("/approvals");
    await settle(() => expect(bell().getAttribute("aria-current")).toBe("page"));
    world.replies["approvals.list"] = listOf([]);
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await settle(() => expect(all("[data-count]", bell())).toEqual([]));
  });

  describe("押した通知（#2290）", () => {
    let worker: EventTarget;
    beforeEach(() => {
      worker = new EventTarget();
      Object.defineProperty(navigator, "serviceWorker", { value: Object.assign(worker, { getRegistration: async () => undefined, ready: Promise.resolve({ active: null }) }), configurable: true });
    });
    afterEach(() => void Reflect.deleteProperty(navigator, "serviceWorker"));
    /** Service Worker が、押した通知の依頼を開くよう頼む */
    const pressNotice = (to = itemUrl("approval")) => act(async () => void worker.dispatchEvent(Object.assign(new Event("message"), { data: { type: "notice-open", url: `${window.location.origin}${to}` }, ports: [] })));

    it("移ると消える書きかけがあるページでは移らずに知らせ、「依頼へ移る」を押したときだけ移る", async () => {
      await openWorld("/me?item=profile", twoSessions());
      const name = () => field("表示名") as HTMLInputElement;
      await on(name).fill("書きかけの名前");
      await pressNotice();
      await settle(() => void button("依頼へ移る"));
      expect(document.body.textContent).toContain("書きかけの入力があります");
      expect(window.location.pathname).toBe("/me");
      expect(name().value).toBe("書きかけの名前");
      await on(() => button("依頼へ移る")).click();
      await at(materialUrl("approval"));
      await settle(() => expect(textOf(one("main"))).toContain(TITLES.approval));
    });

    it("別の会話を見ていても、依頼の出たセッションの会話とその依頼の詳細が開き、書きかけは残る。通知は既読にする（#3678）", async () => {
      widen();
      const notice_id = "ntc_01935b4e-7c2a-7d10-8f3e-000000000001";
      const world = twoSessions();
      world.replies["notices.mark_read"] = { ok: true, item: { notice_id, read_at: "2026-01-02T03:10:00.000Z" } };
      await openWorld(SECOND, world);
      await settle(() => void chatTab("organizer-2")());
      await on(composer).fill("書きかけの指示");
      // 一覧を読み終えてから押す
      await settle(() => expect(textOf(one("[data-count]", bell()))).toBe("3"));
      await pressNotice(`${itemUrl("question")}&notice=${notice_id}&via=web_push`);
      await reads("question");
      // 640 px 以上では、詳細の URL を「承認待ち・問い合わせ」の形にそろえ、会話はその横のタブに開く
      await at(`/approvals?item=${encodeURIComponent(`approval:${IDS.question}`)}&notice=${notice_id}&via=web_push`);
      await settle(() => void chatTab("organizer-1")());
      await settle(() => expect(world.calls.filter((c) => c.name === "notices.mark_read").map((c) => c.item)).toEqual([{ notice_id, via: "web_push" }]));
      await press(listed("organizer-2"));
      await at(SECOND);
      await settle(() => expect(composer().value).toBe("書きかけの指示"));
    });

    it.each([
      ["answered", "スマートフォン", 360],
      ["canceled", "スマートフォン", 360],
      ["answered", "PC", 1280],
      ["canceled", "PC", 1280],
    ] as const)("押す前に %s になった依頼は、%s の幅でもその結果を出す（#3678）", async (state, _name, width) => {
      widen(width);
      const world = twoSessions();
      const item = { ...MERGE, state, ...(state === "answered" ? { delivery: "delivered", answer: ANSWER } : {}) };
      world.replies["approvals.list"] = listOf([]);
      world.replies["approvals.get"] = { ok: true, item };
      await openWorld(SECOND, world);
      await settle(() => void composer());
      await pressNotice();
      const narrow = width === 360;
      await at(narrow ? materialUrl("approval") : itemUrl("approval"));
      const shown = () => (narrow ? one("main .nd-panel") : detail());
      await settle(() => expect(textOf(state === "answered" ? one("[data-answered]", shown()) : shown())).toContain(state === "answered" ? "acme" : "今の状態: 取り消し済み"));
      if (!narrow) chatTab("organizer-1")();
    });

    it("依頼の出たセッションが一覧に無いか、依頼を読めなければ、依頼の詳細だけを開く（#3678）", async () => {
      const world = twoSessions();
      world.replies["approvals.list"] = listOf([]);
      world.replies["approvals.get"] = { ok: true, item: { ...MERGE, place: { ...(MERGE["place"] as object), container_id: "dev-gone" } } };
      await openWorld(SECOND, world);
      await settle(() => void composer());
      await pressNotice();
      await at(itemUrl("approval"));
      world.replies["approvals.get"] = { ok: false, status: 404, reason: "not_found" };
      await openWorld(SECOND, world);
      await settle(() => void composer());
      await pressNotice();
      await at(itemUrl("approval"));
    });
  });
});

describe("検証依頼", () => {
  it("手順の印は開き直しても残り、「期待どおり」と答えると、一覧とベルの件数の両方から消える（#1007）", async () => {
    const world = answeringWorld("verification");
    await openWorld(itemUrl("verification"), world);
    // 印はページの記憶にも残るので、ほかのテストが触らない手順を使う
    const step = () => field(/手順 2 を済みにする$/, detail()) as HTMLInputElement;
    await on(step).click();
    await openWorld(itemUrl("verification"), world);
    await settle(() => expect(step().checked).toBe(true));
    await press(bell, ["click"]);
    await rowsAre(OPEN.length);
    await on(() => button("期待どおり", detail())).click();
    await rowsAre(OPEN.length - 1);
    await settle(() => expect(textOf(one("[data-count]", bell()))).toBe(String(OPEN.length - 1)));
    expect(world.calls.filter(({ name }) => name === "approvals.answer").map(({ item }) => item)).toMatchObject([{ approval_id: IDS.verification, answer: "as_expected" }]);
  });
});

describe("つながらない間（I4）", () => {
  // connection は、ダミーの mode がつながりを真似る値
  const DESIGN = "/p/prj_01935b4e-7c2a-7d10-8f3e-00000000a011/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002";
  const main = () => one("main");
  const waits = () => settle(() => expect(textOf(document.body)).toContain("確定待ち 1 件"));

  it("確定待ちは、取り下げると消えて、もう一度答えられる", async () => {
    await openApp(`${DESIGN}?connection=pending`);
    await waits();
    await settle(() => expect(textOf(main())).toContain("オンラインになってから確定"));
    await on(() => button("取り下げる", main())).click();
    await settle(() => expect(textOf(document.body)).not.toContain("確定待ち 1 件"));
    await settle(() => void button("承認", main()));
  });

  it("押した承認は確定待ちになり、開き直しても残る", async () => {
    await openApp(DESIGN);
    await settle(() => void button("承認", main()));
    // フロントは端末のデータへ置く前に読んだ値を先に出すので、写しが置かれるまで待つ
    await isKept("approval");
    await openApp(`${DESIGN}?connection=offline`);
    await on(() => button("承認", main())).click();
    await waits();
    await openApp(`${DESIGN}?connection=offline`);
    await waits();
    await settle(() => expect(textOf(main())).toContain("オンラインになってから確定"));
  });

  it("会話の「送る」は押せず、つながると使えることを添える", async () => {
    const TALK = "/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-1-a1b2c3/sessions/organizer-1";
    const send = () => button("送る", main()) as HTMLButtonElement;
    await openApp(TALK);
    await on(composer).fill("確かめ");
    await settle(() => expect(send().disabled).toBe(false));
    await isKept("local-messages");
    await openApp(`${TALK}?connection=offline`);
    await on(composer).fill("確かめ");
    expect(send().disabled).toBe(true);
    expect(textOf(document.getElementById(send().getAttribute("aria-describedby")!))).toBe("オンラインになると使えます");
  });
});
