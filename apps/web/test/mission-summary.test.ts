import { describe, expect, it } from "vitest";
import type { BellItem } from "../src/screens/frame/bell-items.ts";
import { failuresOf, type QueueItem, type QueueRow, type SessionQueue } from "../src/screens/local/queue-view.ts";
import { frameModeOf, MODE_KEY, savedMode } from "../src/screens/mission/mode.ts";
import { isUrgent, missionStatus, type MissionSource, progressOf, type QueueProgress, visibleQueues } from "../src/screens/mission/summary.ts";

// ミッションモードの「動いているもの」の値と、端末に覚えるモード（docs/nd-factory/mission-mode.md）。画面での見え方は e2e/mission.spec.ts が見る

const NOW = Date.parse("2026-01-02T23:30:00.000Z");
const RECENT = "2026-01-02T23:29:00.000Z";
const OLD = "2026-01-02T23:00:00.000Z";

const item = (name: string, result: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "acme-app", name, result, reason: null, title: null, position: null, waits: null, ...over });
const queueOf = (items: QueueItem[]): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items, runs: [] });
const rowOf = (items: QueueItem[], session = "ses_1"): QueueRow => ({ machine_id: "mch_1", session_id: session, queue: queueOf(items), received_at: RECENT }) as unknown as QueueRow;

const bell = (over: Partial<BellItem> = {}): BellItem => ({
  kind: "approval",
  key: "approval:1",
  title: "設計の承認",
  session: "acme",
  machine: "pc",
  since: OLD,
  to: "/m/mch_1/c/ses_1/sessions/s1?panel=approval",
  sessionKey: "k",
  place: { machine_id: "mch_1", container_id: "ses_1", session_id: "s1" },
  about: { type: "approval", approvalId: "apr_1", projectId: "prj_1", gate: "design", issues: [], version: 1, estimate: null },
  ...over,
});

const machine = (heartbeat: string | null, state: "online" | "offline" = "online") => ({ machine_id: "mch_1", name: "acme-pc", state, last_heartbeat_at: heartbeat });
const source = (over: Partial<MissionSource> = {}): MissionSource => ({ bell: [], queues: [], machines: [machine(RECENT)], rows: [], now: NOW, ...over });

describe("キューの進み", () => {
  it("実行中・順番待ち・前工程待ちを順調に数え、承認待ちと失敗は数えない", () => {
    const progress = progressOf(rowOf([item("#1", "running"), item("#2", "queued"), item("#3", "asking"), item("#4", "stuck")]), false);
    expect(progress).toMatchObject({ key: "mch_1/ses_1", steady: 2, movable: 2 });
  });

  it("順番待ちに並ぶ確認の Issue のうち、人の確認を待つものは、順調にも進められるものにも数えない。終わっていない Issue には、行に出ない元の Issue も数える（#1659）", () => {
    const progress = progressOf(rowOf([item("#20", "human_work", { verifies: [9] }), item("#9", "human_work"), item("#14", "queued", { verifies: [9] })]), false);
    expect(progress).toMatchObject({ steady: 1, movable: 1, open: 3 });
  });

  it("終わっていない Issue の数と、項目と実行が最後に動いた時刻を返す。時刻の分からない Issue があれば時刻は null", () => {
    const dated = rowOf([item("#1", "queued", { since: OLD }), item("#2", "blocked", { since: RECENT }), item("#3", "done", { since: "2026-01-02T23:29:30.000Z" })]);
    expect(progressOf(dated, false)).toMatchObject({ open: 2, movedAt: RECENT });
    expect(progressOf(rowOf([item("#1", "queued", { since: OLD }), item("#2", "queued")]), false)).toMatchObject({ open: 2, movedAt: null });
  });
});

describe("急ぎの判断", () => {
  const queues: QueueProgress[] = [{ key: "mch_1/ses_1", steady: 0, movable: 0, open: 0, movedAt: null }];

  it("そのキューにほかに進められる Issue が無ければ急ぎ", () => {
    expect(isUrgent(bell(), queues)).toBe(true);
  });
  it("ほかに進められる Issue があれば、まとめて答えればよいもの", () => {
    expect(isUrgent(bell(), [{ key: "mch_1/ses_1", steady: 1, movable: 1, open: 0, movedAt: null }])).toBe(false);
  });
  it("キューの値が無く決められなければ、まとめて答えればよいもの", () => {
    expect(isUrgent(bell(), null)).toBe(false);
    expect(isUrgent(bell(), [])).toBe(false);
  });
  it("期限のあるブラウザーでの認証は、キューによらず急ぎ", () => {
    const about = { type: "browser", approval: { code: "ABCD", url: "https://example.com", command: "login", expires_at: "2026-01-03T00:00:00.000Z" } } as unknown as BellItem["about"];
    expect(isUrgent(bell({ kind: "browser", about, place: null }), null)).toBe(true);
  });
});

