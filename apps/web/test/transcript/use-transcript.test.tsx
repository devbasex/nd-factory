// @vitest-environment jsdom
import { act, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESPONSE_TIMEOUT_MS } from "../../src/offline/deadline.ts";
import { forgetFrontFailures, frontFailures } from "../../src/offline/front-failures.ts";
import type { WorkerReply, WorkerRequest } from "../../src/transcript/engine.ts";
import type { ChunkIn, DisplayUnit } from "../../src/transcript/types.ts";
import { useTranscript, type UseTranscript, type WorkerLike } from "../../src/transcript/use-transcript.ts";
import { render, unmountAll } from "../support/render.tsx";

// 現状固定。会話の Worker とのつなぎ（要求の順・まとめ・答えの渡し方・落ちたときと外れたとき）を、分ける前の動きで固定する（#3392）。
// Worker の無い環境の動きは local-session.test.tsx が見る

type FakeWorker = WorkerLike & { readonly posted: WorkerRequest[]; terminated: number };

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  forgetFrontFailures();
});

const chunk = (seq: number): ChunkIn => ({ seq, fileId: "f-0", generation: 0, startOffset: seq, length: 1, body: new Uint8Array([seq]), gapReason: null });
const units = (stream: string, over: Partial<Extract<WorkerReply, { type: "units" }>> = {}): WorkerReply => ({ type: "units", stream, units: [], oldestSeq: 1, hasOlder: true, trimmedBefore: null, trimmedAfter: null, reload: [], ...over });
const REF = {} as never;

function setup() {
  const made: FakeWorker[] = [];
  const createWorker = (): WorkerLike => {
    const posted: WorkerRequest[] = [];
    const worker: FakeWorker = { posted, terminated: 0, postMessage: (message) => void posted.push(message), terminate: () => void (worker.terminated += 1), onmessage: null, onerror: null };
    made.push(worker);
    return worker;
  };
  const held: { current: UseTranscript | null } = { current: null };
  function Harness() {
    const transcript = useTranscript("a", { createWorker });
    useEffect(() => {
      held.current = transcript;
    });
    return null;
  }
  render(<Harness />);
  const reply = (data: WorkerReply, at = 0) => act(async () => made[at]!.onmessage?.({ data }));
  const crash = (at = 0) => act(async () => made[at]!.onerror?.(new Event("error")));
  return { made, reply, crash, now: () => held.current! };
}

/** 状態を変える呼び出しを始め、答えは待たずに返す */
async function start<T>(call: () => Promise<T>): Promise<{ readonly done: Promise<T> }> {
  let done!: Promise<T>;
  await act(async () => {
    done = call();
  });
  return { done };
}

