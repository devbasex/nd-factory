import { z } from "zod";
import { idOf } from "../../src/ids.ts";
import { AFTER_ROWS, defineOperation, itemWith, okItem, okList } from "../../src/operation.ts";

// 操作の定義の器（入力欄の形・書いた後の反映先・役割別とプロジェクト別と書いた後の見本）を確かめるテスト用の操作。
// 本番の操作と同じ defineOperation で組み、生成物のファイルには書かない。値は作り物だけを使う

const uuid = (n: number): string => `01935b4e-7c2a-7d10-8f3e-${n.toString(16).padStart(12, "0")}`;
export const REVIEW_ID = `apr_${uuid(1)}`;
export const THREAD_ID = `spr_${uuid(2)}`;
export const PROJECT_A = `prj_${uuid(3)}`;
export const PROJECT_B = `prj_${uuid(4)}`;
const TEAM_ID = `team_${uuid(5)}`;
// 会話の行の ID。normal の 2 行と、書き込みが作る AFTER_ROWS 行
export const NORMAL_COMMENT_IDS = [`ntc_${uuid(10)}`, `ntc_${uuid(11)}`] as const;
export const CREATED_COMMENT_IDS = Array.from({ length: AFTER_ROWS }, (_, i) => `ntc_${uuid(20 + i)}`);
const AT = "2026-11-17T03:04:05Z";

// 承認の答え。差し戻しの枝だけ理由を必須にし、承認の枝は理由を持たない
export const REVIEW_FIELDS = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("approved") }),
  z.strictObject({ answer: z.literal("request_changes"), reason: z.string().min(1).max(2000) }),
  z.strictObject({ answer: z.literal("rejected"), reason: z.string().min(1).max(2000).optional() }),
]);

const reviewState = z.enum(["waiting", "approved", "request_changes", "rejected"]);
const reviewResult = (state: z.infer<typeof reviewState>) => ({ ok: true, item: { review_id: REVIEW_ID, state } });

export const FIXTURE_REVIEW_GET = defineOperation({
  name: "fixture_reviews.get",
  features: ["F1"],
  access: "read",
  delegationKind: "read",
  item: z.strictObject({ review_id: idOf("apr") }),
  result: okItem(z.strictObject({ review_id: idOf("apr"), state: reviewState })),
  examples: {
    normal: [reviewResult("waiting")],
    edge: [],
    after: {
      "fixture_reviews.answer.approved": [reviewResult("approved")],
      "fixture_reviews.answer.request_changes": [reviewResult("request_changes")],
      "fixture_reviews.answer.rejected": [reviewResult("rejected")],
    },
  },
  owner: "#28",
});

export const FIXTURE_REVIEW_ANSWER = defineOperation({
  name: "fixture_reviews.answer",
  features: ["F1"],
  access: "write",
  delegationKind: "run",
  idempotencyKey: true,
  fields: REVIEW_FIELDS,
  item: itemWith(REVIEW_FIELDS, { review_id: idOf("apr"), version: z.int().min(1), idempotency_key: z.uuid() }),
  sameTarget: ["review_id"],
  result: okItem(z.strictObject({ review_id: idOf("apr"), version: z.int().min(1) })),
  after: [{ read: "fixture_reviews.get", target: "item.review_id", discriminator: "answer" }],
  reasons: [
    { code: "fixture_cap_reached", status: 403, when: "always", ground: "capacity", keepsAccess: true },
    { code: "fixture_locked", status: 409, when: "always", ground: "wait" },
  ],
  owner: "#28",
});

const comment = z.strictObject({
  comment_id: idOf("ntc"),
  thread_id: idOf("spr"),
  body: z.string().min(1).max(4000),
  withdrawn_at: z.string().nullable(),
  // 取り下げの項目が指す元の項目
  withdraws: idOf("ntc").nullable(),
});
type Comment = z.infer<typeof comment>;
const row = (id: string, body: string, withdrawn: boolean, withdraws: string | null = null): Comment => ({
  comment_id: id,
  thread_id: THREAD_ID,
  body,
  withdrawn_at: withdrawn ? AT : null,
  withdraws,
});
const ALL_COMMENT_IDS = [...NORMAL_COMMENT_IDS, ...CREATED_COMMENT_IDS];

