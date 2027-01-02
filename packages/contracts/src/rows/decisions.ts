import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { RESTART_ASK_SOURCE } from "../ndf-run.ts";
import { type Disconnection, TRIAGE_WINDOW_MS, triageWait, type TriageWait } from "../triage-window.ts";
import { conversationLanguage, githubIssueRef, githubRepo, issueTracker, utcDateTime } from "../values.ts";
import { developerMark } from "./audit.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex, STOP_TEXT_MAX, uuid, versionlessRow } from "./common.ts";
import { substitution } from "./local/acceptance-environments.ts";
import { askQuestionId } from "./local/malformed-asks.ts";

// db-decisions の行（承認の依頼・答え・承認資料）。規則は docs/nd-factory/detail/decisions.md にある

export const decisionState = z.enum(["waiting", "answered", "canceled"]);
export const deliveryState = z.enum(["pending", "delivering", "delivered", "failed"]);
// 答えを NDF へ渡せなかった理由。NDF の口が足りない・待っている承認が読んだものと違う・起動できなかった
export const deliveryReason = z.enum(["answer_unavailable", "approval_changed", "launch_failed"]);

// 承認の依頼の区分。要求の承認・本番へのマージの承認・NDF の知らない工程の承認・起票の依頼・リリースの確認（バージョンを出すか）・
// リリースの PR のマージの承認・`ndf ask` の質問・`ndf ask` の検証依頼（人にしかできない確認の手順）
// （docs/nd-factory/detail/decisions.md の「区分が、だれが答えられるかを決める」）。design（設計の承認）は、設計書かモックを先に作った Issue が、実装の前に求める（#2697）
export const approvalGate = z.enum(["requirement", "design", "merge", "other", "issue_request", "release", "release_pull", "ask", "verify"]);
export type ApprovalGate = z.infer<typeof approvalGate>;
// 区分は止まった工程の名前で決める。本文を読んで推し量らない
const GATES: Readonly<Record<string, ApprovalGate>> = { approve_requirement: "requirement", approve_design: "design", approve_merge: "merge", release: "release", release_pull: "release_pull", ask: "ask", ask_verification: "verify" };
/** 止まった工程の名前の区分 */
export const gateOf = (step: string): ApprovalGate => GATES[step] ?? "other";
// 承認の区分。人が承認するのは、要求の承認（これを作ってよいか）・設計の承認（この設計で実装を始めてよいか）・リリースの承認（本番へのマージ・リリース）の 3 つだけである。
// ほかの依頼（質問・検証依頼・起票の依頼・その他の質問）は承認と呼ばない（docs/nd-factory/detail/decisions.md の「承認の区分」）
export type ApprovalCategory = "requirement" | "design" | "release";
export const APPROVAL_CATEGORIES: Readonly<Record<ApprovalGate, ApprovalCategory | null>> = {
  requirement: "requirement",
  design: "design",
  merge: "release",
  release: "release",
  release_pull: "release",
  other: null,
  issue_request: null,
  ask: null,
  verify: null,
};
// 答えの語。rejected は起票の依頼だけが、reply は `ndf ask` の質問だけが、VERIFY_WORDS の 3 つは検証依頼だけが使う。
// drop（この課題を外す）は、廃止したスプリントの課題だけが使った（#632）。前の答えを読むためだけに残し、新しい答えには使わない
export const approvalWord = z.enum(["approved", "request_changes", "drop", "rejected", "reply", "as_expected", "different", "cannot"]);
// 検証依頼の答え。期待どおり・期待と違う（違った手順の番号と起きたことを添える）・できない（理由を添える。後でを含む）
export const VERIFY_WORDS = ["as_expected", "different", "cannot"] as const satisfies readonly z.infer<typeof approvalWord>[];
export type VerifyWord = (typeof VERIFY_WORDS)[number];
// 答えの理由の上限
export const ANSWER_REASON_MAX = 2_000;

// 承認資料の本文（docs/nd-factory/detail/decisions.md の「承認資料」）。NDF の approval の項目のうち、読む人へ見せるもの。
// 無い項目は null、知らない項目は名前だけを unknown_fields に、上限で切った項目は名前を truncated に持つ
export const MATERIAL_SUMMARY_MAX = 20_000;
export const MATERIAL_DIFF_MAX = 1_048_576;
export const MATERIAL_ITEMS_MAX = 100;
export const MATERIAL_PULLS_MAX = 500;
// 本番へのマージの材料の含む Pull Request の上限
export const MERGE_PULLS_MAX = 100;
// GitHub の Pull Request のタイトルの上限（GitHub は 256 字で切る）
export const PULL_TITLE_MAX = 256;
// 承認の 1 件が返す Pull Request のタイトルの上限。依頼の Pull Request 1 つと、含む Pull Request
export const PULL_TITLES_MAX = MERGE_PULLS_MAX + 1;
const fieldNames = z.array(z.string().min(1).max(100)).max(50);
const materialLine = z.string().max(2_000);
export const designFinding = z.strictObject({
  severity: z.string().max(32),
  aspect: z.string().max(64),
  path: z.string().max(500),
  line: z.int().min(0).nullable(),
  body: z.string().max(4_000),
});

// NDF が項目ごとに知らせる状態。値がある（known）・無いと確かめた（none。何が無いか）・取れなかった（unavailable。理由）。
// 項目そのものが無い資料は、その項目を知らない NDF か、前の nd ランタイムが作ったもの。フロントは「この NDF は知らせない」と出す
const told = <S extends z.ZodRawShape>(shape: S) =>
  z.discriminatedUnion("state", [z.strictObject({ state: z.literal("known"), ...shape }), z.strictObject({ state: z.literal("none"), detail: materialLine }), z.strictObject({ state: z.literal("unavailable"), reason: materialLine })]);