describe("任せて大丈夫と言えるか", () => {
  const running = { state: "running" as const, containerStopped: false, machine: {} as never, row: { machine_id: "mch_1" } as never };

  it("待つものも異常も無く、動いている PC から 3 分以内に届いていれば、任せて大丈夫", () => {
    const status = missionStatus(source({ queues: [{ key: "mch_1/ses_1", steady: 3, movable: 1, open: 0, movedAt: null }], rows: [running] }));
    expect(status).toMatchObject({ state: "calm", steady: 3, moving: true, lastAt: RECENT });
  });
  it("動いている PC から 3 分を超えて届いていなければ言い切らず、最後に届いた時刻を出す", () => {
    const status = missionStatus(source({ machines: [machine(OLD)], rows: [running] }));
    expect(status).toMatchObject({ state: "unknown", lastAt: OLD });
  });
  it("動いているものが無ければ、PC が止まっていても任せて大丈夫", () => {
    expect(missionStatus(source({ machines: [machine(OLD, "offline")] }))).toMatchObject({ state: "calm", moving: false });
  });
  it("待つものかキューを読めていなければ言い切らない", () => {
    expect(missionStatus(source({ bell: null })).state).toBe("unknown");
    expect(missionStatus(source({ queues: null })).state).toBe("unknown");
  });
  it("答えを待つものと異常を分け、急ぎを選ぶ", () => {
    const failure = bell({ kind: "failure", key: "failure:1", about: { type: "failure", reason: null, run: null, item: null } });
    const status = missionStatus(source({ bell: [bell(), failure], queues: [{ key: "mch_1/ses_1", steady: 0, movable: 0, open: 0, movedAt: null }] }));
    expect(status.state).toBe("attention");
    expect(status.waiting.map((i) => i.key)).toEqual(["approval:1"]);
    expect(status.abnormal.map((i) => i.key)).toEqual(["failure:1"]);
    expect(status.urgent.map((i) => i.key).sort()).toEqual(["approval:1", "failure:1"]);
  });
});

// 2026-12-16 の運用で「止まった」と続けて知らされた形（#770・#786）。重なる PR のマージの順番を待つ Issue が、20 分を超えて進まなかった
describe("待機と前工程待ちは異常にしない（#805）", () => {
  const LONG_AGO = "2026-01-02T23:05:00.000Z";
  const row = rowOf([
    item("#770", "queued", { waits: [{ kind: "slot", issues: [] }], position: 1, since: LONG_AGO }),
    item("#786", "blocked", { waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 770 }] }], since: LONG_AGO }),
    // NDF が止まったと返しても、先の Issue を待つだけのものは、人が打てる手が無い
    item("#787", "stuck", { reason: "20 分進んでいません", waits: [{ kind: "blocked_by", issues: [{ repo: "acme/app", number: 786 }] }], since: LONG_AGO }),
  ]);

  it("待機と前工程待ちは順調に数え、失敗にも異常にも数えない", () => {
    expect(progressOf(row, false)).toMatchObject({ steady: 2, movable: 1 });
    expect(failuresOf(row, false, NOW)).toEqual([]);
  });
  it("進まない時間が長くても、ほかに異常が無ければ任せて大丈夫と出す", () => {
    const status = missionStatus(source({ queues: [progressOf(row, false)] }));
    expect(status).toMatchObject({ state: "calm", steady: 2, abnormal: [], unreachable: [] });
  });
});

describe("つながらない PC（#805）", () => {
  const running = { state: "running" as const, containerStopped: false, machine: {} as never, row: { machine_id: "mch_1" } as never };

  it("動いているものがある PC から 3 分を超えて届かなければ、異常に出し、最後に届いた時刻を添える", () => {
    const status = missionStatus(source({ machines: [machine(OLD)], rows: [running] }));
    expect(status.unreachable).toEqual([{ machineId: "mch_1", name: "acme-pc", lastAt: OLD }]);
  });
  it("PC から届けば、異常は自分で消える", () => {
    expect(missionStatus(source({ machines: [machine(RECENT)], rows: [running] })).unreachable).toEqual([]);
  });
  it("動いているものが無い PC は、止まっていても異常にしない", () => {
    expect(missionStatus(source({ machines: [machine(OLD, "offline")] })).unreachable).toEqual([]);
  });
  it("つながらない PC は、キューの値が届かず決められないので急ぎにしない", () => {
    const status = missionStatus(source({ machines: [machine(OLD)], rows: [running], queues: [{ key: "mch_1/ses_1", steady: 1, movable: 0, open: 0, movedAt: null }] }));
    expect(status.urgent).toEqual([]);
  });
});