export const FIXTURE_COMMENT_LIST = defineOperation({
  name: "fixture_comments.list",
  features: ["F1"],
  access: "read",
  delegationKind: "read",
  item: z.strictObject({ thread_id: idOf("spr"), cursor: z.string().nullable() }),
  result: okList(comment),
  // 行は会話の ID（thread_id）も持つので、行自身の ID の項目を示す
  rowId: "comment_id",
  examples: {
    normal: [{ ok: true, items: NORMAL_COMMENT_IDS.map((id, i) => row(id, `sample ${i}`, false)), next_cursor: null }],
    edge: [],
    after: {
      "fixture_comments.create": CREATED_COMMENT_IDS.map((id, i) => row(id, `posted ${i}`, false)),
      "fixture_comments.withdraw": Object.fromEntries(
        ALL_COMMENT_IDS.map((id, i) => [id, { row: row(id, `withdrawn ${i}`, true), appended: row(`ntc_${uuid(40 + i)}`, `withdrawal ${i}`, false, id) }]),
      ),
    },
  },
  owner: "#28",
});

const COMMENT_FIELDS = z.strictObject({ body: z.string().min(1).max(4000) });

export const FIXTURE_COMMENT_CREATE = defineOperation({
  name: "fixture_comments.create",
  features: ["F1"],
  access: "write",
  delegationKind: "run",
  idempotencyKey: true,
  fields: COMMENT_FIELDS,
  item: itemWith(COMMENT_FIELDS, { thread_id: idOf("spr"), idempotency_key: z.uuid() }),
  sameTarget: "item",
  result: okItem(z.strictObject({ comment_id: idOf("ntc"), thread_id: idOf("spr") })),
  after: [{ read: "fixture_comments.list", target: "item.thread_id" }],
  examples: {
    normal: CREATED_COMMENT_IDS.map((id) => ({ ok: true, item: { comment_id: id, thread_id: THREAD_ID } })),
    edge: [],
  },
  owner: "#28",
});

const WITHDRAW_FIELDS = z.strictObject({ reason: z.string().min(1).max(2000).optional() });

const FIXTURE_COMMENT_WITHDRAW = defineOperation({
  name: "fixture_comments.withdraw",
  features: ["F1"],
  access: "write",
  delegationKind: "run",
  fields: WITHDRAW_FIELDS,
  item: itemWith(WITHDRAW_FIELDS, { comment_id: idOf("ntc"), thread_id: idOf("spr") }),
  sameTarget: "item",
  result: okItem(z.strictObject({ comment_id: idOf("ntc"), withdrawn_at: z.string() })),
  after: [{ read: "fixture_comments.list", target: "item.thread_id", appendedRef: "withdraws" }],
  owner: "#28",
});

const board = z.strictObject({ board_id: idOf("spr"), project_id: idOf("prj"), title: z.string().min(1).max(200) });
const boardList = (project: string, n: number) => ({
  ok: true,
  items: [{ board_id: `spr_${uuid(60 + n)}`, project_id: project, title: `board ${n}` }],
  next_cursor: null,
});

export const FIXTURE_BOARD_LIST = defineOperation({
  name: "fixture_boards.list",
  features: ["F1"],
  access: "read",
  delegationKind: "read",
  item: z.strictObject({ project_ids: z.array(idOf("prj")).min(1).max(20).optional(), cursor: z.string().nullable() }),
  result: okList(board),
  // 行はプロジェクトの ID も持つので、行自身の ID の項目を示す
  rowId: "board_id",
  examples: { byProject: { [PROJECT_A]: [boardList(PROJECT_A, 1)], [PROJECT_B]: [boardList(PROJECT_B, 2)] } },
  owner: "#28",
});

const team = z.strictObject({ team_id: idOf("team"), name: z.string().min(1).max(100), my_role: z.enum(["owner", "member"]) });
const teamList = (role: "owner" | "member") => ({ ok: true, items: [{ team_id: TEAM_ID, name: "acme", my_role: role }], next_cursor: null });

export const FIXTURE_TEAM_LIST = defineOperation({
  name: "fixture_teams.list",
  features: ["F1"],
  access: "read",
  delegationKind: "read",
  item: z.strictObject({ cursor: z.string().nullable() }),
  result: okList(team),
  examples: { byRole: { owner: [teamList("owner")], member: [teamList("member")] } },
  owner: "#28",
});

export const SCREEN_FIXTURE_OPERATIONS = [
  FIXTURE_REVIEW_GET,
  FIXTURE_REVIEW_ANSWER,
  FIXTURE_COMMENT_LIST,
  FIXTURE_COMMENT_CREATE,
  FIXTURE_COMMENT_WITHDRAW,
  FIXTURE_BOARD_LIST,
  FIXTURE_TEAM_LIST,
] as const;
