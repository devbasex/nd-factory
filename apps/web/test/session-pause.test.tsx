// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { type LocalQuestion, localQuestionDigest } from "@nd-factory/contracts/local-question";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, ListRow, RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { withAttention } from "../src/screens/frame/bell-items.ts";
import type { NamedSessionRow } from "../src/screens/local/group-sessions.ts";
import { NO_KEPT_DRAFTS } from "../src/screens/local/kept-draft.ts";
import { delayReasonOf } from "../src/screens/local/message-delay.ts";
import { type QuestionAnswers, QuestionAnswer, QuestionAnswersContext } from "../src/screens/local/question-answer.tsx";
import { QueueBand } from "../src/screens/local/queue-band.tsx";
import { QueuePanelBody, RunDetailBody } from "../src/screens/local/queue-panel.tsx";
import type { QueueItem, SessionQueue } from "../src/screens/local/queue-view.ts";
import { placeSent } from "../src/screens/local/sent-rows.ts";
import { controlBlock, useSessionControl } from "../src/screens/local/session-control.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { byMachine, frozenAtOf, type ListedSession, listSessions } from "../src/screens/local/session-list.ts";
import { STATE_BADGES } from "../src/screens/local/session-nav.tsx";
import { ApprovalBody, type OpenApproval } from "../src/screens/shared/approval-answer.tsx";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { MARKS } from "../src/ui/status-badge.tsx";
import { click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// セッションの一時停止と再開（#3007・#3236。docs/nd-factory/session-pause.md の「フロント」と「文と答え」）。マシンの進みは、行を差し替えて描き直して表す

type Row = Record<string, unknown>;
type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type HeadProps = Parameters<typeof LocalSessionHead>[0];

const AT = new Date(NOW).toISOString();
const IDS = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410" };
const machineOf = (over: Row = {}) => ({ machine_id: IDS.machine_id, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], ...over }) as unknown as MachineRow;
const containerOf = (over: Row = {}) =>
  ({ ...IDS, project_id: "prj_a", repository: "acme/web", branch: null, name: null, short_id: 12, state: "running", step: null, problem: null, unsaved: null, consultation: null, created_at: AT, updated_at: AT, ...over }) as unknown as ContainerRow;
const TALK = { machine_id: IDS.machine_id, container_id: IDS.session_id, place: { name: "web" }, place_state: "running", session_id: "claude-1", agent_id: null, name: "acme-web", role: "organizer", started_at: AT, last_chunk_at: AT, status: null, open_questions: [], state: { kind: "working", at: AT } };
const talkOf = (over: Row = {}) => ({ ...TALK, ...over }) as unknown as NamedSessionRow;

const listed = (container: Row, { machine = {}, talk = {}, running = false, now = NOW }: { machine?: Row; talk?: Row; running?: boolean; now?: number } = {}): readonly ListedSession[] =>
  listSessions({ machines: [machineOf(machine)], sessions: [talkOf(talk)], containers: [containerOf(container)], queueRunning: new Set(running ? [`${IDS.machine_id}/${IDS.session_id}`] : []), now });

function Head({ client, over, machine, running }: { client: RouteClient<"R17">; over: Row; machine: Row; running: boolean }) {
  const container = containerOf(over);
  const control = useSessionControl({ client, io, container, machine: machineOf(machine), teamId: "team_a", returnTo: "/", reload: () => {} });
  const rest = { session: talkOf(), branch: null, state: "paused", ended: false, reload: () => {}, panelToggle: null, detailToggle: null, onScenarios: null } as unknown as HeadProps;
  return (
    <SessionFeedContext value={{ ...NO_FEED, rows: listed(over, { running }) }}>
      <LocalSessionHead {...rest} client={client} io={io} machine={machineOf(machine)} container={container} control={control} noticesDocked={false} />
    </SessionFeedContext>
  );
}

