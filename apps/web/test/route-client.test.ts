import { createDummyTransport, createOperationClient, type DummyDoc } from "@nd-factory/contracts/client";
import waitingCounts from "@nd-factory/contracts/generated/dummy/waiting_counts.get.json";
import { describe, expect, it, vi } from "vitest";
import { frameClientOf } from "../src/app/operations.ts";
import type { ApiSender } from "../src/offline/api-transport.ts";

const OWNER = { userId: "example-user-sub", fingerprint: "fp" };

// 生成したサンプルを返す送信の口。送信の照合は送信の口のテストが見るので、ここでは結果の受け渡しだけを見る
function dummySender(): ApiSender {
  const pick = { scenario: "normal", role: "owner", failure: null, offline: false, after: () => [], attempt: () => 1, replay: () => null } as const;
  const client = createOperationClient(createDummyTransport({ "waiting_counts.get": waitingCounts as DummyDoc }, () => pick));
  return async (call) => {
    const result = await client.call(call.name as never, call.items as never);
    return { kind: "response", status: 200, result, retryAfter: null, date: null, owner: OWNER };
  };
}

describe("frameClientOf", () => {
  it("枠の 4 つの操作は送信の口へ渡す", async () => {
    const send = vi.fn<ApiSender>(async () => ({ kind: "aborted", reason: "session" }));
    const client = frameClientOf(send);
    for (const name of ["waiting_counts.get", "organizers.list", "teams.list", "projects.list"] as const) {
      // 形の未定の操作の要素は型が never なので、ここでは名前の受け渡しだけを見る
      await client.call(name, [{} as never]);
    }
    expect(send.mock.calls.map(([call]) => call.name)).toEqual(["waiting_counts.get", "organizers.list", "teams.list", "projects.list"]);
  });

  it("waiting_counts.get を送信の口へ渡し、生成したサンプルの件数を型つきで返す", async () => {
    const reply = await frameClientOf(dummySender()).call("waiting_counts.get", [{}]);
    expect(reply.kind).toBe("response");
    if (reply.kind !== "response" || !reply.result.ok) throw new Error("サンプルを受けていない");
    const [first] = reply.result.results;
    if (!first?.ok) throw new Error("要素が成功でない");
    expect(first.item).toEqual(((waitingCounts as DummyDoc).normal[0] as { item: unknown }).item);
    expect(first.item.waiting).toBeGreaterThan(0);
  });

  it("枠の操作でない名前は型が拒み、実行の時も送らずに投げる", async () => {
    const send = vi.fn<ApiSender>();
    const client = frameClientOf(send);
    // @ts-expect-error 枠の操作でない
    await expect(client.call("approvals.answer", [{}])).rejects.toThrow(TypeError);
    expect(send).not.toHaveBeenCalled();
  });
});