const lineList = z.array(materialLine).max(MATERIAL_ITEMS_MAX);
const impactArea = z.strictObject({ result: z.enum(["changed", "unchanged", "unchecked"]), detail: materialLine });
const unverifiedItems = z.array(z.strictObject({ what: materialLine, impact: materialLine })).max(MATERIAL_ITEMS_MAX);
export const toldMaterial = {
  // 変わる動作
  behavior_change: told({ before: materialLine, after: materialLine }),
  // 影響する範囲
  impact: told({ changed: lineList, api: impactArea, data: impactArea, config: impactArea }),
  // 確認結果（受け入れ条件・承認を求めた時点の CI・レビュー）
  criteria: told({ items: z.array(z.strictObject({ criterion: materialLine, met: z.boolean(), test: materialLine })).max(MATERIAL_ITEMS_MAX) }),
  ci: told({ result: z.enum(["passed", "failed", "running"]), head: z.string().max(64), passed: z.int().min(0), failed: lineList, running: lineList }),
  review: told({ rounds: z.int().min(0), fixes: z.int().min(0), findings: z.array(designFinding.extend({ round: z.int().min(0), handed_to_fix: z.boolean() })).max(MATERIAL_ITEMS_MAX) }),
  // 確かめていないこと。取れなかったときも、NDF が見つけたものがあれば items に持つ
  unverified: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("known"), items: unverifiedItems }),
    z.strictObject({ state: z.literal("none"), detail: materialLine }),
    z.strictObject({ state: z.literal("unavailable"), reason: materialLine, items: unverifiedItems }),
  ]),
  // 元に戻す方法
  rollback: told({ steps: z.string().max(4_000), minutes: z.int().min(0), data_change: z.boolean() }),
  change_size: told({ files: z.int().min(0), additions: z.int().min(0), deletions: z.int().min(0) }),
  // ここからリリースの確認だけが持つ。利用者への影響・含む PR・バージョンの理由
  user_impact: told({ features: lineList, fixes: lineList, compatibility: materialLine }),
  included_pulls: told({ items: z.array(z.strictObject({ number: z.int().min(1), title: materialLine })).max(MATERIAL_PULLS_MAX) }),
  level_reason: told({ text: materialLine }),
} as const;
export type ToldName = keyof typeof toldMaterial;

// Issue の Pull Request 1 つの、設計書の章とモック（docs/nd-factory/detail/decisions.md の「設計書とモックの項目」）。設計の承認は先に作ったもの、
// リリースの承認はリリースに入る Issue ごとの変わった所を持つ。url は、承認するコミットのファイルを指す GitHub の URL
export const DESIGN_FILES_MAX = 100;
export const DESIGN_DIFF_MAX = 20_000;
const designUrl = z.string().min(1).max(2_000);
const designAbout = {
  issue: z.int().min(1).nullable(),
  pr: z.int().min(1),
  title: materialLine.nullable(),
  // 設計の承認を済ませた Issue だけが持つ。承認した設計の Pull Request の URL と、承認したコミット
  approved: z.strictObject({ pull: designUrl, commit: z.string().min(1).max(64) }).optional(),
};
const designRow = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("known"),
    ...designAbout,
    chapters: z.array(z.strictObject({ path: z.string().min(1).max(500), chapter: materialLine, change: materialLine, url: designUrl })).max(DESIGN_FILES_MAX),
    mocks: z.array(z.strictObject({ path: z.string().min(1).max(500), screen: materialLine, url: designUrl })).max(DESIGN_FILES_MAX),
    // 承認した設計から変わったファイル。設計の承認を済ませた Issue だけが持ち、ほかは空
    changes: z.array(z.strictObject({ path: z.string().min(1).max(500), removed: z.boolean(), diff: z.string().max(DESIGN_DIFF_MAX), url: designUrl })).max(DESIGN_FILES_MAX),
    // 設計書を直さなかった理由
    detail: materialLine.optional(),
  }),
  z.strictObject({ state: z.literal("none"), ...designAbout, detail: materialLine }),
  z.strictObject({ state: z.literal("unavailable"), ...designAbout, reason: materialLine }),
]);

// `ndf ask` の質問の判断資料（docs/nd-factory/detail/decisions.md の「判断資料」）。NDF の質問（ask.schema.json の question）のうち、読む人へ見せるもの。
// 抜粋は NDF が実物から取ったもので、nd ランタイムと API が伏せ字を通し、上限で切る
export const ASK_EXCERPT_LINES = 48;
export const ASK_EXCERPT_MAX = 4_000;
export const ASK_LABEL_MAX = 200;
export const ASK_TEXT_MAX = 2_000;
/** 判断資料の並び（分かったこと・根拠・リンク・比べる観点）の、それぞれの件数の上限 */
export const ASK_ITEMS_MAX = 20;
/** 判断資料の根拠の URL の上限。途中で切ると別の所を指すので、超えたら載せない */
export const ASK_URL_MAX = 500;

type Clipped = { readonly excerpt: string; readonly clipped: boolean };

/** 抜粋を行と字の上限で切る。切ったら clipped が真 */
function clipExcerpt(text: string, lines: number, max: number): Clipped {
  let excerpt = text.split("\n").slice(0, lines).join("\n");
  if (excerpt.length > max) excerpt = excerpt.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
  return { excerpt, clipped: excerpt.length < text.length };
}

