import type { CallResult } from "@nd-factory/contracts/client";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { ApiReply, ApiSender } from "../offline/api-transport.ts";

// 呼べる操作を型で絞ったクライアント。送信は送信の口に任せ、クライアントは名前と結果の型を絞るだけにする

// 枠（どのルートでも出る画面の外側）が読む操作。画面一覧の R2 と R16 の行にある 4 つ
const FRAME_OPERATIONS = ["waiting_counts.get", "organizers.list", "teams.list", "projects.list"] as const;

const CLIENT_OPERATIONS = { frame: FRAME_OPERATIONS } as const;

type ClientKey = keyof typeof CLIENT_OPERATIONS;

type OpNamed<N> = Extract<(typeof OPERATIONS)[number], { name: N }>;

type Response = Extract<ApiReply, { kind: "response" }>;

// 送信の口の応答の結果を、呼んだ操作の結果の型に絞ったもの
type RouteReply<N> = Exclude<ApiReply, Response> | (Omit<Response, "result"> & { result: CallResult<OpNamed<N>> });

export type RouteClient<K extends ClientKey> = {
  call<N extends (typeof CLIENT_OPERATIONS)[K][number]>(
    name: N,
    items: readonly [ItemOf<OpNamed<N>>, ...ItemOf<OpNamed<N>>[]],
  ): Promise<RouteReply<N>>;
};

function clientOf<K extends ClientKey>(key: K, send: ApiSender): RouteClient<K> {
  const names = new Set<string>(CLIENT_OPERATIONS[key]);
  return {
    async call(name, items) {
      if (!names.has(name)) throw new TypeError(`呼べる操作の表に無い操作: ${name}`);
      // 結果は送信の口が操作の結果の zod で確かめてある。型だけを呼んだ操作に絞る
      return (await send({ name, items })) as RouteReply<typeof name>;
    },
  };
}

// 枠の 4 つの操作だけを受けるクライアント
export function frameClientOf(send: ApiSender): RouteClient<"frame"> {
  return clientOf("frame", send);
}
