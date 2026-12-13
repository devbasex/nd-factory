import { z } from "zod";
import { idOf } from "../ids.ts";
import { ndfAnswerWord } from "../ndf.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue, sha256Hex } from "../rows/common.ts";
import { decisionState, deliveryState, questionOption } from "../rows/decisions.ts";
import { githubIssueRef, githubRepo } from "../values.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem } from "./paging.ts";
import { APPROVAL_A, byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, QUESTION_A, SPRINT_A, uuid } from "./samples.ts";

// F11〜F13: 承認の依頼・問い（受け持つ子 #8）
const { read, write, human } = ownedBy("#8");

// ---- 形 ----

// 承認の依頼の種類。設計承認ゲート・リリース承認ゲート・レッドライン・起票の依頼（docs/nd-factory/detail/decisions.md の「区分が、だれが答えられるかを決める」）
const gate = z.enum(["design", "release", "redline", "issue_request"]);

const title = z.string().min(1).max(200);

// 一覧の行の共通の項目。rows/decisions.ts の承認の依頼の列に、承認待ちの一覧の 1 行の項目（画面の「承認待ちの一覧」）の
// 課題・題・始めたオーガナイザー（無ければ空）を足す
const waitingRow = {
  project_id: idOf("prj"),
  sprint_id: idOf("spr").nullable(),
  organizer_id: idOf("org").nullable(),
  organizer_title: title.nullable(),
  issues: z.array(githubIssueRef).max(20),
  title,
  state: decisionState,
  waiting_since: at.nullable(),
  version,
};
const approvalListRow = z.strictObject({ approval_id: idOf("apr"), gate, ...waitingRow });
type ApprovalListRow = z.infer<typeof approvalListRow>;
const questionListRow = z.strictObject({ question_id: idOf("qst"), human_only: z.boolean(), ...waitingRow });
type QuestionListRow = z.infer<typeof questionListRow>;

// 一覧のアイテム。承認待ちの一覧は state に waiting を指して、プロジェクトごとに読む。
// スプリントの詳細（R5）は sprint_id でそのスプリントの待ちだけに絞る
const listItem = z.strictObject({ state: decisionState.optional(), sprint_id: idOf("spr").optional(), ...projectsItem, ...pageItem });

// 理由と添える文の上限（docs/nd-factory/detail/api.md の「承認する以外の答えの理由」と画面の入力の項目）
const REASON_MAX = 10_000;
const text = z.string().min(1).max(REASON_MAX);
// 外す課題。設計承認ゲートの依頼の答えにだけ添える（ほかの依頼に付けたアイテムは API が拒む）
const dropIssues = z.array(z.int().min(1)).min(1).max(20).optional();

// 承認の答えの入力欄。差し戻しは理由が必須で、承認は理由を持たず、ほかの答えは任意
const APPROVAL_FIELDS = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("approved"), drop_issues: dropIssues }),
  z.strictObject({ answer: z.literal("request_changes"), reason: text, drop_issues: dropIssues }),
  z.strictObject({ answer: z.enum(ndfAnswerWord.exclude(["approved", "request_changes"]).options), reason: text.optional(), drop_issues: dropIssues }),
]);

const optionKey = z.string().min(1).max(100);
// 問いの答えの入力欄。選択肢のある問いは選択肢が必須で理由を添えられ、無い問いは文が回答の本文
const QUESTION_FIELDS = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("choice"), choice_id: optionKey, reason: text.optional() }),
  z.strictObject({ mode: z.literal("text"), text }),
]);

const BODY_MAX = 20_000;
const body = z.string().min(1).max(BODY_MAX);
const name = z.string().min(1).max(100);
const visibility = z.enum(["private", "internal", "public"]);

// 1 件の読み出しの共通の項目。一覧の行に、出したレーンと送達の状態を足す
const detailRow = { ...waitingRow, lane_id: idOf("lane").nullable(), delivery: deliveryState.nullable() };