describe("会話の Worker とのつなぎ", () => {
  it("送るときに例外が投げられると、待っている側へ失敗を返し、次の要求は送る（#3593）", async () => {
    vi.useFakeTimers();
    const w = setup();
    const opened = await start(() => w.now().append([chunk(1)]));
    await w.reply(units("main"));
    await opened.done;
    const post = vi.spyOn(w.made[0]!, "postMessage").mockImplementationOnce(() => {
      throw new Error("送れない");
    });
    const failed = await start(() => w.now().append([chunk(2)]).then(() => "読めた", () => "失敗"));
    expect(await failed.done).toBe("失敗");
    expect(frontFailures().failures).toMatchObject([{ operation: "transcript_worker.append", status: 0, reason: "send_failed" }]);

    const next = await start(() => w.now().append([chunk(2)]));
    await w.reply(units("main", { reload: ["f-2"] }));
    expect(await next.done).toEqual(["f-2"]);
    expect(post).toHaveBeenCalledTimes(2);
    // 送れなかった要求の期限が残って、動いている Worker を落とさない
    await act(async () => void (await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS)));
    expect(w.made[0]!.terminated).toBe(0);
  });

  it("使うまで Worker を作らず、前の答えを受けてから次を送る。待つ間に来た同じ流れの append は 1 つにまとめ、同じ答えを返す", async () => {
    const w = setup();
    expect(w.made).toHaveLength(0);
    const first = await start(() => w.now().append([chunk(1)]));
    const second = await start(() => w.now().append([chunk(2)]));
    const third = await start(() => w.now().append([chunk(3)], true));
    const older = await start(() => w.now().prepend([chunk(0)]));
    expect(w.made[0]!.posted).toEqual([{ type: "append", stream: "main", chunks: [chunk(1)] }]);

    await w.reply(units("main", { reload: ["f-1"] }));
    expect(await first.done).toEqual(["f-1"]);
    expect(w.made[0]!.posted.slice(1)).toEqual([{ type: "append", stream: "main", chunks: [chunk(2), chunk(3)], caughtUp: true }]);

    await w.reply(units("main", { reload: ["f-2"] }));
    expect(await Promise.all([second.done, third.done])).toEqual([["f-2"], ["f-2"]]);
    expect(w.made[0]!.posted.slice(2)).toEqual([{ type: "prepend", stream: "main", chunks: [chunk(0)] }]);
    await w.reply(units("main"));
    expect(await older.done).toBeUndefined();
  });

  it("届いた単位と読み込みの状態を流れごとに持ち、空にすると答えを待たずに消える", async () => {
    const w = setup();
    const unit = { key: "u-1" } as unknown as DisplayUnit;
    const sub = w.now().openStream("agent-1");
    const seen: (readonly DisplayUnit[])[] = [];
    const off = sub.subscribe((next) => void seen.push(next));
    void (await start(() => sub.append([chunk(1)])));
    await w.reply(units("agent-1", { units: [unit], oldestSeq: 5, trimmedBefore: 4, trimmedAfter: 9 }));
    expect(sub.view()).toEqual({ units: [unit], oldestSeq: 5, hasOlder: true, trimmedBefore: 4, trimmedAfter: 9 });
    expect(w.now()).toMatchObject({ units: [], oldestSeq: null, hasOlder: false });

    await (await start(() => sub.reset())).done;
    expect(sub.view().units).toEqual([]);
    expect(seen).toEqual([[], [unit], []]);
    await act(async () => off());
    expect(w.made[0]!.posted.slice(1)).toEqual([{ type: "reset", stream: "agent-1" }, { type: "close", stream: "agent-1" }]);
  });

  it("画像と元の行は、列に並べず番号で引き当て、届いた順によらず渡す。知らない番号の答えは捨てる", async () => {
    const w = setup();
    void (await start(() => w.now().append([chunk(1)])));
    const image = await start(() => w.now().images.load(REF));
    const source = await start(() => w.now().sources.load(REF));
    expect(w.made[0]!.posted.slice(1)).toMatchObject([{ type: "image", stream: "main", id: 1 }, { type: "source", stream: "main", id: 2 }]);
    const blob = new Blob(["x"]);
    await w.reply({ type: "source", id: 99, lines: ["別"] });
    await w.reply({ type: "source", id: 2, lines: ["行"] });
    await w.reply({ type: "image", id: 1, blob });
    expect(await source.done).toEqual(["行"]);
    expect(await image.done).toBe(blob);
  });

  it("落ちると、待っているものを空の答えで終え、持っていた単位を捨てて作り直す。前の Worker の答えと失敗は受けない", async () => {
    const w = setup();
    void (await start(() => w.now().append([chunk(1)])));
    await w.reply(units("main", { units: [{ key: "u-1" } as unknown as DisplayUnit] }));
    const sent = await start(() => w.now().append([chunk(2)]));
    const queued = await start(() => w.now().prepend([chunk(0)]));
    const source = await start(() => w.now().sources.load(REF));
    const image = await start(() => w.now().images.load(REF).catch((error: Error) => error.message));

    await w.crash();
    expect(await Promise.all([sent.done, queued.done, source.done, image.done])).toEqual([[], undefined, null, "画像を読めない"]);
    expect(w.now()).toMatchObject({ units: [], epoch: 1, failed: true });
    expect(w.made.map(({ terminated, posted }) => [terminated, posted.length])).toEqual([[1, 4], [0, 0]]);

    await w.reply(units("main", { oldestSeq: 7 }));
    await w.crash();
    expect([w.now().oldestSeq, w.now().epoch, w.made.length]).toEqual([null, 1, 2]);
    void (await start(() => w.now().append([chunk(1)])));
    await w.reply(units("main", { oldestSeq: 8 }), 1);
    expect(w.now()).toMatchObject({ oldestSeq: 8, failed: false, epoch: 1 });
  });

  it("期限までに答えないと、落ちたときと同じく作り直し、要求の種類だけを失敗の記録に残す。答えた要求の期限は残らない（#3469）", async () => {
    vi.useFakeTimers();
    const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const w = setup();
    void (await start(() => w.now().append([chunk(1)])));
    await w.reply(units("main"));
    await advance(RESPONSE_TIMEOUT_MS);
    expect(w.made).toHaveLength(1);

    const sent = await start(() => w.now().append([chunk(2)]));
    await advance(RESPONSE_TIMEOUT_MS - 1);
    expect(w.made).toHaveLength(1);
    await advance(1);
    expect(await sent.done).toEqual([]);
    expect(w.now()).toMatchObject({ units: [], epoch: 1, failed: true });
    expect(w.made.map(({ terminated }) => terminated)).toEqual([1, 0]);
    expect(frontFailures().failures.map(({ operation, status, reason, count }) => ({ operation, status, reason, count }))).toEqual([{ operation: "transcript_worker.append", status: 0, reason: "timeout", count: 1 }]);
  });

  it("裏にいてタイマーが進まなかったときも、見える状態へ戻ると、経った時間で期限を確かめる（#3469）", async () => {
    vi.useFakeTimers();
    const w = setup();
    const sent = await start(() => w.now().append([chunk(1)]));
    vi.setSystemTime(Date.now() + RESPONSE_TIMEOUT_MS);
    expect(w.made).toHaveLength(1);
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(await sent.done).toEqual([]);
    expect(w.made).toHaveLength(2);
  });

  it("外れると Worker を終え、待っているものを空の答えで終える", async () => {
    const w = setup();
    const sent = await start(() => w.now().append([chunk(1)]));
    const queued = await start(() => w.now().append([chunk(2)]));
    const source = await start(() => w.now().sources.load(REF));
    unmountAll();
    expect(await Promise.all([sent.done, queued.done, source.done])).toEqual([[], [], null]);
    expect(w.made.map(({ terminated }) => terminated)).toEqual([1]);
  });
});
