import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueDigest } from "@nd-factory/contracts/front-states";
import { FRONT_STATUS_DIGESTS_MAX } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_CONTAINERS_MAX, type SessionQueue } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyOf } from "../src/conversations.ts";
import type { RefusalNotice } from "../src/refusal-notices.ts";
import { createArea } from "../src/run/areas/front-check.ts";
import type { RunBase } from "../src/run/base.ts";
import { createQueues, type QueuesDeps } from "../src/run/queues.ts";
import { type IssueFacts, newIssueFacts } from "../src/session-queues.ts";

// 動いているセッションのキューを 1 回分読む流れの、今の振る舞いの固定（現状固定テスト。期待値の根拠は、分ける前の実装の出力）。
// 1 つのコンテナの中の読み方は session-queues.test.ts、上限の割り振りの計算は concurrency.test.ts が受け持つ

const [A, B, C] = ["ses_a", "ses_b", "ses_c"];
/** 番号の形を確かめる所に渡す、本物と同じ形のセッションの ID */
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const queueOf = (concurrency: number): SessionQueue => ({ state: "running", concurrency, running: 1, runs: [], items: [], command: "supervisor" }) as unknown as SessionQueue;
type Found = { queue: SessionQueue | null; facts: IssueFacts; problems: string[] } | null;
type Asked = { readonly session_id: string; readonly facts: IssueFacts; readonly viewed: unknown };

let dir: string;
let listed: { session_id: string; state: string }[] | undefined;
/** 読む間に凍ったコンテナ */
let frozen: Set<string>;
let unmasked: Set<string>;
let read: (asked: Asked) => Found;
let asked: Asked[];
let allotted: { loads: { id: string; limit: number | null }[]; previous: Map<string, number>; last: string | null }[];
let limited: object[];
let logged: unknown[][];
/** 会話へ知らせたもの */
let told: RefusalNotice[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "run-queues-"));
  [listed, frozen, unmasked, asked, allotted, limited, logged, told] = [[], new Set(), new Set(), [], [], [], [], []];
  read = ({ facts }) => ({ queue: queueOf(2), facts, problems: [] });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const make = () => {
  const jobs = {
    read_queue: async (params: Asked): Promise<Found> => {
      asked.push(params);
      return read(params);
    },
    allot_slots: async ({ loads, previous, last }: (typeof allotted)[number]) => {
      allotted.push({ loads, previous: new Map(previous), last });
      return { limits: new Map(loads.map(({ id }) => [id, 5])), last: loads.at(-1)?.id ?? null };
    },
    limit_queue: async (params: object) => {
      limited.push(params);
      return "applied";
    },
  };
  const manager = { state: async () => ({ sessions: listed }), maskOf: async (id: string) => (unmasked.has(id) ? null : (text: string) => text), isPaused: async (id: string) => frozen.has(id) };
  const base = { dir, log: (...args: unknown[]) => void logged.push(args), now: () => 1_000, signal: undefined, status: { paused: false } };
  const deps = { docker: async () => ({ code: 1, stdout: "", stderr: "" }), sessions: { jobs, manager, isRunning: () => true }, notices: { reported: () => [] }, storage: { stage: () => "ok" }, readSoon: () => undefined, tellRefusal: async (notice: RefusalNotice) => void told.push(notice) };
  return createQueues(base as unknown as RunBase, deps as unknown as QueuesDeps);
};
type Queues = ReturnType<typeof make>;
const NOTHING_SENT = {} as never;
const running = (...ids: string[]) => ids.map((session_id) => ({ session_id, state: "running" }));
const paused = (...ids: string[]) => ids.map((session_id) => ({ session_id, state: "paused" }));
/** まだ送っていないキューの、セッションの ID */
const unsent = (queues: Queues): string[] => (queues.area.heartbeat?.()?.queues ?? []).map(({ session_id }) => session_id);
const titled = (title: string): IssueFacts => ({ ...newIssueFacts(), titles: new Map([[7, title]]) });
const savedIds = async (): Promise<string[]> => Object.keys(JSON.parse(await readFile(join(dir, "issue-titles.json"), "utf8")) as object);