/** 判断資料の抜粋を上限（ASK_EXCERPT_LINES・ASK_EXCERPT_MAX）で切る。nd ランタイムと API が同じ切り方をする */
export const clipAskExcerpt = (text: string): Clipped => clipExcerpt(text, ASK_EXCERPT_LINES, ASK_EXCERPT_MAX);
const ASK_LONG_MAX = 4_000;
const askText = z.string().min(1).max(ASK_TEXT_MAX);
export const askEvidence = z.strictObject({
  // link は、NDF の質問の links から来た資料。ref にリンクの見出しを持ち、抜粋は空
  kind: z.enum(["file", "issue", "output", "link"]),
  ref: z.string().min(1).max(500),
  command: z.string().min(1).max(ASK_TEXT_MAX).nullable(),
  note: askText.nullable(),
  // 押して開くリンク。http と https だけで、サイトは問わない（「承認資料」）
  url: z.string().min(1).max(ASK_URL_MAX).nullable(),
  excerpt: z.string().max(ASK_EXCERPT_MAX),
  clipped: z.boolean(),
  redacted: z.boolean(),
});
export const askOption = z.strictObject({
  label: z.string().min(1).max(ASK_LABEL_MAX),
  changes: askText,
  // 比べる観点の名前と値。どの選択肢も同じ観点を持つ
  compare: z.array(z.strictObject({ name: z.string().min(1).max(100), value: askText })).max(ASK_ITEMS_MAX),
  sample: z.string().min(1).max(ASK_LONG_MAX).nullable(),
});
export const askMaterial = z.strictObject({
  // NDF の質問の ID。答えを渡すときに使う
  question_id: askQuestionId,
  source: z.string().min(1).max(100),
  question: askText,
  blocked: askText,
  findings: z.array(askText).min(1).max(ASK_ITEMS_MAX),
  // 根拠（evidence）の後ろに、リンク（links）を並べる。上限はそれぞれに当てる
  evidence: z.array(askEvidence).min(1).max(2 * ASK_ITEMS_MAX),
  options: z.array(askOption).min(2).max(4),
  recommendation: z.strictObject({ option: z.string().min(1).max(ASK_LABEL_MAX), reason: askText }),
  changes_if: askText.nullable(),
  reversible: askText.nullable(),
  asked_at: utcDateTime,
  // 今の中身が、NDF の `ndf ask revise` の何回目の直しの後か（直していなければ 0）。回答に添えて NDF へ返す。返さない版の NDF と、送らない nd ランタイムの依頼は持たない（#3581）
  revision: z.int().min(0).optional(),
  // 設計の承認の質問だけが持つ。どの Issue の設計かと、設計書の「移す先の設定」にある、機能を移す先のリポジトリ（無ければ空）。
  // 分離の範囲の承認の記録として、確定のカードを出さずにプロジェクトを作ってよいかを決めるのに使う（#3675）。送らない前の nd ランタイムの依頼と、ほかの質問には無い
  design: z.strictObject({ issue: z.int().min(1), targets: z.array(githubRepo).max(ASK_ITEMS_MAX) }).optional(),
});
export type AskMaterial = z.infer<typeof askMaterial>;

