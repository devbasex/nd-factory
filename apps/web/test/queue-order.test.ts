import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { orderBlock } from "../src/screens/local/queue-order.tsx";
import { movedIndex, movedName, orderOf, type QueueItem, queueView, type SessionQueue, withOrders } from "../src/screens/local/queue-view.ts";

// 進捗のパネルの順番待ちの並び順（#1580）。動かし方・動かした並びの当て方・動かせる条件。値はどれも作り物

const queued = (name: string, position: number, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: null, position, waits: [{ kind: "slot", issues: [] }], ...over });
const queueOf = (items: QueueItem[], over: Partial<SessionQueue> = {}): SessionQueue => ({ command: "supervisor", status_version: "1", state: "running", concurrency: 2, running: 0, items, runs: [], order: true, ...over });
const waitingOf = (queue: SessionQueue) => queueView(queue).groups.waiting;

describe("並び順の動かし方", () => {
  it("先頭へ・1 つ上へ・1 つ下へ動かし、端からは動かさない", () => {
    const names = ["#1", "#2", "#3"];
    expect(movedName(names, "#3", "top")).toEqual(["#3", "#1", "#2"]);
    expect(movedName(names, "#2", "up")).toEqual(["#2", "#1", "#3"]);
    expect(movedName(names, "#2", "down")).toEqual(["#1", "#3", "#2"]);
    expect(movedName(names, "#1", "up")).toEqual(names);
    expect(movedName(names, "#3", "down")).toEqual(names);
    expect(movedName(names, "#9", "top")).toEqual(names);
  });

  it("ドラッグで落とした所へ動かす", () => {
    expect(movedIndex(["#1", "#2", "#3"], 0, 2)).toEqual(["#2", "#3", "#1"]);
    expect(movedIndex(["#1", "#2", "#3"], 2, 0)).toEqual(["#3", "#1", "#2"]);
  });
});

describe("順番待ちの行と、動かした並び", () => {
  it("スロットの空きを待つ Issue だけを動かせる行にし、回答の送信待ちのものは動かさない。ほかの PC が実行中のものは順番待ちに置かない（#1658）", () => {
    const rows = waitingOf(queueOf([queued("#1", 1), queued("#2", 2, { result: "locked" }), queued("#3", 3, { result: "answered" })]));
    expect(rows.map((row) => [row.name, row.orderable])).toEqual([
      ["#1", true],
      ["#3", false],
    ]);
  });

  it("動かした並びを、そのリポジトリの動かせる行の場所へ当て、ほかのリポジトリと動かせない行はそのまま置く", () => {
    const rows = waitingOf(queueOf([queued("#1", 1), queued("#7", 2, { repo: "docs" }), queued("#2", 3), queued("#3", 4, { result: "answered" }), queued("#4", 5)]));
    const shown = withOrders(rows, new Map([["web", ["#4", "#1", "#2"]]]));
    expect(shown.map((row) => row.name)).toEqual(["#4", "#7", "#1", "#3", "#2"]);
    expect(orderOf(shown, "web")).toEqual(["#4", "#1", "#2"]);
    expect(orderOf(shown, "docs")).toEqual(["#7"]);
  });

  it("動かした後に足された行は、動かした並びの後ろに元の順で置く", () => {
    const rows = waitingOf(queueOf([queued("#1", 1), queued("#2", 2), queued("#5", 3)]));
    expect(withOrders(rows, new Map([["web", ["#2", "#1"]]])).map((row) => row.name)).toEqual(["#2", "#1", "#5"]);
  });

  it("確認の Issue は、ほかの Issue と同じく順番待ちに並べて動かせ、確かめる元の番号の一覧を持つ。元の Issue は行に出さない（#1659）", () => {
    const view = queueView(queueOf([queued("#1", 1), queued("#9", 2, { verifies: [4, 5] }), { ...queued("#4", 3), result: "human_work", position: null, waits: null }]));
    expect(view.groups.waiting.map((row) => [row.key, row.verifies, row.orderable])).toEqual([
      ["web/#1", null, true],
      ["web/#9", [4, 5], true],
    ]);
    expect(view.hidden.map((row) => row.key)).toEqual(["web/#4"]);
  });
});

describe("人の確認を待つ確認の Issue（#1659）", () => {
  it("順番待ちの、動かせる行の後ろに置き、並び順は動かせない", () => {
    const rows = waitingOf(queueOf([{ ...queued("#20", 1), result: "human_work", waits: null, verifies: [4] }, queued("#1", 2), queued("#2", 3)]));
    expect(withOrders(rows, new Map([["web", ["#2", "#1"]]])).map((row) => [row.name, row.orderable])).toEqual([
      ["#2", true],
      ["#1", true],
      ["#20", false],
    ]);
  });
});

describe("並び順を動かせるとき", () => {
  const machine = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", state: "online", paused: false } as ListRow<"machines.list">;
  const container = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", state: "running" } as ListRow<"session_containers.list">;
  const base = { online: true, machine, container, halted: false, queue: queueOf([queued("#1", 1)]) };

  it("持ち主の、動いているセッションで、つながっていて、NDF が受けるときだけ動かせる", () => {
    expect(orderBlock(base)).toBeNull();
  });

  it.each([
    ["持ち主でない（自分のマシンの行が無い）", { machine: null }, "not_owner"],
    ["セッションのコンテナが見えない", { container: null }, "not_owner"],
    ["端末がオフライン", { online: false }, "offline"],
    ["マシンがつながっていない", { machine: { ...machine, state: "offline" } }, "machine"],
    ["マシンが一時停止中", { machine: { ...machine, paused: true } }, "machine"],
    ["セッションが止まった", { container: { ...container, state: "stopped" } }, "halted"],
    ["再開した後の値がまだ届いていない", { halted: true }, "halted"],
    ["並び順を受けない前の NDF", { queue: queueOf([queued("#1", 1)], { order: undefined }) }, "unsupported"],
    ["キューがまだ届いていない", { queue: null }, "unsupported"],
  ])("%sときは動かせない", (_name, over, block) => {
    expect(orderBlock({ ...base, ...over } as Parameters<typeof orderBlock>[0])).toBe(block);
  });
});