describe("照らし（front-check.ts）へ渡すキュー", () => {
  it("最後に読んだキューの要約値を毎回載せ、送り直しを頼まれたら、変わっていなくても次の回に 1 回だけ送る", async () => {
    const queues = make();
    listed = running(A, B);
    await queues.read(1);
    const none = { unsettled: () => [] };
    const context = { base: { dir, logger: {}, muted: false, status: { paused: false } }, approvals: none, inputs: none, readings: { reportedAll: () => [], containerScan: null }, notices: { noticeKey: () => "", isGone: () => false }, queues };
    const front = await createArea(context as unknown as Parameters<typeof createArea>[0]);
    /** 応答に頼みを載せた 1 回。送ったキューの、セッションの ID を返す */
    const beat = (...front_fixes_wanted: object[]): string[] => {
      const body = { ...queues.area.heartbeat?.(), ...front.heartbeat?.() };
      expect(body.front_digests?.queues).toEqual([A, B].map((session_id) => ({ session_id, digest: queueDigest(queueOf(2)) })));
      for (const area of [queues.area, front]) area.heard?.({ front_fixes_wanted } as never, []);
      for (const area of [queues.area, front]) area.reported?.(body as never);
      return (body.queues ?? []).map(({ session_id }) => session_id);
    };
    const fix = { kind: "queue", session_id: A };
    // 送った回の応答で頼まれても、送り終えたことにしない
    expect([beat(fix), beat(), beat(fix), beat(), beat()]).toEqual([[A, B], [A], [], [A], []]);
  });

  it.each([
    { name: "上限ちょうどなら、全部ではない印を付けない", statuses: FRONT_STATUS_DIGESTS_MAX, plans: SESSION_CONTAINERS_MAX, partial: undefined },
    { name: "会話の状態が上限を超えると、切って印を付ける", statuses: FRONT_STATUS_DIGESTS_MAX + 1, plans: 0, partial: true },
    { name: "計画が上限を超えると、切って印を付ける", statuses: 0, plans: SESSION_CONTAINERS_MAX + 1, partial: true },
  ])("要約値は、$name", async ({ statuses, plans, partial }) => {
    const none = { unsettled: () => [] };
    const talks = Array.from({ length: statuses }, (_, n) => ({ containerId: SES, sessionId: `talk-${n}`, item: { container_id: SES, session_id: `talk-${n}`, status: {} } }));
    const readings = { reportedAll: () => talks, containerScan: { statuses: talks } };
    const notices = { noticeKey: (talk: (typeof talks)[number]) => keyOf(talk.containerId, talk.sessionId), isGone: () => false };
    const queues = { all: () => new Map(Array.from({ length: plans }, (_, n) => [`ses_${n}`, queueOf(2)])) };
    const context = { base: { dir, logger: {}, muted: false, status: { paused: false } }, approvals: none, inputs: none, readings, notices, queues };
    const digests = (await createArea(context as unknown as Parameters<typeof createArea>[0])).heartbeat?.().front_digests;
    expect(digests?.statuses).toHaveLength(Math.min(statuses, FRONT_STATUS_DIGESTS_MAX));
    expect(digests?.queues).toHaveLength(Math.min(plans, SESSION_CONTAINERS_MAX));
    expect(digests?.partial).toBe(partial);
  });
});