function show(over: Row, { machine = {}, running = false }: { machine?: Row; running?: boolean } = {}) {
  const accepted = () => ({ ok: true, item: IDS });
  const { client, calls } = clientOf({ "session_containers.pause": accepted, "session_containers.unpause": accepted, "session_containers.resume": accepted });
  const head = (row: Row) => <Head client={client as unknown as RouteClient<"R17">} over={row} machine={machine} running={running} />;
  const { host, rerender } = render(head(over));
  const menu = host.querySelector(".nd-head-menu")!;
  return {
    become: (row: Row) => rerender(head(row)),
    openMenu: () => click(menu.querySelector(".nd-menu-button")),
    /** 「⋯」の「セッション」のまとまりの項目 */
    items: () => [...menu.querySelectorAll('[role="group"]')].filter((group) => group.querySelector(".nd-menu-heading")?.textContent === "セッション").flatMap((group) => [...group.querySelectorAll(".nd-menu-name")].map((name) => name.textContent)),
    menuItem: (kind: string) => menu.querySelector<HTMLElement>(`[data-control="${kind}"]`),
    /** 見出しの右に置いたボタン */
    button: (kind: string) => host.querySelector<HTMLElement>(`.nd-local-actions > .nd-control-buttons [data-control="${kind}"]`),
    textOf: (part: string) => host.querySelector(`[data-part="${part}"]`)?.textContent ?? null,
    dialog: () => host.querySelector("dialog"),
    sent: () => calls.filter(({ name }) => name.startsWith("session_containers.")).map(({ name, item }) => [name, item]),
  };
}

