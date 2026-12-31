import { type MachineStatus, type MachineStatusRequest, machineStatus } from "@nd-factory/contracts/machine-status";
import type { ItemOf } from "@nd-factory/contracts/operation";
import { RELAY_KINDS } from "@nd-factory/core/editor-relay";
import type { OneItem, OpNamed, RouteReply } from "../../app/operations.ts";
import { connectRelay } from "../local/relay-socket.ts";
import { classifyDirect } from "../shared/write-send.ts";

// 「ステータス」パネルの中継（docs/nd-factory/detail/machine-status.md）の、フロントの側の 1 本。所有PC ごとに開き、「測って」と頼んで値を 1 回分受ける

type StatusOp = "machine_status.open" | "machine_status.close";
/** 中継を開く・切る操作だけを呼べるクライアント */
export type StatusClient = { call<N extends StatusOp>(name: N, items: readonly [ItemOf<OpNamed<N>>]): Promise<RouteReply<N>> };
export type StatusMachineId = ItemOf<OpNamed<"machine_status.open">>["machine_id"];

export type StatusLink = {
  /** 1 回分を測るよう頼む。切れたか、答えが来ないか、読めない答えなら null */
  measure(): Promise<MachineStatus | null>;
  closed(): boolean;
  close(): void;
};

/** つながるのを含め、答えが来ないときに失敗とみなすまでの長さ */
const REPLY_TIMEOUT_MS = 30_000;

function statusOf(data: Uint8Array): MachineStatus | null {
  try {
    return machineStatus.parse(JSON.parse(new TextDecoder().decode(data)));
  } catch {
    return null;
  }
}

/** 中継を開いてつなぐ。開けなければ、断った理由のコードを返す（分からなければ null） */
export async function openStatusLink(client: StatusClient, machineId: StatusMachineId): Promise<StatusLink | { readonly refused: string | null }> {
  const reply = await client.call("machine_status.open", [{ machine_id: machineId }]);
  if (reply.kind === "aborted") return { refused: null };
  const verdict = classifyDirect(reply, false);
  if (verdict.kind !== "confirmed") return { refused: verdict.kind === "rejected" ? verdict.reason : null };
  // 確定したアイテムの結果は `{ ok, item }` の形
  const { editor_id, relay_url, ticket } = verdict.item["item"] as OneItem<"machine_status.open">;

  let channel = 0;
  let waiting: { readonly channel: number; readonly resolve: (status: MachineStatus | null) => void } | null = null;
  const settle = (status: MachineStatus | null): void => {
    waiting?.resolve(status);
    waiting = null;
  };
  const relay = connectRelay({
    relayUrl: relay_url,
    ticket,
    connect: (url, protocols) => new WebSocket(url, protocols),
    onItems: (items) => {
      for (const item of items) if (item.kind === RELAY_KINDS.status && item.channel === waiting?.channel) settle(statusOf(item.data));
    },
    onLinked: () => undefined,
    onClosed: () => settle(null),
  });

  return {
    async measure() {
      channel += 1;
      const asked = channel;
      const answer = new Promise<MachineStatus | null>((resolve) => {
        waiting = { channel: asked, resolve };
      });
      const timer = setTimeout(() => settle(null), REPLY_TIMEOUT_MS);
      void relay.ready.then((endpoint) => {
        if (relay.closed()) return settle(null);
        endpoint.send({ channel: asked, kind: RELAY_KINDS.status, data: new TextEncoder().encode(JSON.stringify({ op: "measure" } satisfies MachineStatusRequest)) });
      });
      const status = await answer;
      clearTimeout(timer);
      return status;
    },
    closed: () => relay.closed(),
    close() {
      // 期限などでもう切れた中継は、切る操作を呼ばない
      if (relay.closed()) return;
      relay.close();
      settle(null);
      // 切れなくても、中継は 15 分の期限で切れる
      void client.call("machine_status.close", [{ machine_id: machineId, editor_id }]).catch(() => undefined);
    },
  };
}
