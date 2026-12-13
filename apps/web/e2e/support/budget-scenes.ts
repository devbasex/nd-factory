// 手数の目標の 11 場面（docs/nd-factory/detail/web-routes.md の「手数の目標」の表の 11 行）。budget.spec.ts はこの定数から場面のテストを作り、
// 全体の終わりの記録のまとめ（merge-timings.ts）は、この定数（deferred の場面を除く）× 3 つの幅の組がそろうことを確かめる

export type SceneBudget = { actions: number; pages: number };

/** 「S1 始める（課題 n 個）」で選ぶ課題の数 */
export const MANY_ISSUES = 3;

/** 場面のテストに付ける注記の種類。説明に場面の名前を置く */
export const SCENE_ANNOTATION = "budget-scene";

export const BUDGET_SCENES = [
  { name: "S15 会話で指示する", budget: { actions: 1, pages: 0 } },
  { name: "S1 始める（課題 1 つ）", budget: { actions: 3, pages: 1 } },
  { name: "S1 始める（課題 n 個）", budget: { actions: 2 + MANY_ISSUES, pages: 1 } },
  // S2 は「最後に開いた会話」を R2 に出す場面で、#4 から R2 は区画の印でオーガナイザーを読まない（決定 10）。
  // 区画を読むに替える課題まで満たせないので、予算は表のまま持ち、場面のテストと記録の確かめから外す
  { name: "S2 いま", budget: { actions: 0, pages: 1 }, deferred: "#10・#399 で R2 が区画を読むまで満たせない" },
  { name: "S3 承認", budget: { actions: 2, pages: 1 } },
  { name: "S3 差し戻し", budget: { actions: 3, pages: 1 } },
  { name: "S4 問い", budget: { actions: 3, pages: 1 } },
  { name: "S5 通知から承認", budget: { actions: 2, pages: 1 } },
  { name: "S5 Slack から承認", budget: { actions: 3, pages: 2 } },
  // 表の「S2・S3 と同じ」は、開く（S2 の 0 手・1 ページ）と承認の詳細を読む（S3 の 2 手・1 ページ）の和とする
  { name: "S6 移動中に読む", budget: { actions: 2, pages: 2 } },
  { name: "サインインから", budget: { actions: 1, pages: 1 } },
] as const satisfies readonly { name: string; budget: SceneBudget; deferred?: string }[];

/** 後の課題まで満たせない場面の理由。無ければ null */
export const deferredOf = (scene: (typeof BUDGET_SCENES)[number]): string | null => ("deferred" in scene ? scene.deferred : null);

/** 待ち時間の記録がそろうことを求める場面（後の課題まで満たせない場面を除く） */
export const RECORDED_SCENES = BUDGET_SCENES.filter((scene) => deferredOf(scene) === null);

export type BudgetSceneName = (typeof BUDGET_SCENES)[number]["name"];
