import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionStep } from "@nd-factory/contracts/rows/local";
import { SessionFailure, Superseded } from "../session-containers.ts";
import type { InstructionDeps } from "./host.ts";
import type { InstructionState } from "./instruction-state.ts";

// 指示の世代と順番と、まだ送っていない知らせ。セッションごとに 1 つずつ順に進める

/** 段階を知らせる。新しい世代の指示が来ていれば投げる */
export type Step = (step: SessionStep) => void;

type Underway = InstructionState["before"]["underway"][number];
type InstructionIdent = Pick<Underway, "session_id" | "generation">;
/** 指示の結果の知らせか。段階と、後から渡したシークレットの知らせは、指示の結果でない */
export const isResult = ({ kind }: SessionReport): boolean => kind !== "step" && kind !== "secrets_placed";
const keyOf = (i: { readonly session_id: string; readonly generation: number }): string => `${i.session_id}#${i.generation}`;

/** 指示の順番 */
export function createInstructionQueue(deps: InstructionDeps) {
  const { instructionState: state, signal } = deps;
  /** 手順の途中で切れた指示。もう一度行うと二重に効く手順は、やり直さない */
  const cut = new Set<string>();
  /** 処理の途中の指示 */
  const working = new Map<string, InstructionIdent>();
  const latest = new Map<string, number>(Object.entries(state?.before.generations ?? {}));
  /** 起き直す前に受けた最後の指示を、終えていないセッション。同じ指示がもう一度届いたら受ける */
  const interrupted = new Map((state?.before.underway ?? []).flatMap((i) => (latest.get(i.session_id) === i.generation ? [[i.session_id, i] as const] : [])));
  const tails = new Map<string, Promise<void>>();
  let pending: readonly SessionReport[] = state?.before.reports ?? [];
  let teams: readonly string[] = [];
  /** 最後に結果の知らせができた指示の世代 */
  const ended = new Map<string, number>();

  /** 結果の知らせができて、まだ送っていない指示か */
  const isEnded = (key: string): boolean => pending.some((r) => keyOf(r) === key && isResult(r));
  /** 続きから始めるための状態を残す。打ち切った指示を終えたことにしないよう、止まり始めたら残さない */
  const save = (): void => {
    if (state === undefined || signal?.aborted === true) return;
    const underway = [...interrupted.values(), ...[...working.values()].map((i): Underway => ({ session_id: i.session_id, generation: i.generation, begun: true }))].filter((i) => !isEnded(keyOf(i)));
    state.save({ generations: Object.fromEntries(latest), underway, reports: [...pending] });
  };

  const report = (next: SessionReport): void => {
    // 段階の知らせは最後の 1 つで足りる
    pending = [...pending.filter((r) => !(r.session_id === next.session_id && r.kind === "step")), next];
    if (isResult(next)) ended.set(next.session_id, next.generation);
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
    if (interrupted.get(i.session_id)?.begun === true) cut.add(key);
    interrupted.delete(i.session_id);
    save();
    const before = tails.get(i.session_id) ?? Promise.resolve();
    tails.set(
      i.session_id,
      before.then(() => handle(i)).finally(() => {
        working.delete(key);
        cut.delete(key);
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
    /** この指示か、より新しい指示の結果の知らせが、もうできているか */
    hasEnded: (i: InstructionIdent): boolean => (ended.get(i.session_id) ?? 0) >= i.generation,
    /** 前に手順を始めて、終える前に切れた指示か */
    wasCut: (i: InstructionIdent): boolean => cut.has(keyOf(i)),
    /** 行う番が来る前の指示を、受けて終えていないものとして覚える。前の世代の指示は打ち切られる */
    announce: (i: InstructionIdent): void => {
      if ((latest.get(i.session_id) ?? 0) >= i.generation) return;
      latest.set(i.session_id, i.generation);
      interrupted.set(i.session_id, { ...i, begun: false });
      save();
    },
    /** ほかで行ったか、結果を送り終えた指示を、終えたものにする。もう一度届いても受けない */
    settle: (i: InstructionIdent, deleted: boolean): void => {
      if ((latest.get(i.session_id) ?? 0) > i.generation) return;
      pending = pending.filter((r) => r.session_id !== i.session_id || !isResult(r));
      working.delete(keyOf(i));
      interrupted.delete(i.session_id);
      // 消したセッションの指示はもう届かないので、世代を溜め込まない
      if (deleted) latest.delete(i.session_id);
      else latest.set(i.session_id, i.generation);
      save();
    },
    teams: (): readonly string[] => teams,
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
