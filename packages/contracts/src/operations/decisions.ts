import { z } from "zod";
import { idOf } from "../ids.ts";
import { okList } from "../operation.ts";
import { decisionState } from "../rows/decisions.ts";
import { githubIssueRef } from "../values.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem } from "./paging.ts";
import { APPROVAL_A, byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, QUESTION_A, SPRINT_A, uuid } from "./samples.ts";

// F11〜F13: 承認の依頼・問い（受け持つ子 #8）
const { read, write, human } = ownedBy("#8");

// ---- 形 ----

// 承認の依頼の種類。設計承認ゲート・リリース承認ゲート・レッドライン・起票の依頼（docs/design/execution.md の「区分と、だれが答えられるか」）
const gate = z.enum(["design", "release", "redline", "issue_request"]);

const at = z.iso.datetime();
const title = z.string().min(1).max(200);

// 一覧の行の共通の項目。data.md の承認の依頼の列に、承認待ちの一覧の 1 行の項目（screens.md の「承認待ちの一覧」）の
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
  version: z.int().min(1),
};
const approvalListRow = z.strictObject({ approval_id: idOf("apr"), gate, ...waitingRow });
type ApprovalListRow = z.infer<typeof approvalListRow>;
const questionListRow = z.strictObject({ question_id: idOf("qst"), human_only: z.boolean(), ...waitingRow });
type QuestionListRow = z.infer<typeof questionListRow>;

// 一覧のアイテム。承認待ちの一覧は state に waiting を指して、プロジェクトごとに読む
const listItem = z.strictObject({ state: decisionState.optional(), ...projectsItem, ...pageItem });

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
  read("approvals.get", ["F11"]),
  human("approvals.answer", ["F12"], "approvals.get", IDEMPOTENT),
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
  read("questions.get", ["F13"]),
  // 「人だけか」が真の問いの要素だけを 403 human_only にする（決定 57）
  write("questions.answer", ["F13"], "run", { ...IDEMPOTENT, humanOnly: "per_item" }),
] as const;