describe("キューを 1 回分読む", () => {
  it("サブリポジトリの理由を、API へ送るキューに載せ、そのセッションの会話へ知らせる（#3684）", async () => {
    const queues = make();
    listed = running(A, B);
    const sub_problems: SessionQueue["sub_problems"] = [{ repository: "acme/docs", code: "clone_failed", at: "2026-12-14T09:30:00.000Z" }];
    read = ({ session_id, facts }) => ({ queue: session_id === A ? { ...queueOf(2), sub_problems } : queueOf(2), facts, problems: [] });
    await queues.read(1);
    expect(queues.area.heartbeat?.()?.queues?.map(({ queue }) => queue.sub_problems)).toEqual([sub_problems, undefined]);
    expect(told).toMatchObject([{ sessionId: A }]);
  });

  it("変わったものがあれば真を返し、同じ値なら偽を返す", async () => {
    const queues = make();
    listed = running(A, B);
    expect([await queues.read(1), await queues.read(2)]).toEqual([true, false]);
    expect(unsent(queues)).toEqual([A, B]);
    read = ({ session_id, facts }) => ({ queue: queueOf(session_id === B ? 3 : 2), facts, problems: [] });
    expect(await queues.read(3)).toBe(true);
  });

  it("シークレットの値を読めないコンテナは読まず、読めなかったコンテナは前の値を残し、理由をログに残す", async () => {
    const queues = make();
    listed = running(A, B);
    await queues.read(1);
    asked = [];
    unmasked.add(A);
    read = ({ facts }) => ({ queue: null, facts, problems: ["timeout"] });
    expect(await queues.read(2)).toBe(false);
    expect(asked.map(({ session_id }) => session_id)).toEqual([B]);
    expect(unsent(queues)).toEqual([A, B]);
    expect(logged).toEqual([["session_queue_not_read", { session_id: B, reason: "timeout" }]]);
  });

  it("止まったコンテナの値は捨て、一時停止と、読む間に凍ったコンテナの値は残す。凍ったコンテナの理由はログに残さない", async () => {
    const queues = make();
    listed = running(A, B, C);
    read = ({ session_id }) => ({ queue: queueOf(2), facts: titled(session_id), problems: [] });
    await queues.read(1);
    listed = [...paused(A), ...running(B)];
    frozen.add(B);
    read = ({ facts }) => ({ queue: queueOf(9), facts, problems: ["timeout"] });
    expect(await queues.read(2)).toBe(false);
    expect([unsent(queues), [...queues.issueFacts.keys()], logged]).toEqual([[A, B], [A, B], []]);
    expect(await savedIds()).toEqual([A, B]);
  });

  it("一覧を読めなかった回は、題を残したまま、値だけを捨てる。次に動いたときは残した題から始める", async () => {
    const queues = make();
    listed = running(A);
    read = () => ({ queue: queueOf(2), facts: titled("残す題"), problems: [] });
    await queues.read(1);
    listed = undefined;
    expect(await queues.read(2)).toBe(false);
    expect([unsent(queues), [...queues.issueFacts.keys()], await savedIds()]).toEqual([[], [], [A]]);
    listed = running(A);
    await queues.read(3);
    expect(asked.at(-1)?.facts.titles).toEqual(new Map([[7, "残す題"]]));
    // 起動し直しても、残した題から始める
    await make().read(4);
    expect(asked.at(-1)?.facts.titles).toEqual(new Map([[7, "残す題"]]));
  });

  it("読む間に本体が変えた、シークレットを渡し直した時刻と置き場の外の会話は、本体のものを残す", async () => {
    const queues = make();
    listed = running(A);
    read = ({ facts }) => {
      const before = { ...facts, titles: new Map([[7, "読んだ題"]]), secretsAt: 0, talksOutside: new Set<string>() };
      queues.secretsPlaced(A);
      facts.talksOutside.add("talk");
      return { queue: queueOf(2), facts: before, problems: [] };
    };
    await queues.read(1);
    expect(queues.issueFacts.get(A)).toMatchObject({ titles: new Map([[7, "読んだ題"]]), secretsAt: 1_000, talksOutside: new Set(["talk"]) });
  });

  it("詳細を開いた実行は、そのセッションを読むときだけ渡す", async () => {
    const queues = make();
    listed = running(A, B);
    const viewed = { session_id: B, issue: 7 };
    queues.area.heard?.({ queue_run_viewed: viewed } as never, NOTHING_SENT);
    await queues.read(1);
    expect(asked.map((one) => one.viewed)).toEqual([null, viewed]);
  });

  it("上限を割り振って伝え、読めなかったコンテナは前の上限で数える。止まったコンテナに伝えた上限は忘れ、一時停止のものは覚えておく", async () => {
    const queues = make();
    queues.area.heard?.({ concurrency: { mode: "auto" } } as never, NOTHING_SENT);
    listed = running(A, B, C);
    await queues.read(1);
    expect(limited).toEqual([A, B, C].map((session_id) => ({ session_id, limit: 5, command: "supervisor" })));
    listed = [...running(A), ...paused(B)];
    read = ({ facts }) => ({ queue: null, facts, problems: [] });
    await queues.read(2);
    expect(allotted.at(-1)).toMatchObject({ loads: [{ id: A, limit: 2 }], previous: new Map([[A, 5], [B, 5]]), last: C });
    expect(limited).toHaveLength(3);
    // 動いているコンテナが無い回は割り振らないが、止まったコンテナの上限は忘れる
    listed = paused(B);
    await queues.read(3);
    expect(allotted).toHaveLength(2);
    listed = running(A, B);
    await queues.read(4);
    expect(allotted.at(-1)?.previous).toEqual(new Map([[B, 5]]));
  });
});