// 承認の依頼の 1 件。依頼の行に、承認資料（docs/nd-factory/detail/decisions.md の「承認資料」）と答えを足す
const approvalDetail = z.strictObject({
  approval_id: idOf("apr"),
  gate,
  ...detailRow,
  material_digest: sha256Hex,
  // 目的・差分の要約・決めたこと・検査の結果・リンクの本文（Markdown）。起票の依頼は持たない
  material: body.nullable(),
  pull_request: z
    .strictObject({
      url: z.string().regex(/^https:\/\/github\.com\//).max(300),
      head_sha: z.string().regex(/^[0-9a-f]{40}$/),
      changed_files: z.int().min(0),
      changed_lines: z.int().min(0),
      ci: z.enum(["success", "failure", "pending", "none"]),
    })
    .nullable(),
  // 起票の依頼の送信先と中身。outcome は承認の後の起票の結果（docs/nd-factory/detail/decisions.md の「起票の依頼」の I21）
  issue_request: z
    .strictObject({
      repository: githubRepo,
      visibility,
      compared_visibility: visibility,
      title,
      body,
      labels: z.array(z.string().min(1).max(50)).max(20),
      outcome: z.strictObject({ created: z.boolean(), reason: z.enum(["destination_unregistered", "visibility_widened"]).nullable() }).nullable(),
    })
    .nullable(),
  // 承認ゲートの結果の routes のキー。起票の依頼は持たない
  routes: z.array(ndfAnswerWord).max(ndfAnswerWord.options.length),
  answer: z
    .strictObject({
      word: ndfAnswerWord,
      reason: text.nullable(),
      drop_issues: z.array(z.int().min(1)).max(20),
      answered_by_name: name,
      answered_at: at,
    })
    .nullable(),
});
type ApprovalDetail = z.infer<typeof approvalDetail>;

// 問いの 1 件。options が空なら選択肢の無い問い
const questionDetail = z.strictObject({
  question_id: idOf("qst"),
  human_only: z.boolean(),
  ...detailRow,
  category: name,
  body,
  background: body.nullable(),
  options: z.array(questionOption.extend({ key: optionKey })).max(20),
  recommended: optionKey.nullable(),
  answer: z.strictObject({ choice_id: optionKey.nullable(), text: text.nullable(), answered_by_name: name, answered_at: at }).nullable(),
});
type QuestionDetail = z.infer<typeof questionDetail>;

// ---- 見本 ----

const waiting = (over: Partial<ApprovalListRow>) => ({
  project_id: PROJECT_A,
  sprint_id: SPRINT_A,
  organizer_id: null,
  organizer_title: null,
  issues: ["acme/web#12"],
  title: "作り物の題",
  state: "waiting" as const,
  waiting_since: "2026-01-02T02:00:00.000Z",
  version: 1,
  ...over,
});
const approval = (id: string, g: ApprovalListRow["gate"], over: Partial<ApprovalListRow>): ApprovalListRow => ({
  approval_id: id,
  gate: g,
  ...waiting(over),
});
const question = (id: string, over: Partial<QuestionListRow>): QuestionListRow => ({
  question_id: id,
  human_only: false,
  ...(waiting(over) as Omit<QuestionListRow, "question_id" | "human_only">),
});

// 一覧では答えを待つのに、答えを送ると今の状態と食い違う見本の依頼。受付が終わった依頼と、資料が変わった依頼
// （approvals.answer の拒む見本。確定待ちが、つながった後に今の状態と合うものだけ確定することを確かめる）
const APPROVAL_CLOSED = `apr_${uuid(0xd042)}`;
const APPROVAL_CHANGED = `apr_${uuid(0xd052)}`;

// 待ち始めた時刻は、API の返す順にせず混ぜる。画面が古い順に並べ直すことを確かめられるようにする
const APPROVALS: ApprovalListRow[] = [
  approval(APPROVAL_A, "design", {
    title: "ログイン画面の設計の承認",
    organizer_id: ORG_ACTIVE,
    organizer_title: "ログイン画面の課題を進める",
    waiting_since: "2026-01-02T01:00:00.000Z",
  }),
  approval(`apr_${uuid(0xd012)}`, "redline", { title: "課金に触れる操作の確認", waiting_since: "2026-01-02T02:30:00.000Z" }),
  approval(`apr_${uuid(0xd022)}`, "release", {
    project_id: PROJECT_B,
    issues: ["acme/api#34"],
    title: "請求の API のリリース承認",
    waiting_since: "2026-01-02T00:30:00.000Z",
  }),
  approval(APPROVAL_CLOSED, "redline", { sprint_id: null, title: "受付の終わった依頼の確認", waiting_since: "2026-01-02T01:40:00.000Z" }),
  approval(APPROVAL_CHANGED, "redline", { sprint_id: null, title: "資料の変わった依頼の確認", waiting_since: "2026-01-02T01:50:00.000Z" }),
];
const QUESTIONS: QuestionListRow[] = [
  question(QUESTION_A, { title: "課題を分けますか", waiting_since: "2026-01-02T02:00:00.000Z" }),
  question(`qst_${uuid(0xd013)}`, {
    project_id: PROJECT_B,
    issues: ["acme/api#35"],
    title: "返す形をどちらにしますか",
    human_only: true,
    waiting_since: "2026-01-02T01:30:00.000Z",
  }),
];

const longest = { title: "t".repeat(200), issues: Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`), sprint_id: null };


// ---- 1 件の見本 ----

const ISSUE_APPROVAL = `apr_${uuid(0xd032)}`;
const TEXT_QUESTION = `qst_${uuid(0xd013)}`;
const DIGEST = "3f9a1c7e".repeat(8);
const ANSWERED_AT = "2026-01-02T03:10:00.000Z";

const MATERIAL = [
  "## 目的",
  "",
  "ログイン画面から、利用者がサインインできるようにします。",
  "",
  "## 決めたこと",
  "",
  "- サインインは外部の IdP に任せます",
  "- [課題](https://github.com/acme/web/issues/12)",
  "",
  "## 検査の結果",
  "",
  "単体テストと画面のテストが通りました。",
  "",
  "<script>alert(1)</script>",
].join("\n");

const DESIGN: ApprovalDetail = {
  approval_id: APPROVAL_A,
  gate: "design",
  ...waiting({ title: "ログイン画面の設計の承認", organizer_id: ORG_ACTIVE, organizer_title: "ログイン画面の課題を進める", issues: ["acme/web#12", "acme/web#13"], waiting_since: "2026-01-02T01:00:00.000Z" }),
  lane_id: `lane_${uuid(0xd004)}`,
  delivery: null,
  material_digest: DIGEST,
  material: MATERIAL,
  pull_request: { url: "https://github.com/acme/web/pull/14", head_sha: "0a1b2c3d".repeat(5), changed_files: 6, changed_lines: 240, ci: "success" },
  issue_request: null,
  routes: ["approved", "request_changes", "rejected"],
  answer: null,
};

const ISSUE_REQUEST: ApprovalDetail = {
  ...DESIGN,
  approval_id: ISSUE_APPROVAL,
  gate: "issue_request",
  title: "共通の部品の不具合の起票",
  sprint_id: null,
  lane_id: null,
  issues: [],
  material: null,
  pull_request: null,
  issue_request: {
    repository: "acme/ui",
    visibility: "private",
    compared_visibility: "private",
    title: "ボタンの文字が切れる",
    body: "幅の狭い端末で、ボタンの文字が切れます。",
    labels: ["bug"],
    outcome: null,
  },
  routes: [],
};

// 一覧の見本のほかの依頼（レッドライン・リリース）。ダミーの 1 件の読み出しは先頭を返すので、答えた後の見本のためだけに持つ
const OTHERS: ApprovalDetail[] = [`apr_${uuid(0xd012)}`, `apr_${uuid(0xd022)}`].map((id) => ({ ...DESIGN, approval_id: id }));
const APPROVAL_DETAILS = [DESIGN, ISSUE_REQUEST, ...OTHERS];

const answeredApproval = (d: ApprovalDetail, word: (typeof ndfAnswerWord.options)[number]): ApprovalDetail => ({
  ...d,
  state: "answered",
  waiting_since: null,
  version: d.version + 1,
  delivery: d.gate === "issue_request" ? null : "delivering",
  issue_request: d.issue_request === null ? null : { ...d.issue_request, outcome: { created: word === "approved", reason: null } },
  answer: { word, reason: word === "request_changes" ? "作り物の指摘" : null, drop_issues: [], answered_by_name: "acme", answered_at: ANSWERED_AT },
});

const OPTIONS = [
  { key: "split", label: "2 つに分ける", description: "画面と API を別の課題にします。" },
  { key: "keep", label: "分けない", description: "1 つの課題のまま進めます。" },
];

const CHOICE: QuestionDetail = {
  question_id: QUESTION_A,
  human_only: false,
  ...waiting({ title: "課題を分けますか", waiting_since: "2026-01-02T02:00:00.000Z" }),
  lane_id: `lane_${uuid(0xd004)}`,
  delivery: null,
  category: "ndf-ask:cost",
  body: "課題の差分が大きくなりそうです。2 つに分けますか。",
  background: "分けると、レビューは小さくなり、実行の回数が増えます。",
  options: OPTIONS,
  recommended: "split",
  answer: null,
};
const TEXT: QuestionDetail = {
  ...CHOICE,
  question_id: TEXT_QUESTION,
  human_only: true,
  category: "ndf-ask:legal",
  title: "返す形をどうしますか",
  body: "返す形の決まりを書いてください。",
  background: null,
  options: [],
  recommended: null,
};

const answeredQuestion = (d: QuestionDetail, choice: string | null, answerText: string | null): QuestionDetail => ({
  ...d,
  state: "answered",
  waiting_since: null,
  version: d.version + 1,
  delivery: "delivering",
  answer: { choice_id: choice, text: answerText, answered_by_name: "acme", answered_at: ANSWERED_AT },
});

const one = <T>(item: T) => ({ ok: true, item });
const answerResult = (key: "approval_id" | "question_id", id: string) => one({ [key]: id, state: "answered", version: 2 });
const answerShape = (key: "approval_id" | "question_id", kind: "apr" | "qst") =>
  okItem(z.strictObject({ [key]: idOf(kind), state: decisionState, version }));

// 長い本文の見本。英数字を長く続けると、生成の秘密の形の照らしが遅くなるので、日本語の文字にする
const longText = "長".repeat(BODY_MAX);

export const DECISION_OPERATIONS = [
  read("approvals.list", ["F7", "F11"], {
    item: listItem,
    result: okList(approvalListRow),
    rowId: "approval_id",
    examples: {
      normal: [list(APPROVALS)],
      edge: [list([approval(APPROVAL_A, "issue_request", { ...longest, organizer_id: ORG_ACTIVE, organizer_title: "t".repeat(200) })])],
      byProject: byProject(APPROVALS),
    },
  }),
  read("approvals.get", ["F11"], {
    item: z.strictObject({ approval_id: idOf("apr") }),
    result: okItem(approvalDetail),
    targetId: "approval_id",
    examples: {
      normal: [one(DESIGN), one(ISSUE_REQUEST)],
      edge: [one({ ...DESIGN, title: "t".repeat(200), material: longText, pull_request: null, delivery: null })],
      after: Object.fromEntries(
        ndfAnswerWord.options.map((word) => [`approvals.answer.${word}`, APPROVAL_DETAILS.map((d) => one(answeredApproval(d, word)))]),
      ),
    },
  }),
  human("approvals.answer", ["F12"], "approvals.get", IDEMPOTENT, {
    fields: APPROVAL_FIELDS,
    item: itemWith(APPROVAL_FIELDS, { approval_id: idOf("apr"), version, material_digest: sha256Hex, idempotency_key: uuidValue }),
    sameTarget: ["approval_id"],
    result: answerShape("approval_id", "apr"),
    after: [{ read: "approvals.get", target: "item.approval_id", discriminator: "answer" }],
    examples: {
      normal: APPROVAL_DETAILS.map((d) => answerResult("approval_id", d.approval_id)),
      edge: [],
      refusals: { [APPROVAL_CLOSED]: "state_mismatch", [APPROVAL_CHANGED]: "version_mismatch" },
    },
  }),
  read("questions.list", ["F7", "F13"], {
    item: listItem,
    result: okList(questionListRow),
    rowId: "question_id",
    examples: {
      normal: [list(QUESTIONS)],
      edge: [list([question(QUESTION_A, { ...longest, waiting_since: null })])],
      byProject: byProject(QUESTIONS),
    },
  }),
  read("questions.get", ["F13"], {
    item: z.strictObject({ question_id: idOf("qst") }),
    result: okItem(questionDetail),
    targetId: "question_id",
    examples: {
      normal: [one(CHOICE), one(TEXT)],
      edge: [one({ ...CHOICE, title: "t".repeat(200), body: longText, background: null, recommended: null })],
      after: {
        "questions.answer.choice": [CHOICE, TEXT].map((d) => one(answeredQuestion(d, "split", null))),
        "questions.answer.text": [CHOICE, TEXT].map((d) => one(answeredQuestion(d, null, "作り物の答え"))),
      },
    },
  }),
  // 「人だけか」が真の問いの要素だけを 403 human_only にする（決定 57）
  write("questions.answer", ["F13"], "run", { ...IDEMPOTENT, humanOnly: "per_item" }, {
    fields: QUESTION_FIELDS,
    item: itemWith(QUESTION_FIELDS, { question_id: idOf("qst"), version, idempotency_key: uuidValue }),
    sameTarget: ["question_id"],
    result: answerShape("question_id", "qst"),
    after: [{ read: "questions.get", target: "item.question_id", discriminator: "mode" }],
    examples: { normal: [CHOICE, TEXT].map((d) => answerResult("question_id", d.question_id)), edge: [] },
  }),
] as const;
