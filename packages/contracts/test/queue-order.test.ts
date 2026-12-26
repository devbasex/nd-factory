import { describe, expect, it } from "vitest";
import { omittedItems, pickItems } from "../src/queue-order.ts";
import { type QueueItem, queueItem, sessionQueue } from "../src/rows/local.ts";
import { readTolerant } from "../src/tolerant.ts";

// キューの項目の絞り方（session-queues.md の「キューの項目の絞り方」）と、前の版との組。値はどれも作り物

const item = (repo: string, name: string, result: string, over: Partial<QueueItem> = {}): QueueItem => ({ kind: "issue", repo, name, result, reason: null, title: null, position: null, waits: null, ...over });
const namesOf = (items: readonly QueueItem[]): string[] => items.map(({ repo, name }) => `${repo}${name}`);

describe("キューの項目を絞る（#2625）", () => {
  it("実行中とマージ後の確認待ちだけで上限を超えても、順番待ちの先頭を残し、どのリポジトリからも取る", () => {
    const work = (repo: string) => ["#1", "#2", "#3"].map((name) => item(repo, name, "human_work"));
    const picked = pickItems([...work("web"), item("web", "#8", "queued", { position: 1 }), ...work("docs"), item("docs", "#9", "queued", { position: 1 })], 5);
    expect(namesOf(picked)).toEqual(["web#1", "web#2", "web#8", "docs#1", "docs#9"]);
  });

  it("条件を待つものと終わったものは、残りの枠にだけ入れる", () => {
    const items = [item("web", "#1", "done"), item("web", "#2", "blocked"), item("web", "#3", "queued", { position: 1 }), item("web", "#4", "running")];
    expect([2, 3].map((max) => namesOf(pickItems(items, max)))).toEqual([["web#3", "web#4"], ["web#2", "web#3", "web#4"]]);
  });

  it("同じ Issue の別の項目を残していれば、外した数に入れない", () => {
    const [locked, twin, other] = [item("web", "#1", "locked"), item("web", "#1", "queued"), item("web", "#2", "queued", { verifies: [9] })];
    expect(omittedItems([locked!, twin!, other!], [locked!])).toEqual([{ repo: "web", result: "queued", verifies: true, count: 1 }]);
  });
});

it("前の版のフロントは、新しい nd ランタイムの足した項目（start_position・omitted）だけを落として、残りを今のとおり読む", () => {
  const before = sessionQueue.omit({ omitted: true }).extend({ items: queueItem.omit({ start_position: true }).array() });
  const queue = { status_version: "1", state: "running", concurrency: 2, running: 0, items: [item("web", "#1", "queued", { position: 1 })], runs: [] };
  const sent = { ...queue, items: queue.items.map((one) => ({ ...one, start_position: 3 })), omitted: [{ repo: "web", result: "queued", count: 4 }] };
  expect(sessionQueue.parse(sent)).toEqual(sent);
  expect(readTolerant(before, sent).data).toEqual(queue);
});
