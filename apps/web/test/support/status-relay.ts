import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { RELAY_KINDS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import type { RelaySocketOptions } from "../../src/screens/local/relay-socket.ts";

// 「ステータス」パネルのテストが使う、偽の中継と、その先の nd ランタイム、作り物の値。relay-socket.ts の代わりに置く

const GB = 1024 ** 3;
const roles = (ai: number, processes = ai) => ({ ai, processes });
type Session = NonNullable<MachineStatus["sessions"]>[number];

export const session = (over: Partial<Session> = {}): Session => ({
  session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000f001",
  running: true,
  attached_containers: 1,
  roles: { organizer: roles(1), butler: roles(1), referee: roles(2, 3), worker: roles(5, 7), other: roles(0) },
  container_sizes: { work_bytes: 38 * GB, docker_bytes: 21 * GB, layer_bytes: GB, measured_at: new Date().toISOString() },
  workspace_sizes: { worktrees: 7, worktree_bytes: 6 * GB, ndf_bytes: 3 * GB, sqlite_bytes: 2 * GB, measured_at: new Date().toISOString() },
  ...over,
});

/** すべて測れた、注意の無い値 */
export const statusValue = (over: Partial<MachineStatus> = {}): MachineStatus => ({
  measured_at: new Date().toISOString(),
  next_after_seconds: 10,
  cpu: { used_percent: 42, cores: 9 },
  memory: { available_bytes: 16 * GB, total_bytes: 36 * GB },
  swap: { used_bytes: GB, total_bytes: 2 * GB },
  storage: { stage: "normal", free_bytes: 264e9, total_bytes: 460e9, measured_at: new Date().toISOString() },
  other_containers: { nd_factory: 3, others: 5 },
  sessions: [session()],
  ...over,
});

/** 頼みを受けた所有PC の番号（チケット）と時刻。answer は、番号ごとの答え。null なら答えない */
export const statusRelay = { asked: [] as { ticket: string; at: number }[], answer: (_ticket: string): MachineStatus | null => statusValue() };

export function connectRelay(options: RelaySocketOptions) {
  let closed = false;
  const send = ({ channel }: RelayItem) => {
    statusRelay.asked.push({ ticket: options.ticket, at: Date.now() });
    const status = statusRelay.answer(options.ticket);
    if (status !== null) options.onItems([{ channel, kind: RELAY_KINDS.status, data: new TextEncoder().encode(JSON.stringify(status)) }]);
  };
  return { ready: Promise.resolve({ send } as unknown as RelayEndpoint), closed: () => closed, close: () => void (closed = true) };
}
