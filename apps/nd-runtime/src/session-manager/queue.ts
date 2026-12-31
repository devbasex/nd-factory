import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionStep } from "@nd-factory/contracts/rows/local";
import { SessionFailure, Superseded } from "../session-containers.ts";
import type { InstructionDeps } from "./host.ts";
import type { InstructionState } from "./instruction-state.ts";

// 指示の世代と順番と、まだ送っていない知らせ。セッションごとに 1 つずつ順に進める

/** 段階を知らせる。新しい世代の指示が来ていれば投げる */
export type Step = (step: SessionStep) => void;

type InstructionIdent = InstructionState["before"]["underway"][number];
const keyOf = (i: { readonly session_id: string; readonly generation: number }): string => `${i.session_id}#${i.generation}`;

/** 指示の順番 */
export function createInstructionQueue(deps: InstructionDeps) {
  const { instructionState: state, signal } = deps;
  /** 処理の途中の指示 */
  const working = new Map<string, InstructionIdent>();
  const latest = new Map<string, number>(Object.entries(state?.before.generations ?? {}));
  /** 起き直す前に受けた最後の指示を、終えていないセッション。同じ指示がもう一度届いたら受ける */
  const interrupted = new Map((state?.before.underway ?? []).flatMap((i) => (latest.get(i.session_id) === i.generation ? [[i.session_id, i] as const] : [])));
  const tails = new Map<string, Promise<void>>();
  let pending: readonly SessionReport[] = state?.before.reports ?? [];
  let teams: readonly string[] = [];

  /** 結果の知らせができて、まだ送っていない指示か。後から渡したシークレットの知らせは、指示の結果でない */
  const isEnded = (key: string): boolean => pending.some((r) => keyOf(r) === key && r.kind !== "step" && r.kind !== "secrets_placed");
  /** 続きから始めるための状態を残す。打ち切った指示を終えたことにしないよう、止まり始めたら残さない */
  const save = (): void => {
    if (state === undefined || signal?.aborted === true) return;
    const underway = [...interrupted.values(), ...working.values()].flatMap(({ session_id, generation }) => (isEnded(keyOf({ session_id, generation })) ? [] : [{ session_id, generation }]));
    state.save({ generations: Object.fromEntries(latest), underway, reports: [...pending] });
  };

  const report = (next: SessionReport): void => {
    // 段階の知らせは最後の 1 つで足りる
    pending = [...pending.filter((r) => !(r.session_id === next.session_id && r.kind === "step")), next];
    save();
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

  /** 終えて、結果も送った指示か。状態を残さなければ見分けず、もう一度届いたら受ける */
  const isFinished = (i: SessionInstruction): boolean => state !== undefined && latest.get(i.session_id) === i.generation && !interrupted.has(i.session_id);

  /** 指示を受けるなら、今の世代にして真を返す。古い世代・処理の途中・結果を送っていない指示・終えた指示なら偽 */
  const admit = (i: SessionInstruction): boolean => {
    const key = keyOf(i);
    if (overtaken(i) || working.has(key) || pending.some((r) => keyOf(r) === key && r.kind !== "step") || isFinished(i)) return false;
    latest.set(i.session_id, i.generation);
    return true;
  };

  /** 受けた指示を、同じセッションの前の処理の後に並べる */
  const enqueue = (i: SessionInstruction, handle: (i: SessionInstruction) => Promise<void>): void => {
    const key = keyOf(i);
    working.set(key, i);
    interrupted.delete(i.session_id);
    save();
    const before = tails.get(i.session_id) ?? Promise.resolve();
    tails.set(
      i.session_id,
      before.then(() => handle(i)).finally(() => {
        working.delete(key);
        save();
      }),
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
      // 消したセッションの指示はもう届かないので、世代を溜め込まない
      if (state !== undefined) for (const { kind, session_id } of reports) if (kind === "deleted") latest.delete(session_id);
      save();
    },
    idle: async (): Promise<void> => {
      await Promise.all(tails.values());
      await state?.settled();
    },
    working: (): boolean => working.size > 0,
  };
}
export type InstructionQueue = ReturnType<typeof createInstructionQueue>;
