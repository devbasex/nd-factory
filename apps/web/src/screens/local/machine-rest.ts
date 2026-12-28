import type { ListRow } from "../../app/operations.ts";

// PC を休ませる・終了する（docs/nd-factory/pc-stop.md）の、フロントを持たない判定。machines.list の stop（PC から届いた印の写しと、PC がまだ受けていない指示）から、
// 今の様子・止める途中の段階・待っているもの・残りの見込み・今すぐ止めると失われうるものを決める

type MachineRow = ListRow<"machines.list">;
type Reported = NonNullable<MachineRow["stop"]["reported"]>;
type Mark = Reported["mark"];
type Progress = NonNullable<Reported["progress"]>;
type SessionStop = Progress["sessions"][number];
type StopStep = SessionStop["step"];

/** 止める前の支度の段階ごとの上限（ミリ秒）。セッション 1 つの停止と PC を休ませるときで、同じ手順を打つ */
export const PREP_STEP_LIMITS = { settle: 150_000, handoff: 150_000, push: 60_000 } as const;
/** Git の書き込みを待つ見込み（ミリ秒）。支度の後に待ち、過ぎても止めずに待ち続ける */
const GIT_WAIT_LIMIT = 600_000;
/** 再開用のコピーを送り終えるまでの 60 秒と、コンテナの停止の 30 秒 */
const LAST_LIMIT = 90_000;

/** 止める段階。PC が進める順に並べる。refuse（新しい着手を断る）は、印が届いた時点で済んでいる */
export const REST_STEPS = ["refuse", "settle", "handoff", "push", "stop"] as const;
const PC_STEPS: readonly StopStep[] = ["settle", "handoff", "push", "stop"];
/** その段階から後の、残りの上限の和 */
const REMAINING: Record<StopStep, number> = {
  settle: PREP_STEP_LIMITS.settle + PREP_STEP_LIMITS.handoff + PREP_STEP_LIMITS.push + GIT_WAIT_LIMIT + LAST_LIMIT,
  handoff: PREP_STEP_LIMITS.handoff + PREP_STEP_LIMITS.push + GIT_WAIT_LIMIT + LAST_LIMIT,
  push: PREP_STEP_LIMITS.push + GIT_WAIT_LIMIT + LAST_LIMIT,
  stop: LAST_LIMIT,
};

/** 休ませる・終了する操作の様子。asked は休ませる指示を、askedQuit は終了する指示を PC がまだ受けていない、returning は戻している途中 */
export type MachineRest =
  | { kind: "asked" }
  | { kind: "askedQuit" }
  | { kind: "stopping"; mark: Mark; progress: Progress | null; hasFailed: boolean; isHurried: boolean }
  | { kind: "rested"; mark: Mark; hasFailed: boolean }
  | { kind: "quit"; mark: Mark; hasFailed: boolean }
  | { kind: "returning" };

// stop は、この項目ができる前に端末へ置いた写しには無い
const stopOf = (machine: Pick<MachineRow, "stop">): MachineRow["stop"] | null => machine.stop ?? null;

/** 今の様子。休ませても終了してもいなければ null */
export function restOf(machine: MachineRow): MachineRest | null {
  const stop = stopOf(machine);
  const mark = stop?.reported?.mark ?? null;
  const wanted = stop?.wanted ?? null;
  const progress = stop?.reported?.progress ?? null;
  // 新しい指示を PC がまだ受けていなければ、失敗は前の操作のもの
  const hasFailed = wanted === null && progress?.failed === true;
  if (mark?.phase === "stopping") return { kind: "stopping", mark, progress, hasFailed, isHurried: wanted !== null && wanted.kind !== "start" && wanted.force };
  if (wanted?.kind === "rest") return { kind: "asked" };
  if (wanted?.kind === "quit") return { kind: "askedQuit" };
  if (mark === null) return null;
  // 操作せずに止まった後の再開も同じ印で頼むが、利用者が休ませたのではない
  if (mark.phase === "starting") return mark.from === "os" ? null : { kind: "returning" };
  if (mark.kind !== "rest") return { kind: "quit", mark, hasFailed };
  return wanted?.kind === "start" ? { kind: "returning" } : { kind: "rested", mark, hasFailed };
}

/** 利用者が休ませたか終了した PC か（止めている途中を含む）。真の間は、オフライン・Docker の停止・セッションの停止を異常として出さない */
export function isResting(machine: Pick<MachineRow, "stop">): boolean {
  const mark = stopOf(machine)?.reported?.mark;
  return mark !== undefined && mark.phase !== "starting";
}

/** 止め終えた PC が、休ませたものか終了したものか。止め終えていなければ null */
export function stoppedKindOf(machine: MachineRow): "rested" | "quit" | null {
  const mark = stopOf(machine)?.reported?.mark;
  if (mark?.phase !== "stopped") return null;
  return mark.kind === "rest" ? "rested" : "quit";
}

/** 休ませる操作で止めたセッションか（戻すと再開する） */
export const isRestedSession = (machine: MachineRow, sessionId: string): boolean => isResting(machine) && stopOf(machine)?.reported?.mark.sessions.some((id) => id === sessionId) === true;

/** API が、セッションを始める・再開する・再起動する操作を machine_stopped で断る PC か。休ませる・終了する指示を PC がまだ受けていない間も断る */
export const refusesStart = (machine: MachineRow): boolean => {
  const kind = restOf(machine)?.kind;
  return isResting(machine) || kind === "asked" || kind === "askedQuit";
};

/** 今の段階。並べて止めるので、いちばん遅いセッションに合わせる。止めるセッションが残っていなければ最後の段階 */
export const restStepOf = ({ sessions }: Progress): StopStep => PC_STEPS.find((step) => sessions.some((session) => session.step === step)) ?? "stop";

/** Git の書き込みが終わるのを待っているセッション */
export const gitWaits = ({ sessions }: Progress): readonly (SessionStop & { git: string })[] => sessions.filter((session): session is SessionStop & { git: string } => session.git !== null);

/** 残りの見込み（分）。並べて止めるので、いちばん長いセッションに合わせる */
export function restMinutes({ sessions }: Progress): number {
  const left = sessions.map(({ step, git }) => REMAINING[step] + (step === "stop" && git !== null ? GIT_WAIT_LIMIT : 0));
  return Math.ceil(Math.max(LAST_LIMIT, ...left) / 60_000);
}

export type StopLosses = {
  /** 区切っていない工程か、Git の書き込みが残るセッション */
  unsettled: readonly SessionStop[];
  /** 引継ぎ文書を直していないセッション */
  handoffs: readonly SessionStop[];
  /** push していないコミットの数 */
  commits: number;
  /** push していないコミットを数えられていないセッション */
  uncounted: readonly SessionStop[];
};

/** 今すぐ止めると失われうるもの。支度を終えたセッション（stop）は、push も済んでいる */
export function lossesOf({ sessions }: Progress): StopLosses {
  return {
    unsettled: sessions.filter(({ step, git }) => step === "settle" || git !== null),
    handoffs: sessions.filter(({ step }) => step === "settle" || step === "handoff"),
    commits: sessions.reduce((sum, { commits }) => sum + (commits ?? 0), 0),
    uncounted: sessions.filter(({ step, commits }) => step !== "stop" && commits === null),
  };
}
