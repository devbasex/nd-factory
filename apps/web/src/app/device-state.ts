import { DEADLINE_MS } from "../offline/api-transport.ts";
import type { unreadableQuarantine } from "../offline/quarantine.ts";
import type { SendEvent } from "../offline/send-round.ts";

// フロントが出す端末のデータの値（確定待ち・保留の件数・操作の結果）と、その変化の知らせ

type Quarantined = Extract<Awaited<ReturnType<typeof unreadableQuarantine>>, object>;

type PendingEntry = { answerTag: string; operation: string; targetId: string; deadline: string };

type ResultEntry = {
  // フロントの並びの鍵
  key: number;
  kind: SendEvent["kind"] | "save-failed" | "check-missing";
  operation: string;
  targetId: string;
  reason?: string;
};

export type DeviceSnapshot = {
  pending: readonly PendingEntry[];
  // 送る列にあるキャッシュして送るの件の数
  queued: number;
  // 保留の件と、持ち主の読めない隔離の件の数
  held: number;
  quarantined: Quarantined | null;
  results: readonly ResultEntry[];
  // 見られる対象の記録が書き換わるたびに増える。保留の一覧は、増えたら表示済みの中身を先に隠す
  authzMark: number;
};

export const EMPTY_DEVICE: DeviceSnapshot = { pending: [], queued: 0, held: 0, quarantined: null, results: [], authzMark: 0 };

const RESULT_LIMIT = 5;

// 確定待ちを送る期限
export const deadlineOf = (pressedAt: number) => new Date(pressedAt + DEADLINE_MS).toISOString();

const subscribeTo = (listeners: Set<() => void>) => (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export type DeviceState = ReturnType<typeof createDeviceState>;

export function createDeviceState() {
  const listeners = new Set<() => void>();
  // 保留の表示のフロントへ、見られる対象の記録か保留の件数が変わったことを知らせる
  const screenListeners = new Set<() => void>();
  // 送った件の対象。結果の知らせは対象の ID を持たないので、読んだ件から引く
  const targets = new Map<string, string>();
  let state = EMPTY_DEVICE;
  let sequence = 0;

  const publish = (next: Partial<DeviceSnapshot>) => {
    const prev = state;
    state = { ...state, ...next };
    for (const listener of listeners) listener();
    if (prev.authzMark !== state.authzMark || prev.held !== state.held) for (const listener of [...screenListeners]) listener();
  };

  return {
    snapshot: () => state,
    publish,
    targets,
    addResult: (entry: Omit<ResultEntry, "key">) =>
      publish({ results: [{ key: ++sequence, ...entry }, ...state.results].slice(0, RESULT_LIMIT) }),
    dismiss: (key: number) => publish({ results: state.results.filter((result) => result.key !== key) }),
    // 表示済みの件と件数を消す
    clear() {
      targets.clear();
      publish({ ...EMPTY_DEVICE, authzMark: state.authzMark + 1 });
    },
    takeRejection(targetId: string): string | null {
      // 結果は新しい順に並ぶ
      const latest = state.results.find((result) => result.targetId === targetId);
      if (latest === undefined) return null;
      const rest = state.results.filter((result) => result.targetId !== targetId || result.kind !== "rejected");
      if (rest.length !== state.results.length) publish({ results: rest });
      return latest.kind === "rejected" ? (latest.reason ?? "") : null;
    },
    subscribe: subscribeTo(listeners),
    subscribeScreen: subscribeTo(screenListeners),
  };
}