// `ndf ask` の検証依頼の材料（docs/nd-factory/detail/decisions.md の「検証依頼」）。NDF の検証リクエスト（ask.schema.json の verification の request）の欄で、
// 書式の欄と手順を NDF の決めた順に持つ。手順は、開く所・すること・こうなれば正しい、を分けて持つ
export const VERIFY_STEPS_MAX = 50;
export const verifyStep = z.strictObject({ open: askText, do: askText, expect: askText });
export const verifyMaterial = z.strictObject({
  // NDF の質問の ID。答えを渡すときに使う
  question_id: askMaterial.shape.question_id,
  title: askText,
  // 対象の Issue か PR（#<番号>）・その題・確かめるバージョン
  target: z.strictObject({ ref: z.string().regex(/^#\d+$/).max(20), title: askText, version: askText }),
  purpose: askText,
  why_you: askText,
  cost: askText,
  preparation: askText,
  steps: z.array(verifyStep).min(1).max(VERIFY_STEPS_MAX),
  rollback: askText,
  asked_at: utcDateTime,
  revision: askMaterial.shape.revision,
  // 受け入れテストの行の ID（docs/nd-factory/human-checks.md の「人の番」）。付いた依頼は人だけが答える。受け入れテストでない依頼と、送らない nd ランタイムの依頼は持たない
  acceptance_test_id: z.string().min(1).max(200).optional(),
  // NDF の検証リクエストに着手の条件（condition）があるか。偽なら、「期待どおり」のボタンを「済んだ」と出す。欄が無ければ、送らない nd ランタイムの依頼で、分からない（偽と読まない）
  has_condition: z.boolean().optional(),
});
export type VerifyMaterial = z.infer<typeof verifyMaterial>;

// 依頼の前置き（docs/nd-factory/detail/decisions.md の「依頼の前置き」、#3485）。質問・承認の依頼・検証依頼・計画が組む承認の行のどれでも、NDF が足した項目を同じ名前で持つ。
// 項目を持たない前の版の NDF の依頼は、前置きごと持たない。どの項目も省ける
export const BRIEF_TEXTS = ["premise", "problem", "to_decide", "background", "happens_next"] as const;
/** 直した経緯の、残す回数の上限。超えたら古いものから減らす */
export const BRIEF_REVISIONS_MAX = 20;
/** 承認か選択の対象。version は対象の版（コミットなど）、url は開く所 */
const briefTarget = z.strictObject({ title: askText, version: askText.optional(), url: z.string().min(1).max(ASK_URL_MAX).optional() });
export const requestBrief = z.strictObject({
  // 頼んでいること。承認・選択・作業（検証依頼）
  asks_for: z.enum(["approval", "choice", "work"]).optional(),
  target: briefTarget.optional(),
  // 前提（何の話か）・課題（今、何に困っているか）・決めたいこと・背景・承認した（選んだ）直後に起きること
  premise: askText.optional(),
  problem: askText.optional(),
  to_decide: askText.optional(),
  background: askText.optional(),
  happens_next: askText.optional(),
  // 何を決めるかの 1 文の要約。通知の題だけに使い、フロントの依頼の詳細には出さない（#3980）。送らない NDF がある
  headline: askText.optional(),
  // NDF の質問の短い ID（ID の始めの 8 字）。NDF の ID を持たない依頼には無い
  short_id: z.string().regex(/^[0-9a-f]{8}$/).optional(),
  // 直した経緯。古い順で、fields は直した項目の NDF での名前
  revisions: z.array(z.strictObject({ at: utcDateTime, reason: askText, fields: z.array(z.string().min(1).max(100)).max(ASK_ITEMS_MAX) })).min(1).max(BRIEF_REVISIONS_MAX).optional(),
  // 上限で切ったか減らした前置きの項目の名前。前提・課題・決めたいことの無い依頼では、フロントは前置きを出さないので、資料の truncated とは分ける
  truncated: fieldNames.min(1).optional(),
});
export type RequestBrief = z.infer<typeof requestBrief>;

// 要求の承認の資料（docs/nd-factory/detail/decisions.md の「要求の承認の資料」）。知らせない NDF があるので、どの項目も省ける
const requirementMaterial = {
  // 何のために作るか
  purpose: materialLine.optional(),
  // 承認する、Issue の受け入れ条件。作る前なので、満たしたかと確かめたテストは持たない（確認結果の criteria とは別）
  acceptance_criteria: lineList.optional(),
  // 変えないこと
  unchanged: lineList.optional(),
  // 「決めること」と、推す案と理由
  decisions: z.array(z.strictObject({ decide: materialLine, recommendation: materialLine, reason: materialLine })).max(MATERIAL_ITEMS_MAX).optional(),
  // 前に承認した受け入れ条件。承認を取り直すときだけ持つ。前に人が承認した依頼があれば API が入れ（#2560）、無ければ NDF が知らせた値のまま
  approved_criteria: lineList.optional(),
} as const;

export const approvalMaterial = z.strictObject({
  // 設計の要約（Markdown）
  summary: z.string().max(MATERIAL_SUMMARY_MAX).nullable(),
  // 設計のレビューの結果。省いた設計は skipped に理由を持つ
  design_review: z
    .strictObject({ skipped: materialLine.nullable(), rounds: z.int().min(0).nullable(), findings: z.array(designFinding).max(50) })
    .nullable(),
  // 設計の文書の差分（文字として見せる）
  diff: z.string().max(MATERIAL_DIFF_MAX).nullable(),
  // 本番へのマージの材料。NDF が「何が無いか」を書いた欄も、そのまま持つ
  merge: z
    .strictObject({
      pulls: z.array(materialLine).max(MERGE_PULLS_MAX),
      head: z.string().max(64).nullable(),
      into: materialLine.nullable(),
      deploys_checked: z.array(materialLine).max(100),
      risks: z.array(materialLine).max(200),
      reask: materialLine.nullable(),
    })
    .nullable(),
  // リリースの PR が出すバージョン
  version: z.string().max(64).optional(),
  // GitHub の上の承認かマージを待つとき、人がすること（NDF の文）
  on_github: materialLine.optional(),
  // 推奨（承認してよいか、直すか、直すならどう直すか。NDF の文）。知らせない NDF の資料には無い
  recommendation: materialLine.optional(),
  // リリースの PR が出すバージョンの残りの確認（まとめの Issue の URL と、残りの件数の NDF の文）。知らせない NDF の資料には無い
  confirmations: materialLine.optional(),
  // PR を作らないリリースが、選んだコミットの後に残す、まだ出さない変更（NDF の文）。ほかの承認の資料には無い
  unreleased: materialLine.optional(),
  ...requirementMaterial,
  // 依頼の前置き。どの区分の依頼も持てる
  brief: requestBrief.optional(),
  ...z.object(toldMaterial).partial().shape,
  // 設計書の章とモック。知らせない前の版の NDF の資料には無い
  designs: z.array(designRow).max(MATERIAL_PULLS_MAX).optional(),
  // `ndf ask` の質問だけが持つ判断資料
  ask: askMaterial.optional(),
  // `ndf ask` の検証依頼だけが持つ材料
  verify: verifyMaterial.optional(),
  unknown_fields: fieldNames,
  truncated: fieldNames,
  // 件数の上限で減らした並びの名前と、減らした数。名前は truncated にも入る。減らしていない資料と、送らない nd ランタイムの資料には無い
  omitted: z.array(z.strictObject({ name: z.enum(["findings", "evidence", "links", "compare"]), count: z.int().min(1) })).max(4).optional(),
});
export type ApprovalMaterial = z.infer<typeof approvalMaterial>;

// 依頼を出した者（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」「バトラーに替える」）。ワーカー（`ndf run` の AI）・レフェリー（`ndf supervisor`）・
// オーガナイザー（セッションの会話の AI）・バトラー（捌き専用の会話の AI）。ワーカーとレフェリーの依頼は、まずバトラーかオーガナイザーが捌く
export const approvalIssuer = z.enum(["worker", "referee", "organizer", "butler"]);
export type ApprovalIssuer = z.infer<typeof approvalIssuer>;
// 依頼をだれが捌いているか。butler はバトラー待ち・organizer はオーガナイザー待ちでフロントに出さない、human は人へ出した（欄の無い前の行も同じ）
export const triageState = z.enum(["butler", "organizer", "human"]);
export type TriageState = z.infer<typeof triageState>;
// 人へ出た理由。捌く者が人へ出した・捌く期限を過ぎた・バトラーもオーガナイザーもいない・PC の接続が長く切れていて捌けなかった（#3606）
export const triageReason = z.enum(["escalated", "timed_out", "no_organizer", "disconnected"]);
export type TriageReason = z.infer<typeof triageReason>;
export { TRIAGE_WINDOW_MS } from "../triage-window.ts";

type TriageFacts = { readonly triage?: TriageState | undefined; readonly triage_until?: string | undefined };

/** バトラーかオーガナイザーが捌いている（フロントに出さない）か。期限の前かは問わない */
export const isTriaging = (row: TriageFacts): boolean => row.triage === "butler" || row.triage === "organizer";

/** 捌く期限の今。捌く者を待っていないか、期限の無い行は null。triage_until は切断を数えない期限なので、そこから待ち始めた時刻を引く */
function waitOf({ triage, triage_until }: TriageFacts, nowMs: number, disconnections: readonly Disconnection[]): TriageWait | null {
  if ((triage !== "butler" && triage !== "organizer") || triage_until === undefined) return null;
  const windowMs = TRIAGE_WINDOW_MS[triage];
  return triageWait(Date.parse(triage_until) - windowMs, windowMs, disconnections, nowMs);
}

/** バトラー待ちかオーガナイザー待ちで、期限の前か。真なら人は答えられない（isAnswerable の held）。disconnections は、捌く会話のある PC の接続が切れていた間 */
export const isHeld = (row: TriageFacts, nowMs: number, disconnections: readonly Disconnection[]): boolean => waitOf(row, nowMs, disconnections)?.kind === "held";

/** 捌く期限（ISO 8601）。接続が切れていた間だけ延ばす。捌く者を待っていないか、期限を過ぎていれば null */
export function triageDueAtOf(row: TriageFacts, nowMs: number, disconnections: readonly Disconnection[]): string | null {
  const wait = waitOf(row, nowMs, disconnections);
  return wait?.kind === "held" ? new Date(wait.untilMs).toISOString() : null;
}

/** 期限の前で、今捌いている者。人へ出したか期限を過ぎていれば null */
export const triagedBy = (row: TriageFacts, nowMs: number, disconnections: readonly Disconnection[]): Exclude<TriageState, "human"> | null => (isHeld(row, nowMs, disconnections) && row.triage !== undefined && row.triage !== "human" ? row.triage : null);

/** 人へ出た理由。捌く者を待ったまま期限を過ぎたものは timed_out、接続が長く切れていたものは disconnected。人へ出していなければ null */
export const triageReasonOf = (row: TriageFacts & { readonly triage_reason?: TriageReason | undefined }, nowMs: number, disconnections: readonly Disconnection[]): TriageReason | null => {
  if (isTriaging(row)) {
    const wait = waitOf(row, nowMs, disconnections)?.kind ?? "timed_out";
    return wait === "held" ? null : wait;
  }
  return row.triage_reason ?? null;
};

/** 受け入れテストの検証依頼（行の ID の付いたもの）か。捌く者に回さず、人だけが答える（docs/nd-factory/human-checks.md の「人の番」） */
const isAcceptanceTest = (material: Pick<ApprovalMaterial, "verify"> | null): boolean => material?.verify?.acceptance_test_id !== undefined;

/** だれがいても捌く者に回さず、はじめから人へ出す依頼か。受け入れテストの検証依頼と、セッションの再起動を聞く質問（再起動を始められるのは持ち主だけ。docs/nd-factory/detail/session-restarts.md の「再起動」） */
export const isForPersonOnly = (material: Pick<ApprovalMaterial, "ask" | "verify"> | null): boolean => isAcceptanceTest(material) || material?.ask?.source === RESTART_ASK_SOURCE;

/**
 * オーガナイザーが代わりに答えてよいか。要求の承認・設計の承認・リリースの承認（承認の区分）・何を問うか分からない承認（other）・取り返しのつかない操作・はじめから人へ出す依頼（isForPersonOnly）は答えられない。
 * 取り返しのつかない操作は、NDF が印を付けるまで、`ndf ask` の質問のうち戻し方（reversible）を持たないもので見分ける。`nd-approvals` の行と API が同じものを使う
 */
export function organizerMayAnswer(gate: ApprovalGate, material: Pick<ApprovalMaterial, "ask" | "verify"> | null): boolean {
  if (APPROVAL_CATEGORIES[gate] !== null || gate === "other" || gate === "issue_request") return false;
  if (isForPersonOnly(material)) return false;
  if (gate === "ask") return material?.ask !== undefined && material.ask.reversible !== null;
  return true;
}

// 取り次ぎの資料（オーガナイザーが人へ出すときに付け直すもの）。選択肢は 2〜4 個で、承認と検証依頼の選択肢は、どの答えの語に当たるかを持つ。
// `ndf ask` の質問の選択肢は、元の質問の選択肢のどれに当たるか（option）を持つ。名前が元の選択肢と同じなら省ける（前の版が作った資料も同じに読む。#1489）
export const RELAY_TITLE_MAX = 200;
export const RELAY_SUMMARY_MAX = 4_000;
// 取り次ぎの資料を、人が上から読むだけで判断できる並び（決めること・推す回答と理由・要点・選ぶとどうなるか・読む資料）にする長さと数の上限（#1488）。
// 文の数は句点（。．！？!?、英文は後ろに空白か終わりの続く . も）で数える。上限は `nd-approvals escalate` が relayProblems（relay-rules.ts）で当てる
export const RELAY_DECIDE_MAX = 120;
export const RELAY_REASON_MAX = 300;
export const RELAY_REASON_SENTENCES = 2;
export const RELAY_POINTS_MAX = 5;
export const RELAY_POINT_MAX = 150;
export const RELAY_DESCRIPTION_MAX = 200;
export const RELAY_DOCUMENTS_MAX = 20;
export const RELAY_DOCUMENT_TITLE_MAX = 80;
export const RELAY_DOCUMENT_NOTE_MAX = 120;
// 読む資料が指せるもの。mock は共有文書に出したモックで、フロントの中で描かれた形で開く（#1698）。ほかは GitHub で開くリンクにできる（コマンドの出力はリンクにできないので指せない）
export const RELAY_DOCUMENT_KINDS = ["mock", "file", "issue", "commit"] as const;
// 読む資料に出す中身の上限（#1506）。抜粋の行と字、変わるファイルの数とパスの字。超えた分は、フロントのリンクで開いて読む
export const RELAY_EXCERPT_LINES = 24;
export const RELAY_EXCERPT_MAX = 1_500;
export const RELAY_FILES_MAX = 10;
export const RELAY_PATH_MAX = 200;

/** 読む資料の抜粋を上限（RELAY_EXCERPT_LINES・RELAY_EXCERPT_MAX）で切る */
export const clipRelayExcerpt = (text: string): Clipped => clipExcerpt(text, RELAY_EXCERPT_LINES, RELAY_EXCERPT_MAX);

const count = z.int().min(0);
// 変わるファイルと行数。files は先頭から RELAY_FILES_MAX 件で、total は全部の数
const relayChanges = z.strictObject({
  files: z.array(z.strictObject({ path: z.string().max(RELAY_PATH_MAX), additions: count, deletions: count })).max(RELAY_FILES_MAX),
  total: count,
  additions: count,
  deletions: count,
});
export type RelayChanges = z.infer<typeof relayChanges>;
// 読む資料の中身（#1506）。`nd-approvals escalate` が実物（gh と git）から取り、捌く AI は書かない。ファイルの行と Issue の節は、根拠と同じ excerpt に持つ。
// CI はチェックの数と、取った時点（as_of）。どの数も 0 なら、まだ結果が出ていない。取れなかった資料は unavailable
export const relayContent = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pull"),
    title: z.string().max(PULL_TITLE_MAX),
    changes: relayChanges,
    ci: z.strictObject({ passed: count, failed: count, running: count, as_of: utcDateTime }),
    reviews: z.strictObject({ approved: count, changes_requested: count, commented: count }),
  }),
  z.strictObject({ kind: z.literal("issue"), title: z.string().max(PULL_TITLE_MAX) }),
  z.strictObject({ kind: z.literal("commit"), title: z.string().max(PULL_TITLE_MAX), changes: relayChanges }),
  z.strictObject({ kind: z.literal("file") }),
  z.strictObject({ kind: z.literal("unavailable") }),
]);
export type RelayContent = z.infer<typeof relayContent>;
// 読む資料。根拠（askEvidence）の形に、題（title）と中身（content）と、指せるものにコミットとモックを足した。モックの ref は `<プロジェクトの ID>/<共有文書の ID>` で、url は持たない。前の版が作った資料は題と中身を持たない
export const relayEvidence = askEvidence.extend({
  kind: z.enum([...askEvidence.shape.kind.exclude(["link"]).options, "commit", "mock"]),
  title: z.string().min(1).max(RELAY_DOCUMENT_TITLE_MAX).optional(),
  content: relayContent.optional(),
});
export type RelayEvidence = z.infer<typeof relayEvidence>;
// 承認の依頼に当てられる語と、検証依頼に当てられる語（「期待と違う」は手順の番号が要るので当てない。フロントは検証依頼をいつも 3 つの答えの語で受ける）
export const RELAY_APPROVAL_WORDS = ["approved", "request_changes"] as const;
export const RELAY_VERIFY_WORDS = ["as_expected", "cannot"] as const;
export const relayOption = z.strictObject({
  label: z.string().min(1).max(ASK_LABEL_MAX),
  description: askText,
  word: z.enum([...RELAY_APPROVAL_WORDS, ...RELAY_VERIFY_WORDS]).optional(),
  option: z.string().min(1).max(ASK_LABEL_MAX).optional(),
});
export type RelayOption = z.infer<typeof relayOption>;
// premise（前提）・problem（課題）・to_decide（決めたいこと）・target（承認か選択の対象）は、依頼の前置きと同じ形（#3485）。前に保存した資料は持たないので、形では省ける。新しい資料の抜けは relayMissing（relay-rules.ts）で断る（#3880）
// no_mock は、要求の承認にモックが無い理由（#1698・#2560）。decide（決めること）と points（要点）は、前の版が作った資料に無い。summary（1 つの長い文）は前の版の資料だけが持つ
export const relayMaterial = z.strictObject({
  language: conversationLanguage,
  title: z.string().min(1).max(RELAY_TITLE_MAX),
  ...requestBrief.pick({ premise: true, problem: true, to_decide: true, target: true, headline: true }).shape,
  decide: z.string().min(1).max(RELAY_DECIDE_MAX).optional(),
  points: z.array(z.string().min(1).max(RELAY_POINT_MAX)).min(1).max(RELAY_POINTS_MAX).optional(),
  summary: z.string().min(1).max(RELAY_SUMMARY_MAX).optional(),
  options: z.array(relayOption).min(2).max(4),
  recommendation: z.strictObject({ option: z.string().min(1).max(ASK_LABEL_MAX), reason: askText }),
  free_text: z.boolean(),
  evidence: z.array(relayEvidence).max(RELAY_DOCUMENTS_MAX),
  no_mock: z.string().min(1).max(RELAY_DOCUMENT_NOTE_MAX).optional(),
});
export type RelayMaterial = z.infer<typeof relayMaterial>;

