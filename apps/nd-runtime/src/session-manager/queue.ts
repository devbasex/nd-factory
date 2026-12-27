import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionStep } from "@nd-factory/contracts/rows/local";
import { SessionFailure, Superseded } from "../session-containers.ts";
import type { ManagerDeps } from "./host.ts";

// 指示の世代と順番と、まだ送っていない知らせ。セッションごとに 1 つずつ順に進める

/** 段階を知らせる。新しい世代の指示が来ていれば投げる */
export type Step = (step: SessionStep) => void;

const keyOf = (i: { session_id: string; generation: number }): string => `${i.session_id}#${i.generation}`;

/** 指示の順番 */
export function createInstructionQueue(deps: ManagerDeps) {
  const working = new Set<string>();
  const latest = new Map<string, number>();
  const tails = new Map<string, Promise<void>>();
  let pending: SessionReport[] = [];
  let teams: readonly string[] = [];

  const report = (next: SessionReport): void => {
    // 段階の知らせは最後の 1 つで足りる
    pending = [...pending.filter((r) => !(r.session_id === next.session_id && r.kind === "step")), next];
    deps.onReport();
  };

  /** 新しい世代の指示が来ているか */
  const overtaken = (i: SessionInstruction): boolean => (latest.get(i.session_id) ?? 0) > i.generation;
  /** 新しい世代の指示が来ていれば、この指示を打ち切る */
  const superseded = (i: SessionInstruction): void => {
    if (overtaken(i)) throw new Superseded();
  };

  /** 使用するチームでないか、チームが分からなければ断る */
  const mustBeEnabled = (i: SessionInstruction): void => {
    if (i.team_id === undefined || !teams.includes(i.team_id)) throw new SessionFailure("team_not_enabled", "");
  };

  /** 指示を受けるなら、今の世代にして真を返す。古い世代・処理の途中・結果を送っていない指示なら偽 */
  const admit = (i: SessionInstruction): boolean => {
    const key = keyOf(i);
    if (overtaken(i) || working.has(key) || pending.some((r) => keyOf(r) === key && r.kind !== "step")) return false;
    latest.set(i.session_id, i.generation);
    return true;
  };

  /** 受けた指示を、同じセッションの前の処理の後に並べる */
  const enqueue = (i: SessionInstruction, handle: (i: SessionInstruction) => Promise<void>): void => {
    const key = keyOf(i);
    working.add(key);
    const before = tails.get(i.session_id) ?? Promise.resolve();
    tails.set(
      i.session_id,
      before.then(() => handle(i)).finally(() => working.delete(key)),
    );
  };

  /** 指示でない処理を、同じセッションの前の処理の後に並べる */
  const follow = (sessionId: string, work: () => Promise<void>): void => {
    const before = tails.get(sessionId) ?? Promise.resolve();
    tails.set(sessionId, before.then(work));
  };
  /** 同じセッションの、並んでいる処理が済むのを待つ。失敗しても投げない */
  const settled = (sessionId: string): Promise<void> => (tails.get(sessionId) ?? Promise.resolve()).catch(() => undefined);

  return {
    report,
    overtaken,
    superseded,
    mustBeEnabled,
    admit,
    enqueue,
    follow,
    settled,
    enableTeams: (enabled: readonly string[]): void => {
      teams = enabled;
    },
    reports: (): readonly SessionReport[] => pending,
    sent: (reports: readonly SessionReport[]): void => {
      pending = pending.filter((r) => !reports.includes(r));
    },
    idle: async (): Promise<void> => {
      await Promise.all(tails.values());
    },
    working: (): boolean => working.size > 0,
  };
}
export type InstructionQueue = ReturnType<typeof createInstructionQueue>;
