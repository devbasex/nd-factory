import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { createRpcPeer, RpcRefusal } from "../src/rpc-peer.ts";

// 通り道の JSON-RPC 2.0（#1765）

type Handle = Parameters<typeof createRpcPeer>[2];
const pair = (left: Handle, right: Handle) => {
  const [toRight, toLeft] = [new PassThrough(), new PassThrough()];
  return { left: createRpcPeer(toLeft, toRight, left), right: createRpcPeer(toRight, toLeft, right), toLeft };
};
const none: Handle = async () => null;

it("どちらの側からも頼め、並べて頼んだ答えを取り違えない。大きな本文と改行も運ぶ", async () => {
  const slowFirst: Handle = async (_, params) => {
    if (params === "先") await new Promise((resolve) => setTimeout(resolve, 20));
    return params;
  };
  const { left, right } = pair(slowFirst, slowFirst);
  const large = "あ\n".repeat(200_000);
  expect(await Promise.all([left.request("echo", "先", 5_000), left.request("echo", large, 5_000), right.request("echo", { a: 1 }, 5_000)])).toEqual(["先", large, { a: 1 }]);
});

it("断った理由だけを返し、中の失敗の中身は返さない", async () => {
  const { left } = pair(none, async (method) => {
    throw method === "refused" ? new RpcRefusal(-32601, "知らない頼みです") : new Error("/home/example/secret");
  });
  await expect(left.request("refused", null, 1_000)).rejects.toMatchObject({ code: -32601, message: "知らない頼みです" });
  await expect(left.request("broken", null, 1_000)).rejects.toMatchObject({ code: -32603, message: "行えませんでした" });
});

it("時間内に答えなければ投げ、読めない行が来るか相手が終われば閉じて、待っている頼みも投げる", async () => {
  const { left, toLeft } = pair(none, () => new Promise(() => undefined));
  await expect(left.request("never", null, 10)).rejects.toMatchObject({ reason: "timed_out" });
  const waiting = left.request("never", null, 60_000);
  toLeft.write("not json\n");
  await expect(waiting).rejects.toMatchObject({ reason: "closed" });
  await left.closed;
  await expect(left.request("late", null, 10)).rejects.toMatchObject({ reason: "closed" });
  const other = pair(none, none);
  other.right.close();
  await other.left.closed;
});
