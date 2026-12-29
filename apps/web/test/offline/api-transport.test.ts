// @vitest-environment node
import { defineOperation, okList } from "@nd-factory/contracts/operation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type ApiSession, createGuardedSender, type GuardedDeps } from "../../src/offline/api-transport.ts";
import { RESPONSE_TIMEOUT_MS } from "../../src/offline/deadline.ts";
import { forgetFrontFailures, frontFailures } from "../../src/offline/front-failures.ts";

const LIST = defineOperation({
  name: "projects.list",
  features: ["F1"],
  access: "read",
  delegationKind: "read",
  item: z.object({}),
  result: okList(z.object({ id: z.string() })),
  owner: "#1",
});

const SESSION: ApiSession = { accessToken: "token-a", userId: "example-user-sub", fingerprint: "fp-example" };
const call = { name: "projects.list", items: [{}] };

function setup(over: Partial<GuardedDeps> = {}, headers: Record<string, string> = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response(JSON.stringify([{ ok: true, items: [], next_cursor: null }]), { headers }),
  );
  const deps: GuardedDeps = {
    baseUrl: "https://api.example.invalid",
    fetch,
    ops: [LIST],
    session: async () => SESSION,
    check: async () => null,
    ...over,
  };
  return { send: createGuardedSender(deps), fetch, deps };
}

describe("createGuardedSender", () => {
  it("照合を通ると送り、解析済みの結果と Date・Retry-After・送ったセッションを返す", async () => {
    const check = vi.fn<GuardedDeps["check"]>(async () => null);
    const { send, fetch } = setup({ check }, { date: "Thu, 26 Nov 2026 00:00:00 GMT", "retry-after": "5" });
    const reply = await send(call);
    expect(reply).toEqual({
      kind: "response",
      status: 200,
      result: { ok: true, results: [{ ok: true, items: [], next_cursor: null }] },
      retryAfter: "5",
      date: "Thu, 26 Nov 2026 00:00:00 GMT",
      owner: { userId: "example-user-sub", fingerprint: "fp-example" },
    });
    expect(check).toHaveBeenCalledWith(call, { userId: "example-user-sub", fingerprint: "fp-example" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.invalid/v1/projects/list");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-a");
  });

  it("送り先が別のオリジンなら、その /v1/ で始まる絶対の URL へ送る（#92 の受け入れ条件 4）", async () => {
    const { send, fetch } = setup({ baseUrl: "https://api.example.com" });
    await send(call);
    expect(String(fetch.mock.calls[0]![0]).startsWith("https://api.example.com/v1/")).toBe(true);
  });

  it("Retry-After と Date の無い応答では、どちらも null を返す", async () => {
    const { send } = setup();
    expect(await send(call)).toMatchObject({ kind: "response", retryAfter: null, date: null });
  });

  it("照合が外れると fetch を呼ばずに、照合の理由で aborted を返す", async () => {
    const { send, fetch } = setup({ check: async () => "session" });
    expect(await send(call)).toEqual({ kind: "aborted", reason: "session" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("セッションが無ければ照合も fetch もせずに aborted を返す", async () => {
    const check = vi.fn<GuardedDeps["check"]>(async () => null);
    const { send, fetch } = setup({ session: async () => null, check });
    expect(await send(call)).toEqual({ kind: "aborted", reason: "session" });
    expect(check).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetch の例外は、送ったセッションを添えた network で返す", async () => {
    const { send } = setup({
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    expect(await send(call)).toEqual({ kind: "network", owner: { userId: "example-user-sub", fingerprint: "fp-example" } });
  });

  it("操作の表に無い名前は投げ直す", async () => {
    const { send } = setup();
    await expect(send({ name: "nothing.here", items: [{}] })).rejects.toThrow(TypeError);
  });
});

// 返事の来ない要求（#3469）
describe("createGuardedSender の期限", () => {
  const TIMED_OUT = { kind: "network", owner: { userId: "example-user-sub", fingerprint: "fp-example" }, timedOut: true };
  const encoder = new TextEncoder();

  beforeEach(forgetFrontFailures);
  afterEach(() => void vi.useRealTimers());

  // 送信のロックは偽の時計の外で解けるので、送るまで待ってから時計を進める
  async function sent(over: Partial<GuardedDeps>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const calling = vi.fn<typeof globalThis.fetch>(over.fetch);
    const { send } = setup({ ...over, fetch: calling });
    let settled: unknown = null;
    const reply = send(call).then((value) => (settled = value));
    while (calling.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
    return { reply, settled: () => settled, signal: calling.mock.calls[0]![1]!.signal! };
  }

  // 本文を、手で 1 切れずつ流す応答
  function streamed() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    return { response: new Response(body), push: (text: string) => controller.enqueue(encoder.encode(text)), close: () => controller.close() };
  }

  it("返事が来なければ、期限で要求を中断して通信の失敗で終え、操作の名前と時間切れだけを失敗の記録に残す", async () => {
    const { reply, settled, signal } = await sent({ fetch: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS - 1);
    expect(settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(await reply).toEqual(TIMED_OUT);
    expect(signal.aborted).toBe(true);
    const { failures } = frontFailures();
    expect(failures).toEqual([{ operation: "projects.list", status: 0, reason: "timeout", count: 1, first: expect.any(Number), last: expect.any(Number) }]);
  });

  it("本文の途中で止まっても、期限で通信の失敗にする", async () => {
    const { response, push } = streamed();
    const { reply } = await sent({ fetch: async () => response });
    push('[{"ok":true,');
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS);
    expect(await reply).toEqual(TIMED_OUT);
  });

  it("本文の続きが届いている間は、合わせて期限より長くかかっても切らない", async () => {
    const { response, push, close } = streamed();
    const { reply, signal } = await sent({ fetch: async () => response });
    for (const part of ['[{"ok":true,', '"items":[],', '"next_cursor":null}]']) {
      await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS - 1);
      push(part);
      await vi.advanceTimersByTimeAsync(0);
    }
    close();
    expect(await reply).toMatchObject({ kind: "response", status: 200, result: { ok: true } });
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS);
    expect(signal.aborted).toBe(false);
  });
});
