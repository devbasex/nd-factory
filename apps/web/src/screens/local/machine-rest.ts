import type { ListRow } from "../../app/operations.ts";

// PC を休ませる・戻す（#1769。docs/nd-factory/pc-stop.md）の、表示を持たない判定。所有PC の状態の行・状態の知らせ・左の一覧が同じ値から決める

type MachineRow = ListRow<"machines.list">;
type Stop = MachineRow["stop"];
type Mark = NonNullable<Stop["mark"]>;
type Progress = NonNullable<Stop["progress"]>;

/**
 * 休ませる流れのどこにいるか。running は動いている、asking は休ませる操作を PC がまだ受けていない、stopping は止めている途中、
 * rested は止め終えた、starting は戻している途中
 */
type RestPhase = "running" | "asking" | "stopping" | "rested" | "starting";

export type Rest = { phase: RestPhase; mark: Mark | null; progress: Progress | null };

/** 休ませる流れの今。stop は、この項目ができる前に端末へ置いた写しには無い */
export function restOf(machine: MachineRow): Rest {
  const stop: Stop | null = machine.stop ?? null;
  const mark = stop?.mark ?? null;
  const progress = stop?.progress ?? null;
  const wanted = stop?.wanted ?? null;
  const at = (phase: RestPhase): Rest => ({ phase, mark, progress });
  if (wanted === "start" || mark?.phase === "starting") return at("starting");
  if (wanted === "rest" && mark?.phase !== "stopping") return at("asking");
  if (mark?.phase === "stopping") return at("stopping");
  if (mark?.phase === "stopped") return at("rested");
  return at("running");
}

/** 利用者が選んで止めている・止めた PC か。真の間は、オフライン・Docker・収集コンテナの知らせを出さない（pc-stop.md の「知らせ」） */
export const isResting = (machine: MachineRow): boolean => {
  const { phase } = restOf(machine);
  return phase === "stopping" || phase === "rested";
};

/** 休ませる操作で止めたセッションの ID。止め終えた間だけ返す（左の一覧の行に「休止中」を添える） */
export const restedSessions = (machine: MachineRow): ReadonlySet<string> => {
  const { phase, mark } = restOf(machine);
  return new Set(phase === "rested" && mark !== null ? mark.sessions : []);
};

/** 止める順の段（pc-stop.md の「安全に止める順」を、nd ランタイムが行う順に並べたもの） */
export const STOP_STEPS = ["refuse", "tell", "settle", "handoff", "push", "stop"] as const;
export type StopStep = (typeof STOP_STEPS)[number];

// セッションの段から、止める順の段の番号へ
const STEP_INDEX: Record<Progress["sessions"][number]["step"], number> = { settle: 2, handoff: 3, push: 4, stop: 5 };
// 段ごとの上限の秒（区切り・引継ぎ・push は止める前の支度の上限、停止は docker stop の待ち）。Git の書き込みを待つ上限は別に足す
const STEP_LIMIT_SECONDS: Partial<Record<number, number>> = { 2: 150, 3: 150, 4: 60, 5: 30 };
const GIT_WAIT_SECONDS = 600;

/** 今の段の番号（0 から）。印が届いていれば、着手を断り、サーバーに知らせた後にいる。どのセッションも済むまで、いちばん遅れたセッションの段にする */
export function stopStepOf(progress: Progress | null): number {
  if (progress === null) return 2;
  return progress.sessions.reduce((least, { step }) => Math.min(least, STEP_INDEX[step]), STOP_STEPS.length - 1);
}

/** 残りの見込み（分）。残っている段の上限の和で出す（pc-stop.md の「見込み時間」）。Git の書き込みを待ち終えていなければ、その上限も足す */
export function minutesLeft(progress: Progress | null): number {
  const from = stopStepOf(progress);
  const steps = Object.entries(STEP_LIMIT_SECONDS).reduce((sum, [index, seconds]) => (Number(index) >= from ? sum + (seconds ?? 0) : sum), 0);
  const gitDone = progress !== null && progress.sessions.every(({ step, git }) => step === "stop" && git === null);
  return Math.ceil((steps + (gitDone ? 0 : GIT_WAIT_SECONDS)) / 60);
}

/** 今すぐ止めると失われうるもの。区切っていないセッション・待っている Git のコマンド・push していないコミットの数 */
export function lostOnForce(progress: Progress | null): { unsettled: readonly string[]; git: readonly { sessionId: string; command: string }[]; commits: number } {
  const sessions = progress?.sessions ?? [];
  return {
    unsettled: sessions.filter(({ step }) => STEP_INDEX[step] <= STEP_INDEX.settle).map(({ session_id }) => session_id),
    git: sessions.flatMap(({ session_id, git }) => (git === null ? [] : [{ sessionId: session_id, command: git }])),
    commits: sessions.reduce((sum, { commits }) => sum + (commits ?? 0), 0),
  };
}
