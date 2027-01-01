import type { RepositoryFacts } from "@nd-factory/contracts/rows/local";

// 最初の 1 件の案内の、4 つの段の判定（issues/3953/design.md の「段の決め方」）。リポジトリの今の値と、残した時刻だけから決める

/** 段の並び。設定を入れる・承認の範囲を決める・小さい 1 件を任せる・結果を見る */
const STEPS = ["setup", "approval", "task", "result"] as const;
export type FirstGuideStep = (typeof STEPS)[number];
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
};

/** next は、済んでいない最初の段。分からない段は飛ばすので、null でも全部が済んだとは限らない */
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

export function firstGuideProgress(input: FirstGuideInput): FirstGuideProgress {
  const { facts, taskFinishedAt, resultSeenAt } = input;
  const states = {
    setup: setupState(input),
    approval: approvalState(facts),
    task: stateOf(taskFinishedAt !== null),
    result: stateOf(resultSeenAt !== null),
  } as const;
  return { states, next: STEPS.find((step) => states[step] === "todo") ?? null };
}
