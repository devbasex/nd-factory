import type { RepositoryFacts } from "@nd-factory/contracts/rows/local";

// 最初の 1 件の案内の、4 つの段の判定（docs/nd-factory/first-guide.md の「段の決め方」）。リポジトリの今の値と、残した時刻だけから決める

/** 段の並び。設定を入れる・承認の範囲を決める・小さい 1 件を任せる・結果を見る */
export const FIRST_GUIDE_STEPS = ["setup", "approval", "task", "result"] as const;
export type FirstGuideStep = (typeof FIRST_GUIDE_STEPS)[number];
/** unknown は読めないこと。済み（done）とも、済んでいない（todo）とも読まない */
export type FirstGuideStepState = "done" | "todo" | "unknown";

export type FirstGuideInput = {
  /** nd ランタイムが知らせたリポジトリの値。まだ知らせていなければ null */
  readonly facts: Pick<RepositoryFacts, "ndf" | "phase" | "approval_elsewhere"> | null;
  /** 既定のブランチを読む nd ランタイムか（使える機能 default_branch_read）。読まない前の版だけは、始めたときの .ndf/ の有無で設定を入れる段を決める */
  readonly readsDefaultBranch: boolean;
  /** 任せた 1 件の実行が終わった時刻。まだ任せていないか、終わっていなければ null */
  readonly taskFinishedAt: string | null;
  /** 「結果を見る」を押した時刻。まだなら null */
  readonly resultSeenAt: string | null;
  /** 承認の範囲を決める段を「あとで決める」で飛ばしたか。ほかにすることが残る間は、次の段に選ばない */
  readonly approvalLater?: boolean;
};

/**
 * next は、済んでいない最初の段。承認の範囲が分からないときは飛ばす。設定を入れる段が分からないときは、1 件を任せられるかも決まらないので、
 * 任せた 1 件が終わっていなければ null。null でも、全部が済んだとは限らない
 */
export type FirstGuideProgress = { readonly states: Readonly<Record<FirstGuideStep, FirstGuideStepState>>; readonly next: FirstGuideStep | null };

const stateOf = (isDone: boolean): FirstGuideStepState => (isDone ? "done" : "todo");

function setupState({ facts, readsDefaultBranch }: FirstGuideInput): FirstGuideStepState {
  if (facts === null) return "unknown";
  // どちらの値も無ければ、既定のブランチをまだ読んでいないか、読めていない。ndf は始めたときの値なので使わない
  const isRead = facts.phase !== undefined || facts.approval_elsewhere !== undefined;
  return readsDefaultBranch && !isRead ? "unknown" : stateOf(facts.ndf);
}

function approvalState(facts: FirstGuideInput["facts"]): FirstGuideStepState {
  if (facts?.phase !== undefined || facts?.approval_elsewhere === true) return "done";
  // false は、既定のブランチを読んで、phase も別の設定も無いと確かめた印である
  return facts?.approval_elsewhere === false ? "todo" : "unknown";
}

function nextOf(states: FirstGuideProgress["states"], approvalLater: boolean): FirstGuideStep | null {
  if (states.setup === "unknown" && states.task !== "done") return null;
  const left = FIRST_GUIDE_STEPS.filter((step) => states[step] === "todo");
  return left.find((step) => step !== "approval" || !approvalLater) ?? left[0] ?? null;
}

export function firstGuideProgress(input: FirstGuideInput): FirstGuideProgress {
  const { facts, taskFinishedAt, resultSeenAt, approvalLater = false } = input;
  const states = {
    setup: setupState(input),
    approval: approvalState(facts),
    task: stateOf(taskFinishedAt !== null),
    result: stateOf(resultSeenAt !== null),
  } as const;
  return { states, next: nextOf(states, approvalLater) };
}