beforeEach(() => {
  // jsdom には無い、送る前に取る排他ロック
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
afterEach(unmountAll);

describe("「⋯」からの一時停止と再開", () => {
  it("一時停止は「セッション」のまとまりに説明を添えて並び、確かめずにすぐ送る。途中は「一時停止しています」と出す", async () => {
    const head = show({ pausable: true });
    head.openMenu();
    expect(head.items()).toEqual(["再起動", "一時停止", "停止", "強制モード"]);
    expect(document.getElementById(head.menuItem("pause")!.getAttribute("aria-describedby")!)!.textContent).toBe("すぐ止まります。長く止めるなら停止");
    click(head.menuItem("pause"));
    await settle();
    expect([head.dialog(), head.sent()]).toEqual([null, [["session_containers.pause", IDS]]]);
    head.become({ state: "pausing", updated_at: new Date(NOW + 1).toISOString() });
    expect(head.textOf("control-progress")).toContain("一時停止しています");
  });

  it("API が pausable を返さない、動いているセッションには、一時停止の項目を出さない", () => {
    const head = show({});
    head.openMenu();
    expect(head.items()).toEqual(["再起動", "停止", "強制モード"]);
  });

  it("nd ランタイムが古くて一時停止できないだけなら、押せない項目に理由と、新しいタブで開く更新のリンクを添え、押しても送らない（#3656）", async () => {
    const head = show({ pause_outdated: true });
    head.openMenu();
    const pause = head.menuItem("pause")!;
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(pause.getAttribute("aria-describedby")!)!.textContent).toContain("nd ランタイムが古いです");
    const fix = document.querySelector<HTMLAnchorElement>('[data-machine-fix="outdated"]')!;
    expect([fix.getAttribute("href"), fix.target]).toEqual([`/me/machines?machine=${IDS.machine_id}&item=environment`, "_blank"]);
    click(pause);
    await settle();
    expect(head.sent()).toEqual([]);
  });

  it("一時停止中は再開と停止だけを並べ、「⋯」からも見出しの右からも、停止中からの再開でなく一時停止からの再開を確かめずに送る", async () => {
    const head = show({ state: "paused", paused_at: AT });
    head.openMenu();
    expect(head.items()).toEqual(["再開", "停止", "強制モード"]);
    expect(head.menuItem("give")).toBeNull();
    click(head.menuItem("unpause"));
    await settle();
    expect(head.button("resume")).toBeNull();
    click(head.button("unpause"));
    await settle();
    expect([head.dialog(), head.sent()]).toEqual([null, [["session_containers.unpause", IDS], ["session_containers.unpause", IDS]]]);
    head.become({ state: "unpausing", paused_at: AT, updated_at: new Date(NOW + 1).toISOString() });
    expect(head.textOf("control-progress")).toContain("再開しています");
    expect(head.button("unpause")).toBeNull();
  });

  it("停止中のセッションの再開は、一時停止からの再開にしない", () => {
    const head = show({ state: "stopped" });
    expect([head.button("resume") !== null, head.button("unpause")]).toEqual([true, null]);
  });

  it("再開に失敗して一時停止中に戻ったら、理由を出し、もう一度再開できる", () => {
    const head = show({ state: "paused", paused_at: AT, problem: { code: "unpause_failed", text: "" } });
    expect(head.textOf("control-problem")).toContain("一時停止から再開できませんでした");
    expect(head.button("unpause")).not.toBeNull();
  });

  it("PC がオフラインか、ディスクの空きを待つ間は、一時停止も再開も押せない", () => {
    const at = { online: true, teamId: null };
    expect((["pause", "unpause"] as const).map((kind) => controlBlock(kind, { ...at, machine: machineOf({ state: "offline" }) }))).toEqual(["local.start.block.offline", "local.start.block.offline"]);
    expect((["pause", "unpause"] as const).map((kind) => controlBlock(kind, { ...at, machine: machineOf({ containers: "storage_reserving" }) }))).toEqual(["local.start.block.storageReserving", "local.start.block.storageReserving"]);
    expect((["pause", "unpause"] as const).map((kind) => controlBlock(kind, { ...at, machine: machineOf() }))).toEqual([null, null]);
  });
});

describe("30 分を超えて止める場合の注意", () => {
  it.each([
    ["一時停止中で ndf run が流れていれば出す", "paused", true, true],
    ["一時停止中でも ndf run が流れていなければ出さない", "paused", false, false],
    ["動いている間は、ndf run が流れていても出さない", "running", true, false],
  ])("%s", (_name, state, running, expected) => {
    const head = show({ state, ...(state === "paused" ? { paused_at: AT } : {}) }, { running });
    expect(head.textOf("control-paused-run")?.includes("30 分を超えると") ?? false).toBe(expected);
    expect(head.textOf("control-paused")?.includes("再開すると、止めた所から続きます") ?? false).toBe(state === "paused");
  });
});

describe("一覧と見出しの状態", () => {
  const stateOf = (...given: Parameters<typeof listed>) => listed(...given)[0]!.state;

  it("会話の最後の状態にも、実行中の Issue にも、待っている承認にもよらず、一時停止中にする。凍らせている途中は、まだ動いている", () => {
    for (const kind of ["working", "waiting", "ended"]) expect(stateOf({ state: "paused" }, { talk: { state: { kind, at: AT } }, running: true })).toBe("paused");
    const asked = listed({ state: "paused" }, { talk: { state: { kind: "asking", at: AT }, open_questions: ["q_1"] } });
    const waiting = asked.map(({ key }) => ({ sessionKey: key })) as unknown as Parameters<typeof withAttention>[1];
    expect(withAttention(asked, waiting).map(({ state }) => state)).toEqual(["paused"]);
    expect([stateOf({ state: "pausing" }), stateOf({ state: "unpausing" })]).toEqual(["running", "paused"]);
  });

  it("停止中・失敗・状態の分からないものと、印も言葉も違う", () => {
    const faces = Object.values(STATE_BADGES).map(({ tone, labelKey }) => [MARKS[tone], labelKey] as const);
    const paused = STATE_BADGES.paused;
    expect(faces.filter(([mark]) => mark === MARKS[paused.tone])).toHaveLength(1);
    expect(faces.filter(([, key]) => key === paused.labelKey)).toHaveLength(1);
  });

  it("PC がつながっていれば、時間がたっても古い状態と言わず、途切れたら最後に確かめた時刻を添える", () => {
    const later = NOW + 60 * 60_000;
    expect(listed({ state: "paused" }, { now: later })[0]!.asOf).toBeNull();
    expect(listed({ state: "paused" }, { now: later, machine: { state: "offline" } })[0]!).toMatchObject({ state: "paused", asOf: AT });
  });

  it("起動中の数に数えず、停止中のまとまりにも入れない", () => {
    const [own] = byMachine([machineOf()], listed({ state: "paused" }));
    expect([own!.active, own!.live.length, own!.stopped.length]).toEqual([0, 1, 0]);
  });
});

describe("一時停止の間に送った文と答え（#3236）", () => {
  const HELD = "再開すると渡します";
  const { t } = createI18n("ja", "UTC", () => NOW);
  const input = (state: string, over: Row = {}) => ({ input_id: "inp_1", question_id: null, answers: ["続きもお願い"], state, created_at: AT, ...over }) as never;

  it.each(["pending", "claimed"])("送った文（%s）は会話の末尾に残り、送った直後から、応答の途中でも「再開すると渡します」と添える", (state) => {
    const session = talkOf();
    const rowOf = (held: boolean) => placeSent([], [input(state)], false, null, { now: NOW, working: true, stopped: false, held, delayReason: delayReasonOf({ machine: machineOf(), session, held }), wait: { block: null, refusal: null }, keys: new Map() }).tail[0]!;
    expect(rowOf(true).text).toBe("続きもお願い");
    expect(t(rowOf(true).mark.note!)).toContain(HELD);
    expect(t(rowOf(false).mark.note!)).not.toContain(HELD);
  });

  it("PC がオフラインなら、先に片付けることとして、PC がつながると渡すと出す", () => {
    expect(t(delayReasonOf({ machine: machineOf({ state: "offline" }), session: talkOf(), held: true }))).toContain("PC がつながると渡します");
  });

  it("質問への回答に添える。渡し終えた回答には添えない", () => {
    const questions: LocalQuestion[] = [{ question: "どちらにしますか", header: "", multiSelect: false, options: [{ label: "A", description: "" }] }] as never;
    const id = `${localQuestionDigest(questions)}-${NOW}`;
    const noteOf = (state: string, held: boolean) => {
      const answers: QuestionAnswers = { openQuestions: [id], inputs: [input(state, { question_id: id, answers: ["A"] })], online: true, held, busy: false, send: () => {}, withdraw: () => {}, draft: null, kept: NO_KEPT_DRAFTS };
      const { host } = render(<QuestionAnswersContext value={answers}><QuestionAnswer questions={questions}>問い</QuestionAnswer></QuestionAnswersContext>);
      expect(host.textContent).toContain("A");
      return host.querySelector('[data-part="answer-held"]')?.textContent ?? null;
    };
    expect(noteOf("pending", true)).toContain(HELD);
    expect([noteOf("pending", false), noteOf("delivered", true)]).toEqual([null, null]);
  });

  describe("承認の回答", () => {
    const FRAME: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };
    const SAMPLE = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map(({ item }) => item).find(({ gate, place }) => gate !== "ask" && place !== null)!;
    const shown = (state: string, delivery: string) => {
      const approval = {
        ...SAMPLE,
        place: { ...SAMPLE.place!, machine_id: IDS.machine_id, container_id: IDS.session_id },
        state: "answered",
        delivery,
        answer: { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: AT },
      } as unknown as Approval;
      const decision = { submit: () => {}, locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
      const open = { read: { kind: "rows", failedAt: null }, approval, decision } as unknown as OpenApproval;
      return render(
        <SessionFeedContext value={{ ...NO_FEED, containers: [containerOf({ state })] }}>
          <ApprovalBody open={open} io={io} frame={FRAME} />
        </SessionFeedContext>,
      ).host;
    };

    it.each(["pausing", "paused", "unpausing"])("%s の間は、答えを残し、渡していると言わずに「再開すると渡します」と出す", (state) => {
      const host = shown(state, "pending");
      expect(host.querySelector("[data-answered]")?.textContent).toContain("承認");
      expect(host.textContent).toContain(HELD);
      expect(host.textContent).not.toContain("実行へ渡しています");
    });

    it("動いているセッションの回答と、渡し終えた回答には出さない", () => {
      expect(shown("running", "pending").textContent).toContain("実行へ渡しています");
      expect(shown("running", "pending").textContent).not.toContain(HELD);
      expect(shown("paused", "delivered").textContent).not.toContain(HELD);
    });
  });
});

describe("一時停止中の進捗（#3236）", () => {
  const HOUR = 60 * 60_000;
  const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString();
  const item = (over: Row): QueueItem => ({ kind: "issue", repo: "acme-app", name: "#1", result: "running", reason: null, title: "一覧を直す", position: null, waits: null, ...over }) as unknown as QueueItem;
  const run = { repo: "acme-app", issue: 1, result: "running", step: "build", reason: null, pr: null, usd: 0, started_at: minutesAgo(12), updated_at: AT, steps: null };
  const release = { kind: "release", name: "patch", title: null, github: "acme/acme-app", release_progress: { step: "wait_ci", version: "0.4.1", pr: null, started_at: minutesAgo(5) } };
  const QUEUE = { status_version: "1", state: "running", concurrency: 2, running: 1, items: [item({}), item(release)], runs: [run] } as unknown as SessionQueue;
  const frozenAt = frozenAtOf(containerOf({ state: "paused", paused_at: AT }), null);
  const base = { queue: QUEUE, halted: false, search: "" };
  const panel = (now: number, at: string | null) => render(<QueuePanelBody {...base} receivedAt={AT} now={now} frozenAt={at} />).host;
  const elapsed = (host: HTMLElement) => ["row-elapsed", "release-elapsed"].map((part) => host.querySelector(`[data-part="${part}"]`)?.textContent);

  it("値が止まった時刻は止めた時刻で、無ければ値を受けた時刻。凍らせている途中と、動いているか停止中のセッションには無い", () => {
    const at = (over: Row) => frozenAtOf(containerOf(over), "2026-01-01T00:00:00.000Z");
    expect([at({ state: "paused", paused_at: AT }), at({ state: "unpausing" })]).toEqual([AT, "2026-01-01T00:00:00.000Z"]);
    expect(["pausing", "running", "stopped"].map((state) => at({ state, paused_at: AT }))).toEqual([null, null, null]);
  });

  it("帯とパネルと実行の詳細に、「一時停止中」と、止めた時点の値であることを出し、最後に読めた値を残す", () => {
    const parts = [
      render(<QueueBand {...base} session answers={null} onOpen={() => {}} frozenAt={frozenAt} />).host.querySelector('[data-group="frozen"]'),
      panel(NOW, frozenAt).querySelector('[data-part="queue-frozen"]'),
      render(<RunDetailBody {...base} repo="acme-app" name="#1" now={NOW} frozenAt={frozenAt} />).host.querySelector('[data-part="queue-frozen"]'),
    ];
    for (const part of parts) {
      expect(part?.querySelector('.nd-badge[data-tone="paused"]')?.textContent).toContain("一時停止中");
      expect(part?.textContent).toContain("止めた時点の値です");
      expect(part?.textContent).not.toMatch(/停止中(?<!一時停止中)|失敗|切断/);
    }
    expect(panel(NOW, frozenAt).querySelector('[data-entry="acme-app/#1"]')?.textContent).toContain("一覧を直す");
    expect(panel(NOW, null).querySelector('[data-part="queue-frozen"]')).toBeNull();
  });

  it("実行もリリースも、時間がたっても経過時間が増えない。動いている間は増える", () => {
    expect(elapsed(panel(NOW + HOUR, frozenAt))).toEqual(["12 分", "開始から 5 分"]);
    expect(elapsed(panel(NOW + HOUR, null))).toEqual(["1 時間", "開始から 1 時間"]);
  });

  it("実行の詳細の開始は、時間とともに進む「前」でなく時刻で出す", () => {
    const started = (at: string | null) => render(<RunDetailBody {...base} repo="acme-app" name="#1" now={NOW} frozenAt={at} />).host.querySelector(`time[datetime="${run.started_at}"]`)?.textContent;
    expect(started(null)).toContain("前");
    expect(started(frozenAt)).not.toContain("前");
  });

  it.each([
    ["ja", "送信を一時停止中", "一時停止中"],
    ["en", "Sending paused", "Paused"],
  ] as const)("PC が送信を一時停止しているときの案内（%s）は「%s」と言い、セッションの「%s」と分かれる", (locale, sending, session) => {
    const { t } = createI18n(locale, "UTC", () => NOW);
    for (const key of ["local.queue.own.problem.machine_offline", "local.queue.own.block.machine"] as const) expect(t(key)).toContain(sending);
    expect(t("local.list.state.paused")).toBe(session);
  });
});
