// 1 台の PC で起きる組み合わせ（docs/nd-factory/refusal-rules.md の「1 台の PC で起きる組み合わせ」）を並べた、ただ 1 つの表。
// nd ランタイムの側（apps/nd-runtime/test/pc-combinations.test.ts）と API の側（apps/api/test/modules/pc-combinations.test.ts）が同じ行を流すので、
// 1 行足すと両方のテストが増える。落ちた不具合は、直す前にここへ 1 行足す。
// ここで見るのは、依頼と置き場が残るか・ほかの人に見えないか・送れない文を断るかである。理由の文と出し方は、それぞれを直す Issue のテストで見る

import { expect } from "vitest";

/** `owner/name`。web・api・docs はプロジェクトに登録してあり、lost は登録していない */
type CombinationRepository = "acme/web" | "acme/api" | "acme/docs" | "acme/lost";

/** 人の承認を待つ依頼。`from` 番目の段階（0 から）から待ち始め、`until` 番目の段階では待ち終えている */
export type CombinationAsk = { readonly issue: number; readonly repo: CombinationRepository; readonly from?: number; readonly until?: number };

export type CombinationSession = {
  readonly name: "a" | "b" | "c";
  /** first と second は同じ持ち主の 2 台、stranger は別のチームの人の、同じ名前の PC */
  readonly pc: "first" | "second" | "stranger";
  readonly project: "own" | "another" | "strangers";
  readonly role: "development" | "mission";
  /** PC の nd ランタイムと、コンテナの中の NDF の版 */
  readonly version: "new" | "old";
  readonly main: CombinationRepository;
  readonly subs: readonly CombinationRepository[];
  readonly asks: readonly CombinationAsk[];
};

/**
 * その段階で、セッションに起きていること。plan_failed・plan_broken・plan_unknown_version は計画を読めない・壊れている・知らない版、
 * origin_unreadable・tracker_unreadable はサブリポジトリの `origin`・課題の管理先を今だけ読めない、stopped は一時停止・待機・停止のどれか
 * （どれも、動いているコンテナから外れる）、away は PC ごと離れている
 */
export type CombinationTrouble = "plan_failed" | "plan_broken" | "plan_unknown_version" | "origin_unreadable" | "tracker_unreadable" | "stopped" | "away";

/** 1 つの段階。`kept` は、終わった後に残っているべき依頼（`<セッション>#<Issue>`） */
type CombinationPhase = { readonly trouble: Readonly<Partial<Record<CombinationSession["name"], CombinationTrouble>>>; readonly kept: readonly string[] };

/** まだ直していない側と、直す Issue の番号。直したら消す（消さないと、その側のテストが落ちる） */
export type CombinationPending = { readonly runtime?: number; readonly api?: number };

type Common = { readonly number: number; readonly title: string; readonly pending: CombinationPending };
export type SessionsCombination = Common & {
  readonly kind: "sessions";
  readonly sessions: readonly CombinationSession[];
  readonly phases: readonly CombinationPhase[];
  /** セッションの間で送れない文と、送った側に出る理由 */
  readonly refused: { readonly from: CombinationSession["name"]; readonly to: CombinationSession["name"]; readonly reason: "not_mission" } | null;
};
/** 開発コンテナの置き場が `count` 個ある組み合わせ */
export type PlacesCombination = Common & { readonly kind: "places"; readonly count: number };
export type PcCombination = SessionsCombination | PlacesCombination;

const session = (name: CombinationSession["name"], asks: readonly CombinationAsk[], over: Partial<CombinationSession> = {}): CombinationSession => ({ name, pc: "first", project: "own", role: "development", version: "new", main: "acme/web", subs: ["acme/api"], asks, ...over });
const WEB: CombinationAsk = { issue: 12, repo: "acme/web" };
const API: CombinationAsk = { issue: 21, repo: "acme/api" };
const DOCS: CombinationAsk = { issue: 31, repo: "acme/docs" };
const docs = (over: Partial<CombinationSession> = {}) => session("b", [DOCS], { main: "acme/docs", subs: [], ...over });

const sessions = (number: number, title: string, of: readonly CombinationSession[], phases: readonly CombinationPhase[], { pending = {}, refused = null }: Partial<Pick<SessionsCombination, "pending" | "refused">> = {}): SessionsCombination => ({ kind: "sessions", number, title, sessions: of, phases, pending, refused });
/** 何も起きていない段階 */
const calm = (...kept: string[]): CombinationPhase => ({ trouble: {}, kept });

/** 上限（50 件）まで待っている所へ、先頭に 1 件増える */
const OVER = Array.from({ length: 51 }, (_, index): CombinationAsk => ({ issue: 100 + index, repo: "acme/web", ...(index === 0 ? { from: 1 } : {}) }));
const overKeys = OVER.map(({ issue }) => `a#${issue}`);

