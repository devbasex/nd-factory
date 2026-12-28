import { describe, expect, it } from "vitest";
import { type QueueItem, type QueueRow, type SessionQueue } from "../src/screens/local/queue-view.ts";
import { progressOf, type QueueProgress, visibleQueues } from "../src/screens/mission/summary.ts";

// キューの進みと、見えるチームのキューへの絞り込み（考える材料が使う。docs/nd-factory/detail/mission-mode.md）

const RECENT = "2026-01-02T23:29:00.000Z";
const OLD = "2026-01-02T23:00:00.000Z";

const item = (name: string, result: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "acme-app", name, result, reason: null, title: null, position: null, waits: null, ...over });
const queueOf = (items: QueueItem[]): SessionQueue => ({ status_version: "1", state: "running", concurrency: 2, running: null, items, runs: [] });
const rowOf = (items: QueueItem[], session = "ses_1"): QueueRow => ({ machine_id: "mch_1", session_id: session, queue: queueOf(items), received_at: RECENT }) as unknown as QueueRow;

describe("キューの進み", () => {
  it("実行中・順番待ち・前工程待ちを順調に数え、承認待ちと失敗は数えない", () => {
    const progress = progressOf(rowOf([item("#1", "running"), item("#2", "queued"), item("#3", "asking"), item("#4", "stuck")]), false);
    expect(progress).toMatchObject({ key: "mch_1/ses_1", steady: 2, movable: 2 });
  });

  it("確認の Issue のうち、人の確認を待つものは、順調にも進められるものにも数えない。終わっていない Issue には、人の確認だけが残る元の Issue も数え、確認待ち（verifying）は数えない（#1659）", () => {
    const progress = progressOf(rowOf([item("#20", "human_work", { verifies: [9] }), item("#9", "human_work"), item("#14", "queued", { verifies: [9] }), item("#8", "verifying")]), false);
    expect(progress).toMatchObject({ steady: 1, movable: 1, open: 3 });
  });

  it("終わっていない Issue の数と、項目と実行が最後に動いた時刻を返す。時刻の分からない Issue があれば時刻は null", () => {
    const dated = rowOf([item("#1", "queued", { since: OLD }), item("#2", "blocked", { since: RECENT }), item("#3", "done", { since: "2026-01-02T23:29:30.000Z" })]);
    expect(progressOf(dated, false)).toMatchObject({ open: 2, movedAt: RECENT });
    expect(progressOf(rowOf([item("#1", "queued", { since: OLD }), item("#2", "queued")]), false)).toMatchObject({ open: 2, movedAt: null });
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
  });
  it("見えるプロジェクトの一覧に無いプロジェクトのキューも数えない", () => {
    expect(visibleQueues(queues, containers, [{ team_id: "team_seen" }, { team_id: "team_lost" }], projects.slice(0, 1))?.map((q) => q.key)).toEqual(["mch_1/ses_seen"]);
  });
  it("チームを読めていなければ 0 件と見せない", () => {
    expect(visibleQueues(queues, containers, null, projects)).toBeNull();
  });
});