/** 取り次ぎの資料の選択肢が当たる、元の質問の選択肢の名前。当たる先を書いていなければ、選択肢の名前そのもの */
export const relayTargetOf = (option: Pick<RelayOption, "label" | "option">): string => option.option ?? option.label;

/** 元の質問の選択肢（askLabels）に当たらない、取り次ぎの資料の選択肢の名前 */
export const relayUnmatched = (options: readonly Pick<RelayOption, "label" | "option">[], askLabels: readonly string[]): string[] =>
  options.filter((o) => !askLabels.includes(relayTargetOf(o))).map((o) => o.label);

/**
 * 取り次ぎの資料の選択肢が、区分の答えに当たるか。質問は語を持たず、検証依頼と承認は区分の語だけを持つ。推す選択肢は選択肢のどれか。
 * 質問の選択肢は、元の質問の選択肢（askLabels。資料が無ければ null で確かめない）のどれかに当たり、ほかの区分は当たる先を持たない
 */
export function relayFits(gate: ApprovalGate, relay: Pick<RelayMaterial, "options" | "recommendation">, askLabels: readonly string[] | null = null): boolean {
  const words: readonly string[] | null = gate === "ask" ? null : gate === "verify" ? RELAY_VERIFY_WORDS : RELAY_APPROVAL_WORDS;
  const fits = relay.options.every((o) => (words === null ? o.word === undefined : o.word !== undefined && words.includes(o.word) && o.option === undefined));
  if (words === null && askLabels !== null && relayUnmatched(relay.options, askLabels).length > 0) return false;
  return fits && new Set(relay.options.map((o) => o.label)).size === relay.options.length && relay.options.some((o) => o.label === relay.recommendation.option);
}