export const PC_COMBINATIONS: readonly PcCombination[] = [
  sessions(1, "セッションが 2 つあり、計画が別々", [session("a", [WEB, API]), docs()], [calm("a#12", "a#21", "b#31")]),
  sessions(2, "同じリポジトリが、片方では主、もう片方ではサブ", [session("a", [], { main: "acme/api", subs: ["acme/web"] }), session("b", [API])], [calm("b#21")]),
  sessions(3, "2 つのセッションが、同じリポジトリの同じ PR を待つ", [session("a", [WEB]), session("b", [{ ...WEB, until: 1 }])], [calm("a#12", "b#12"), calm("a#12")], { pending: { api: 3558 } }),
  ...(
    [
      ["読めない", "plan_failed", {}],
      ["壊れている", "plan_broken", { runtime: 3558 }],
      ["知らない版である", "plan_unknown_version", {}],
    ] as const
  ).map(([title, trouble, pending]) => sessions(4, `片方の計画を読めない・壊れている・知らない版である: ${title}`, [session("a", [WEB, API]), docs()], [calm("a#12", "a#21", "b#31"), { trouble: { a: trouble }, kept: ["a#12", "a#21", "b#31"] }], { pending })),
  ...(
    [
      ["origin", "origin_unreadable"],
      ["課題の管理先", "tracker_unreadable"],
    ] as const
  ).map(([title, trouble]) =>
    sessions(5, `サブリポジトリの \`origin\` か課題の管理先を、今だけ読めない: ${title}`, [session("a", [WEB, API])], [calm("a#12", "a#21"), { trouble: { a: trouble }, kept: ["a#12", "a#21"] }, calm("a#12", "a#21")], { pending: { runtime: 3558, api: 3558 } }),
  ),
  sessions(6, "プロジェクトが別々で、同じリポジトリを使う", [session("a", [WEB]), session("b", [WEB], { project: "another", subs: [] })], [calm("a#12", "b#12")]),
  sessions(7, "登録していないリポジトリの承認", [session("a", [WEB, { issue: 41, repo: "acme/lost" }], { subs: ["acme/lost"] })], [calm("a#12", "a#41")], { pending: { api: 3493 } }),
  sessions(8, "片方を一時停止・待機・停止した", [session("a", [WEB, API]), docs()], [calm("a#12", "a#21", "b#31"), { trouble: { b: "stopped" }, kept: ["a#12", "a#21", "b#31"] }]),
  sessions(9, "一覧が送る上限を超える（待ち 51 件・置き場 33 個）: 待ち 51 件", [session("a", OVER)], [calm(...overKeys.slice(1)), calm(...overKeys)], { pending: { runtime: 3558, api: 3558 } }),
  { kind: "places", number: 9, title: "一覧が送る上限を超える（待ち 51 件・置き場 33 個）: 置き場 33 個", count: 33, pending: { runtime: 3561, api: 3561 } },
  sessions(10, "新しい版の PC と前の版の PC が並ぶ", [session("a", [WEB, API]), docs({ pc: "second", version: "old" })], [calm("a#12", "a#21", "b#31")]),
  sessions(11, "ミッションのセッションと開発のセッションが並ぶ", [session("a", [WEB], { role: "mission" }), docs(), session("c", [API], { main: "acme/api", subs: [] })], [calm("a#12", "b#31", "c#21")], { refused: { from: "b", to: "c", reason: "not_mission" } }),
  sessions(12, "PC が離れて、また戻る", [session("a", [WEB, API])], [calm("a#12", "a#21"), { trouble: { a: "away" }, kept: ["a#12", "a#21"] }, calm("a#12", "a#21")]),
  sessions(13, "2 台の PC に、同じプロジェクトのセッションがある", [session("a", [WEB, API]), docs({ pc: "second" })], [calm("a#12", "a#21", "b#31")]),
  sessions(14, "別のチームの人が、同じ PC の名前やリポジトリを使う", [session("a", [WEB]), session("b", [WEB], { pc: "stranger", project: "strangers", subs: [] })], [calm("a#12", "b#12")]),
];

/** セッションの、`phase` 番目の段階で待っている依頼 */
export const asksAt = ({ asks }: CombinationSession, phase: number): readonly CombinationAsk[] => asks.filter(({ from = 0, until = Number.POSITIVE_INFINITY }) => from <= phase && phase < until);

/** テストの名前。まだ直していない側には「今は落ちる」と、直す Issue の番号を付ける */
export const combinationName = ({ number, title, pending }: PcCombination, side: keyof CombinationPending): string => `${number}. ${title}${pending[side] === undefined ? "" : `（今は落ちる。#${pending[side]} が直す）`}`;

/**
 * 流した結果を、正しい結果と照らす。まだ直していない側は、違うことを確かめる（直ると、表の `pending` を消すまで落ちる）。
 * `it.fails` を使わないのは、流す途中の誤りまで「まだ直っていない」と数えないため
 */
export function expectOutcome(combination: PcCombination, side: keyof CombinationPending, actual: unknown, correct: unknown): void {
  const issue = combination.pending[side];
  if (issue === undefined) expect(actual).toEqual(correct);
  else expect(actual, `正しい結果になった。表の pending から ${side}（#${issue}）を消す`).not.toEqual(correct);
}
