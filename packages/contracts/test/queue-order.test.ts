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

  it("範囲の外の Issue と対の知らせが 100 件を超えても、順番待ちを始まる見込みの順に枠の残りまで残す（#3881）", () => {
    const notices = [
      ...Array.from({ length: 80 }, (_, n) => item("web", `#${n + 1000}`, "out_of_scope")),
      ...Array.from({ length: 24 }, (_, n) => item("web", `#${n + 2000} と #${n + 3000}`, "half_done", { kind: "pair" })),
    ];
    // 渡す並びは、始まる見込みの逆
    const queued = Array.from({ length: 57 }, (_, n) => item("web", `#${57 - n}`, "queued", { start_position: 57 - n }));
    const people = [item("web", "#101", "running"), item("web", "#102", "human_work"), item("web", "#103", "asking"), item("web", "#104", "stuck")];
    const picked = pickItems([...notices, ...queued, ...people], 60);
    expect(picked).toHaveLength(60);
    expect(namesOf(picked.filter(({ result }) => result === "queued").toReversed())).toEqual(Array.from({ length: 56 }, (_, n) => `web#${n + 1}`));
    expect(picked.filter(({ result }) => result !== "queued")).toEqual(people);
  });

  it.each(["running", "human_work", "asking", "approval_held", "unapproved", "escalated", "stuck", "repeated", "auth_stopped", "handed", "operation_answered", "answered", "on_hold", "disk_low", "disconnected"])(
    "%s は、リポジトリごとの先頭のほかの順番待ちより先に残す",
    (result) => {
      const items = [item("web", "#1", "queued", { position: 1 }), item("web", "#2", "queued", { position: 2 }), item("web", "#3", result)];
      expect(namesOf(pickItems(items, 2))).toEqual(["web#1", "web#3"]);
    },
  );

  it("表に無い状態の項目は、順番待ちより先に残さない（#3881）", () => {
    const items = [item("web", "#1", "brand_new_state"), item("web", "#2", "queued", { position: 1 }), item("web", "#3", "queued", { position: 2 }), item("docs", "#4", "constructor")];
    expect(namesOf(pickItems(items, 2))).toEqual(["web#2", "web#3"]);
  });

  it("同じ Issue の別の項目を残していれば、外した数に入れない", () => {
    const [locked, twin, other] = [item("web", "#1", "locked"), item("web", "#1", "queued"), item("web", "#2", "queued", { verifies: [9] })];
    expect(omittedItems([locked!, twin!, other!], [locked!])).toEqual([{ repo: "web", result: "queued", verifies: true, count: 1 }]);
  });
});

it("サブリポジトリの理由（sub_problems）を送らない前の版の nd ランタイムのキューも、今のとおり受ける（#3684）", () => {
  const before = { status_version: "1", state: "running", concurrency: 2, running: 0, items: [], runs: [] };
  expect(sessionQueue.parse(before)).toEqual(before);
  const sent = { ...before, sub_problems: [{ repository: "acme/docs", code: "clone_failed", at: "2026-12-14T09:30:00.000Z" }] };
  expect(sessionQueue.parse(sent)).toEqual(sent);
  expect(readTolerant(sessionQueue.omit({ sub_problems: true }), sent).data).toEqual(before);
});

it("前の版のフロントは、新しい nd ランタイムの足した項目（start_position・omitted）だけを落として、残りを今のとおり読む", () => {
  const before = sessionQueue.omit({ omitted: true }).extend({ items: queueItem.omit({ start_position: true }).array() });
  const queue = { status_version: "1", state: "running", concurrency: 2, running: 0, items: [item("web", "#1", "queued", { position: 1 })], runs: [] };
  const sent = { ...queue, items: queue.items.map((one) => ({ ...one, start_position: 3 })), omitted: [{ repo: "web", result: "queued", count: 4 }] };
  expect(sessionQueue.parse(sent)).toEqual(sent);
  expect(readTolerant(before, sent).data).toEqual(queue);
});