// セッションのコンテナの実行から作った依頼の出所。会話のコンテナの ID は、セッションの ID と同じ
export const approvalOrigin = z.strictObject({ owner_id: idOf("usr"), machine_id: idOf("mch"), container_id: idOf("ses"), repository: githubRepo });

// 待ちの一覧を全部は読めなかった理由と件数。origin_unreadable はサブリポジトリの `origin`、tracker_unreadable は課題の管理先を今だけ読めない、
// output_broken は `ndf` の出力が壊れているか、主リポジトリでないクローンの `ndf run --status` を読めない、item_unknown は形に合わない 1 件を除いた、limit_exceeded は送る上限で切った
export const UNREAD_REASONS = ["origin_unreadable", "tracker_unreadable", "output_broken", "item_unknown", "limit_exceeded"] as const;
export const unreadWaiting = z.strictObject({ reason: z.enum(UNREAD_REASONS), count: z.int().min(1) });
export const unreadWaitings = z.array(unreadWaiting).max(UNREAD_REASONS.length);
export type UnreadWaiting = z.infer<typeof unreadWaiting>;

// 承認の依頼（PROJECT#<プロジェクト> / APPROVAL#<依頼>）。上書き。
// 依頼はセッションと Issue を指す。origin は依頼を出したセッションで、リリースの確認と質問は issue を持たないことがある。
// sprint_id と lane_id は、廃止したスプリントの依頼の行だけが持つ（#632）。前の依頼を読むためだけに残し、新しい行には書かない。その行は origin を持たない
// project_id は表と鍵の決まりで持ち、waiting の索引の区切りの鍵にもなる。答えるか取り消すと waiting_since を消す
export const approvalRow = overwriteRow(1, {
  approval_id: idOf("apr"),
  project_id: idOf("prj"),
  sprint_id: idOf("spr").optional(),
  lane_id: idOf("lane").optional(),
  origin: approvalOrigin.optional(),
  issue: githubIssueRef.optional(),
  // 依頼のリポジトリのチケットの管理先。GitHub でないときだけ付き、送らない前の nd ランタイムの行と前に書いた行には無い（#2359）
  tracker: issueTracker.optional(),
  gate: approvalGate,
  // 何を承認するか（NDF の文）
  title: z.string().min(1).max(200),
  // 何を決めるかの 1 文の要約（前置きの headline か、書き直した資料の headline）。通知の題が、資料を読まずに使う。付かない依頼と前に書いた行には無い（#3980）
  headline: z.string().min(1).max(200).optional(),
  // 検証依頼のかかる時間と影響（材料の cost を切ったもの）。一覧が資料を読まずに出す。ほかの区分と前に書いた行には無い
  estimate: z.string().min(1).max(200).optional(),
  // 承認資料に、もう一度承認を求めた理由（merge.reask）がある。一覧と通知が、資料を読まずに題の頭へ印を付ける。理由の無い依頼と前に書いた行には無い（#3721）
  reasked: z.literal(true).optional(),
  // 検証依頼の材料の、受け入れテストの行の ID。一覧と通知と 5 秒ごとの読み出しが、資料を読まずに、人が始めたテストの依頼かを決める。受け入れテストでない依頼には無い
  acceptance_test_id: verifyMaterial.shape.acceptance_test_id,
  // Issue の Pull Request か、リリースの PR の番号。まだ無ければ無い
  pr: z.int().min(1).optional(),
  // 承認資料の merge.head（資料に無ければ null）。一覧と待ちの数と通知が、PR の今の先頭と比べるために、大きい資料を読まずに済ませる。PR を持たない依頼と前に書いた行には無い（#2940）
  asked_head: z.string().max(64).nullable().optional(),
  material_digest: sha256Hex,
  state: decisionState,
  // 答えの ID は答えの要素の冪等の鍵（UUID）
  answer_id: uuid.optional(),
  delivery: deliveryState.optional(),
  // 渡せなかった理由と、NDF の理由の文。依頼は待ちに戻り、次の答えで消える
  delivery_reason: deliveryReason.optional(),
  delivery_text: z.string().max(STOP_TEXT_MAX).optional(),
  waiting_since: utcDateTime.optional(),
  // 作ったばかりか捌く者を待っていてまだ知らせていないか、答えを渡せずに待ちへ戻った。人を待つようになったら 1 回だけ通知の行を作って消す（PR の先頭と CI は、送る関数が確かめる）。
  // この印の無い行（前の版が作った行を含む）は、もう知らせてある
  notice_pending: z.literal(true).optional(),
  // 依頼を出した者。送らない前の nd ランタイムの行と前に書いた行には無く、オーガナイザーが出したものとして扱う
  issuer: approvalIssuer.optional(),
  // オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」）。欄の無い行は人へ出したものと同じ。
  // triage_until は butler か organizer の間だけ持つ捌く期限（PC の接続が切れていた分は、読むたびに延ばす）、triage_reason は人へ出た理由、relay は取り次ぎの資料を資料の切れ端の続き（RELAY_PART_FIRST から）に置いた印
  triage: triageState.optional(),
  triage_until: utcDateTime.optional(),
  triage_reason: triageReason.optional(),
  relay: z.literal(true).optional(),
  // 取り次ぎの資料を作った者。資料を受けたとき、依頼が待っていた捌く者を資料と一緒に書く。資料の無い行と、前に書いた行には無い（#3178）
  relay_by: triageState.exclude(["human"]).optional(),
  // 同じ出所と要約値の問いへ前の答えを送り直した後に、また来た依頼（docs/nd-factory/detail/decisions.md の「同じ問いへ前の答えを送り直す」）。捌く者へ頼む文に経緯を添える
  repeated: z.literal(true).optional(),
  // 持ち主だけが読める印。プロジェクトに登録していないリポジトリの質問と検証依頼に、作るときに付ける。origin.owner_id の本人のほかには、無い依頼と同じに扱う（#3487）
  owner_only: z.literal(true).optional(),
  // 確かめられない依頼の印。出した側の待ちの一覧に無く、その一覧が全部ではないときに、読めなかった理由と件数を書く（理由が届かなければ空の配列）。
  // 待っている依頼だけが持ち、一覧に戻るか、答えを待たなくなったら消す（#3558）
  unconfirmed: unreadWaitings.optional(),
});
export type ApprovalRow = z.infer<typeof approvalRow>;
export const approvalKey = (row: Pick<ApprovalRow, "project_id" | "approval_id">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `APPROVAL#${row.approval_id}` });

