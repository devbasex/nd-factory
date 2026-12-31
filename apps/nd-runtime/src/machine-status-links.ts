import type { MachineStatusInstruction } from "@nd-factory/contracts/machine-endpoint";
import { type MachineStatus, machineStatusRequest } from "@nd-factory/contracts/machine-status";
import { RELAY_KINDS, type RelayItem } from "@nd-factory/core/editor-relay";
import { failureNameOf } from "./logs.ts";
import { openRelayLink, type RelayLink, type RelayLinkDeps } from "./relay-link.ts";

// 「ステータス」パネルの中継（docs/nd-factory/detail/machine-status.md）の、nd ランタイムの側。指示で受けた中継ごとに 1 本つなぎ、
// 「測って」の頼みに、測った値を 1 回分返す。頼みが来なければ測らない

type MachineStatusLinks = {
  /** 指示で受けた中継へつなぐ。指示は、開くたびに 1 回だけ届く */
  accept(statuses: readonly MachineStatusInstruction[]): void;
  /** すべて切る（止めるとき） */
  closeAll(): void;
};

/** 測る頼みとして読めない理由。読めれば null。中身は秘密を含みうるので、理由に入れない */
function requestProblemOf(data: Uint8Array): string | null {
  try {
    machineStatusRequest.parse(JSON.parse(new TextDecoder().decode(data)));
    return null;
  } catch (error) {
    return failureNameOf(error);
  }
}

export function createMachineStatusLinks({ measure, ...deps }: RelayLinkDeps & { readonly measure: () => Promise<MachineStatus> }): MachineStatusLinks {
  const links = new Map<string, RelayLink>();

  const start = async (status: MachineStatusInstruction): Promise<void> => {
    const answer = async ({ channel, data: request }: RelayItem): Promise<void> => {
      const problem = requestProblemOf(request);
      if (problem !== null) return deps.log("machine_status_unmeasured", { part: "request", reason: problem });
      const data = new TextEncoder().encode(JSON.stringify(await measure()));
      links.get(status.editor_id)?.send({ channel, kind: RELAY_KINDS.status, data });
    };
    const relay = await openRelayLink(status, deps, {
      name: "machine_status",
      onItems: (items) => {
        for (const item of items.filter(({ kind }) => kind === RELAY_KINDS.status)) answer(item).catch((error: unknown) => deps.log("machine_status_unmeasured", { part: "all", reason: failureNameOf(error) }));
      },
      onClosed: () => void links.delete(status.editor_id),
    });
    links.set(status.editor_id, relay);
  };

  return {
    accept: (statuses) => {
      for (const status of statuses) start(status).catch(() => deps.log("machine_status_relay_error", { reason: "start" }));
    },
    closeAll: () => {
      for (const link of [...links.values()]) link.close();
    },
  };
}
