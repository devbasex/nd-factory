// @vitest-environment node
import { defineOperation, okList } from "@nd-factory/contracts/operation";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type ApiSession, createGuardedSender, type GuardedDeps } from "../../src/offline/api-transport.ts";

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