// 依頼の ID からプロジェクトを引く行（APPROVAL#<依頼> / REF）。依頼の ID だけを受ける操作の認可が、強い整合で読む
export const approvalRefRow = versionlessRow(1, { approval_id: idOf("apr"), project_id: idOf("prj") });
export type ApprovalRefRow = z.infer<typeof approvalRefRow>;
export const approvalRefKey = (row: Pick<ApprovalRefRow, "approval_id">): RowKey => ({ pk: `APPROVAL#${row.approval_id}`, sk: "REF" });

// 待っている承認から、セッションの依頼を引く行（MACHINE#<マシン> / OPEN#<セッション>#<要約値>）。
// 1 つの承認から依頼を 2 つ作らないための印で、待ちが解けたら消す
export const openApprovalRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: idOf("ses"),
  digest: sha256Hex,
  approval_id: idOf("apr"),
  project_id: idOf("prj"),
});
export type OpenApprovalRow = z.infer<typeof openApprovalRow>;
export const openApprovalKey = (row: Pick<OpenApprovalRow, "machine_id" | "container_id" | "digest">): RowKey => ({
  pk: `MACHINE#${row.machine_id}`,
  sk: `OPEN#${row.container_id}#${row.digest}`,
});

// 前に答えた問い（MACHINE#<マシン> / ANSWERED#<セッション>#<要約値>。表 local）。同じ出所と要約値の依頼に、前の答えを送り直すための索引で、
// 答えを渡し終えて待ちが解けたときに、渡した依頼を指して上書きする。答えた時刻から REPEAT_WINDOW_MS で TTL が消す（消えるまでの遅れは、読むときに答えた時刻で照らす）
export const REPEAT_WINDOW_MS = 24 * 60 * 60_000;
export const answeredDigestRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: idOf("ses"),
  digest: sha256Hex,
  approval_id: idOf("apr"),
  project_id: idOf("prj"),
  expire_at: expireAt,
});
export type AnsweredDigestRow = z.infer<typeof answeredDigestRow>;
export const answeredDigestKey = (row: Pick<AnsweredDigestRow, "machine_id" | "container_id" | "digest">): RowKey => ({
  pk: `MACHINE#${row.machine_id}`,
  sk: `ANSWERED#${row.container_id}#${row.digest}`,
});

