// 主な作業のアクションの数（docs/nd-factory/fewer-actions.md の「数え方」と「数えた結果」）。apps/web/test/action-tasks.test.tsx がこの定数から作業のテストを作り、
// 主な流れの F1 だけは、本物のブラウザーで通す e2e（budget.spec.ts）が数える。
// 手数の目標の 9 場面（budget-scenes.ts）とは数え方が違う。こちらは、文字を入れることと、待って戻ることも 1 と数える

/** 作業の名前と、今のフロントで要るアクションの数。フロントを直して数が減ったら、ここも下げる */
export const ACTION_TASKS = [
  { name: "M2 登録した PC の NDF の認証（GitHub と Claude 1 件）を許可する", actions: 7 },
  { name: "M3 使用するチームを 1 つオフにする", actions: 4 },
  { name: "M4 nd ランタイムを更新する（自動の更新がオフ）", actions: 3 },
  { name: "M5 PC の登録を解除する", actions: 5 },
  { name: "A1 自分のシークレットを 1 件登録する", actions: 7 },
  { name: "A9 自分のシークレットをツールから 1 件登録する", actions: 6 },
  { name: "A2 自分のシークレットの値を変える", actions: 5 },
  { name: "A3 自分のシークレットを削除する", actions: 5 },
  { name: "A8 自分のシークレットを渡すプロジェクトを足す", actions: 4 },
  { name: "A4 Slack の通知先を追加する", actions: 5 },
  { name: "A5 通知に詳しい内容を出す", actions: 3 },
  { name: "A7 サインイン方法をもう 1 つつなぐ", actions: 4 },
  { name: "T1 チームに人を招待する", actions: 5 },
  { name: "T2 チームを GitHub と接続する（GitHub で選んだリポジトリだけを許す）", actions: 4 },
  { name: "T3 プロジェクトを作成する", actions: 4 },
  { name: "T4 プロジェクトにリポジトリを追加する", actions: 3 },
  { name: "T5 プロジェクトのシークレットを 1 件登録する", actions: 6 },
  { name: "T6 プロジェクトに AWS の連携を設定する", actions: 4 },
  { name: "T7 プロジェクトの共有文書の置き場を決める", actions: 4 },
  { name: "T8 プロジェクトのシークレットをツールから 1 件登録する", actions: 5 },
  { name: "N1 ndf 設定の値を自分のすべての PC で変える（ユーザー）", actions: 5 },
  { name: "N2 ndf 設定の値をリポジトリで変える（Pull Request）", actions: 6 },
  { name: "N3 ndf 設定のユーザーの値を削除する", actions: 4 },
  { name: "F1 サインインから最初のセッションを始めるまで（1 人目のオーナー・リポジトリ 1 つ・GitHub と Claude 1 件）", actions: 14 },
  { name: "F2 最初のセッションが始まってから最初の Issue の PR ができるまで（案内に沿う・承認の範囲は後で決める・Issue は 1 件を選ぶ）", actions: 6 },
  { name: "S1 新しいセッションを始める", actions: 2 },
  { name: "S4 動いているセッションにシークレットを渡す（候補 1 件）", actions: 3 },
  { name: "S5 セッションを停止する", actions: 2 },
  { name: "S6 停止中のセッションを再開する（いつも渡すシークレットだけ）", actions: 1 },
] as const satisfies readonly { name: string; actions: number }[];

/** 押す・書く相手。e2e は Playwright の Locator を、単体テストは jsdom の要素を包んだものを渡す */
export type ActionTarget = {
  click(): Promise<unknown>;
  fill(text: string): Promise<unknown>;
  selectOption(value: string): Promise<unknown>;
  waitFor(options: { state: "visible" }): Promise<unknown>;
};

export type ActionTaskName = (typeof ACTION_TASKS)[number]["name"];

export type ActionCounter = ReturnType<typeof countTaskActions>;

/** 1 つの作業のアクションを数える。フロントの操作は、どれもここを通す。リンクを押してページが移るのは、合わせて 1 と数える */
export function countTaskActions() {
  let actions = 0;
  const act = async (run: Promise<unknown>) => {
    actions += 1;
    await run;
  };
  return {
    /** 押す（リンク・確認のダイアログのボタン・チェックボックスとラジオを含む） */
    press: (target: ActionTarget) => act(target.click()),
    /** 選ぶ欄から選ぶ */
    select: (target: ActionTarget, value: string) => act(target.selectOption(value)),
    /** 文字を入れる。欄 1 つで 1 */
    fill: (target: ActionTarget, text: string) => act(target.fill(text)),
    /** 次へ進むために、target が出るのを待って戻る */
    waitBack: (target: ActionTarget) => act(target.waitFor({ state: "visible" })),
    count: () => actions,
  };
}

/** 決めた数と違えば落とす。減ったときも落とし、決めた数を下げさせる。下げないと、次に増えたことに気づけない */
export function assertActions(task: string, count: number, expected: number): void {
  if (count === expected) return;
  throw new Error(`${task} のアクションが${count > expected ? "増えた" : "減った（ACTION_TASKS の数を下げる）"}: ${count}（決めた数 ${expected}）`);
}