describe("急ぎの条件は判断と異常で同じ（#805）", () => {
  it("答えを待つものと異常の全部に同じ isUrgent を当てて、急ぎを選ぶ", () => {
    const queues: QueueProgress[] = [
      { key: "mch_1/ses_1", steady: 0, movable: 0, open: 0, movedAt: null },
      { key: "mch_1/ses_2", steady: 2, movable: 1, open: 0, movedAt: null },
    ];
    const at = (container: string) => ({ machine_id: "mch_1", container_id: container, session_id: "s" });
    const items = [
      bell({ key: "approval:stuck", place: at("ses_1") }),
      bell({ key: "approval:moving", place: at("ses_2") }),
      bell({ kind: "failure", key: "failure:stuck", place: at("ses_1"), about: { type: "failure", reason: "落ちた", run: null, item: null } }),
      bell({ kind: "failure", key: "failure:moving", place: at("ses_2"), about: { type: "failure", reason: "落ちた", run: null, item: null } }),
      bell({ kind: "login", key: "login:1", place: null, about: { type: "login" } }),
    ];
    const status = missionStatus(source({ bell: items, queues }));
    expect(status.urgent.map((i) => i.key)).toEqual(items.filter((i) => isUrgent(i, queues)).map((i) => i.key));
    expect(status.urgent.map((i) => i.key)).toEqual(["approval:stuck", "failure:stuck"]);
    expect(status.abnormal.map((i) => i.key)).toEqual(["failure:stuck", "failure:moving", "login:1"]);
  });
});

describe("見えてはいけないチームとプロジェクト", () => {
  const queues: QueueProgress[] = [
    { key: "mch_1/ses_seen", steady: 2, movable: 2, open: 0, movedAt: null },
    { key: "mch_1/ses_lost", steady: 5, movable: 5, open: 0, movedAt: null },
  ];
  const containers = [
    { machine_id: "mch_1", session_id: "ses_seen", project_id: "prj_seen" },
    { machine_id: "mch_1", session_id: "ses_lost", project_id: "prj_lost" },
  ];
  const projects = [
    { project_id: "prj_seen", team_id: "team_seen" },
    { project_id: "prj_lost", team_id: "team_lost" },
  ];

  it("席の無いチームのプロジェクトのキューは、件数に数えない", () => {
    const visible = visibleQueues(queues, containers, [{ team_id: "team_seen" }], projects);
    expect(visible?.map((q) => q.key)).toEqual(["mch_1/ses_seen"]);
    expect(missionStatus(source({ queues: visible })).steady).toBe(2);
  });
  it("見えるプロジェクトの一覧に無いプロジェクトのキューも数えない", () => {
    expect(visibleQueues(queues, containers, [{ team_id: "team_seen" }, { team_id: "team_lost" }], projects.slice(0, 1))?.map((q) => q.key)).toEqual(["mch_1/ses_seen"]);
  });
  it("チームを読めていなければ 0 件と見せない", () => {
    expect(visibleQueues(queues, containers, null, projects)).toBeNull();
  });
});

describe("端末に覚えるモード", () => {
  const read = (value: string | null) => savedMode(() => ({ getItem: (key) => (key === MODE_KEY ? value : null), setItem: () => {} }));

  it("切り替えたことの無い端末はチャットモード", () => {
    expect(read(null)).toBe("chat");
  });
  it("覚えた値がミッションならミッションモード", () => {
    expect(read("mission")).toBe("mission");
  });
  it("知らない値と読めない端末はチャットモード", () => {
    expect(read("focus")).toBe("chat");
    expect(
      savedMode(() => {
        throw new Error("denied");
      }),
    ).toBe("chat");
  });
  it("会話はミッションモードでもチャットモードの枠で開く", () => {
    expect(frameModeOf("mission", "R17")).toBe("chat");
    expect(frameModeOf("mission", "R2")).toBe("mission");
  });
});