// 承認資料の切れ端（APPROVAL#<依頼> / MATERIAL#<番号>）。資料の JSON を gzip で縮め、1 行の上限（400 KB）に収まるように切る
export const MATERIAL_PART_BYTES = 350_000;
export const materialPartRow = versionlessRow(1, { approval_id: idOf("apr"), part: z.int().min(0).max(99), body: z.instanceof(Uint8Array) });
export type MaterialPartRow = z.infer<typeof materialPartRow>;
// 取り次ぎの資料の切れ端の最初の番号。承認資料の切れ端はこれより前の番号に置く（1 MB の差分を縮めても数個）
export const RELAY_PART_FIRST = 90;
export const materialPartKey = (row: Pick<MaterialPartRow, "approval_id" | "part">): RowKey => ({ pk: `APPROVAL#${row.approval_id}`, sk: `MATERIAL#${String(row.part).padStart(2, "0")}` });

// 答えた主体。委任なら委任の ID も持つ
// organizer と butler は、マシンの持ち主のセッションのオーガナイザーかバトラーが自分で答えた（user_id はマシンの持ち主）。
// system は、同じ問いへの前の答えをサーバーが送り直した（user_id はマシンの持ち主）
export const answeredBy = z.strictObject({
  kind: z.enum(["human", "delegation", "organizer", "butler", "system"]),
  user_id: idOf("usr"),
  delegation_id: idOf("dlg").optional(),
});

// 答え（PROJECT#<プロジェクト> / APPROVAL#<依頼>#ANSWER#<答え>）。上書き。
// 確定した列を書き換えず、claimed_generation と ndf_event_seqs だけを空のときに 1 回書き足す（I5）。書き足しを読んだ version で照らすため、
// docs/nd-factory/detail/core.md の行の書き手の決定 2 で version を持つ
export const answerRow = overwriteRow(1, {
  answer_id: uuid,
  project_id: idOf("prj"),
  // 依頼の ID
  parent_id: idOf("apr"),
  word: approvalWord,
  reason: z.string().max(ANSWER_REASON_MAX).optional(),
  // `ndf ask` の質問の答えで選んだ選択肢の名前。文（reason）だけの答えには無い
  option: z.string().min(1).max(ASK_LABEL_MAX).optional(),
  // 検証依頼の「期待と違う」で、違った手順の番号（1 から）
  step: z.int().min(1).max(VERIFY_STEPS_MAX).optional(),
  // 受け入れテストを、要る環境の代わりに別の環境で行ったこと。始めた記録は後で消えるので、答えた時点のものを残す。代えていない答えには無い
  substitution: substitution.optional(),
  material_digest: sha256Hex.optional(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  answered_by: answeredBy,
  // 開発者モードの接続の印（操作の記録と同じもの）。ほかの答えには無い
  developer_mode: developerMark.optional(),
  // 質問に回答した人の、答えた時点の呼び名。マシンの API の関数は利用者のテーブルを読めないので、答えと一緒に残す（#939）。
  // 呼び名の無い人の答え・前に書いた行・質問でない答えには無い
  answered_by_name: z.string().min(1).max(100).optional(),
  answered_at: utcDateTime,
  claimed_generation: z.int().min(0).optional(),
  ndf_event_seqs: z.array(z.int().min(0)).optional(),
});
export type AnswerRow = z.infer<typeof answerRow>;
export const answerKey = (row: Pick<AnswerRow, "project_id" | "parent_id" | "answer_id">): RowKey => ({
  pk: `PROJECT#${row.project_id}`,
  sk: `APPROVAL#${row.parent_id}#ANSWER#${row.answer_id}`,
});

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const approvalCodec = rowCodec({ latest: { version: 1, schema: approvalRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: approvalKey });
export const approvalRefCodec = rowCodec({ latest: { version: 1, schema: approvalRefRow }, writeVersion: 1, keyOf: approvalRefKey });
export const openApprovalCodec = rowCodec({ latest: { version: 1, schema: openApprovalRow }, writeVersion: 1, keyOf: openApprovalKey });
export const materialPartCodec = rowCodec({ latest: { version: 1, schema: materialPartRow }, writeVersion: 1, keyOf: materialPartKey });
export const answeredDigestCodec = rowCodec({ latest: { version: 1, schema: answeredDigestRow }, writeVersion: 1, keyOf: answeredDigestKey });
export const answerCodec = rowCodec({ latest: { version: 1, schema: answerRow }, writeVersion: 1, repair: repairIdentity({ version: true }), keyOf: answerKey });
