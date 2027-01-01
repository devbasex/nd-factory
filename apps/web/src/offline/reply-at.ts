import type { ApiReply } from "./api-transport.ts";

// フロントからも使うので、送信の部品（api-transport.ts）から分ける

/** まとめて送った要求の応答から、index 番目のアイテムだけの応答を取り出す。要求全体の失敗は、どのアイテムにも同じ応答を返す */
export function replyAt(reply: Exclude<ApiReply, { kind: "aborted" }>, index: number): Exclude<ApiReply, { kind: "aborted" }> {
  if (reply.kind === "network" || !reply.result.ok) return reply;
  return { ...reply, result: { ...reply.result, results: reply.result.results.slice(index, index + 1) } };
}
