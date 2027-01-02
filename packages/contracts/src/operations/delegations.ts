import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { auditCount, developerMarkKind } from "../rows/audit.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { sessionNumber } from "../rows/local.ts";
import { secretName } from "../rows/secrets.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// F16・F20: 委任・操作の記録（受け持つ子 #11）。
// R14 のページが読み書きする操作の最初の形は #28 が書く
const { read, human } = ownedBy("#11");

const kind = z.enum(["read", "run", "manage"]);

// 委任の一覧の行（docs/nd-factory/detail/api.md の「委任」と、R14 のページの委任の一覧の項目）。token は持たない
const delegationRow = z.strictObject({
  delegation_id: idOf("dlg"),
  client_name: z.string().min(1).max(64),
  kind,
  project_ids: z.array(idOf("prj")).max(100),
  // 範囲に「自分の手元のマシン」を選んだ印。立つ委任だけ project_ids が空でよい
  scope_local_machines: z.boolean().optional(),
  expires_at: at,
  last_used_at: at.nullable(),
  state: z.enum(["active", "revoked", "expired"]),
});
type DelegationRow = z.infer<typeof delegationRow>;

// 発行の入力欄。期限は 1 時間〜30 日の範囲からフロントが選ばせる。範囲に「自分の手元のマシン」を選んだ委任（scope_local_machines が true）だけ、
// project_ids を空にできる。refinement は JSON Schema に出ないので、判別つきの union の 2 つの枝で書く
const CREATE_COMMON = {
  client_name: z.string().min(1).max(64),
  kind,
  expires_at: at,
};
const CREATE_FIELDS = z.discriminatedUnion("scope_local_machines", [
  z.strictObject({ ...CREATE_COMMON, scope_local_machines: z.literal(true), project_ids: z.array(idOf("prj")).max(100) }),
  z.strictObject({ ...CREATE_COMMON, scope_local_machines: z.literal(false), project_ids: z.array(idOf("prj")).min(1).max(100) }),
]);
// 取り消しの入力欄。理由は任意（docs/nd-factory/detail/api.md の「承認する以外の答えの理由」）
const REVOKE_FIELDS = z.strictObject({ reason: z.string().min(1).max(2000).optional() });

const delegation = (n: number, over: Partial<DelegationRow>): DelegationRow => ({
  delegation_id: `dlg_${uuid(0xf000 + n)}`,
  client_name: `acme-agent-${n}`,
  kind: "read",
  project_ids: [PROJECT_A],
  expires_at: "2026-01-09T03:04:05.000Z",
  last_used_at: "2026-01-02T02:00:00.000Z",
  state: "active",
  ...over,
});

const DELEGATIONS: DelegationRow[] = [
  delegation(1, { client_name: "acme-ci", kind: "run", project_ids: [PROJECT_A, PROJECT_B] }),
  delegation(2, { client_name: "acme-review", last_used_at: null }),
  delegation(3, { client_name: "acme-old", state: "revoked" }),
];

// 発行の書き込みが作る委任（k 件目の成功の結果と、一覧の k 件目の見本が同じ ID を持つ）
const CREATED: DelegationRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  delegation(0x10 + k, { client_name: `acme-new-${k + 1}`, last_used_at: null }),
);

// 取り消しの見本。一覧に現れうる行（normal の行と発行が作る行）ごとに、取り消した後の行
const REVOKED = Object.fromEntries(
  [...DELEGATIONS, ...CREATED].map((row): [string, AfterChange] => [row.delegation_id, { row: { ...row, state: "revoked" } }]),
);

export const DELEGATION_OPERATIONS = [
  read("delegations.list", ["F16"], {
    item: z.strictObject(pageItem),
    result: okList(delegationRow),
    rowId: "delegation_id",
    examples: {
      normal: [list(DELEGATIONS)],
      edge: [list([delegation(4, { client_name: "c".repeat(64) })])],
      after: { "delegations.create": CREATED, "delegations.revoke": REVOKED },
    },
  }),
  human("delegations.create", ["F16"], "delegations.list", IDEMPOTENT, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { idempotency_key: uuidValue }),
    // token は 1 度だけ返す。冪等の鍵の 2 回目（送り直し）は null を返す
    sameTarget: "item",
    result: okItem(z.strictObject({ delegation_id: idOf("dlg"), token: z.string().min(1).nullable() })),
    onceOnly: ["item.token"],
    after: [{ read: "delegations.list", target: "result.item.delegation_id" }],
    examples: {
      normal: CREATED.map((d, k) => ({ ok: true, item: { delegation_id: d.delegation_id, token: `example-delegation-token-${k + 1}` } })),
      edge: [],
    },
  }),
  human("delegations.revoke", ["F16"], "delegations.list", {}, {
    fields: REVOKE_FIELDS,
    item: itemWith(REVOKE_FIELDS, { delegation_id: idOf("dlg") }),
    sameTarget: ["delegation_id"],
    result: okItem(z.strictObject({ delegation_id: idOf("dlg"), state: z.literal("revoked") })),
    after: [{ read: "delegations.list", target: "item.delegation_id" }],
    examples: {
      normal: [{ ok: true, item: { delegation_id: DELEGATIONS[0]!.delegation_id, state: "revoked" } }],
      edge: [],
    },
  }),
] as const;

// 操作の記録の入口（R13 のページの入口の値）。runner は廃した受け口（#1204）で、その前の記録を読むために残す
const entry = z.enum(["screen", "api", "mcp", "runner", "machine", "github", "scheduled", "db_setup"]);

// 操作の記録の 1 行（R13 のページの項目と rows/audit.ts の操作の記録の列）。主体は人か、だれの委任のどのクライアントか、だれのどのミッションのセッションの AI か。
// 秘密と個人情報の値は記録に無いので、行の形にも持たない（I9）。対象は操作の対象の ID
const actor = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("human"), user_id: idOf("usr"), display_name: z.string().max(32) }),
  z.strictObject({
    kind: z.literal("delegation"),
    user_id: idOf("usr"),
    display_name: z.string().max(32),
    delegation_id: idOf("dlg"),
    client_name: z.string().min(1).max(64),
  }),
  // ミッションのセッションの AI。session_short_id は短いセッション ID の番号で、セッションを削除したなどで引けなければ null
  z.strictObject({ kind: z.literal("mission"), user_id: idOf("usr"), display_name: z.string().max(32), session_short_id: sessionNumber.nullable() }),
  // 主体の決まらない要求（定期ジョブ・GitHub・ランナーなど）
  z.strictObject({ kind: z.literal("system") }),
]);
const auditRow = z.strictObject({
  record_id: idOf("aud"),
  occurred_at: at,
  actor,
  entry,
  // 手元のマシンの操作の名前は、machine.approvals.create のように点を 2 つ持つ
  operation: z.string().regex(/^[a-z_]+(?:\.[a-z_]+)+$/),
  target: z.string().min(1).max(128).nullable(),
  // 開発者モードの印。読む人が自分の記録を読むときだけ返す（ほかの人には、開発者モードがあることを見せない）
  developer_mode: developerMarkKind.nullable(),
  // 件数にまとめた記録だけが持つ、まとめた要求の件数
  count: auditCount.optional(),
  // シークレットの値を見た記録だけが持つ、シークレットの名前。読むチームと違うチームが登録したものの記録では省く
  secret_name: secretName.optional(),
  result: z.strictObject({
    outcome: z.enum(["ok", "partial", "rejected"]),
    status: z.int().min(100).max(599),
    reasons: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).max(20),
  }),
});
type AuditRow = z.infer<typeof auditRow>;

// 絞り込みの入力欄（R13 のプロジェクト・主体・入口・期間）。どれも省ける。主体は利用者の ID で指す
const AUDIT_FIELDS = z.strictObject({
  project_id: idOf("prj").optional(),
  actor: idOf("usr").optional(),
  entry: entry.optional(),
  from: at.optional(),
  to: at.optional(),
});

const SELF = `usr_${uuid(0xb001)}`;
const OTHER = `usr_${uuid(0xb002)}`;
const audit = (n: number, over: Partial<AuditRow>): AuditRow => ({
  record_id: `aud_${uuid(0xf100 + n)}`,
  occurred_at: `2026-01-02T0${Math.min(n, 9)}:00:00.000Z`,
  actor: { kind: "human", user_id: SELF, display_name: "acme" },
  entry: "screen",
  operation: "projects.update",
  target: `prj_${uuid(0xa011)}`,
  developer_mode: null,
  result: { outcome: "ok", status: 200, reasons: [] },
  ...over,
});

// 自分と、自分の委任と、自分のミッションのセッションの AI の記録
const OWN_RECORDS: AuditRow[] = [
  audit(5, { actor: { kind: "mission", user_id: SELF, display_name: "acme", session_short_id: 12 }, entry: "mcp" }),
  audit(4, {}),
  audit(3, {
    actor: { kind: "delegation", user_id: SELF, display_name: "acme", delegation_id: DELEGATIONS[0]!.delegation_id, client_name: "acme-ci" },
    entry: "mcp",
    operation: "approvals.list",
  }),
];
// ほかの人とその委任の記録、主体の決まらない記録を含む（持ち主の見本）
const TEAM_RECORDS: AuditRow[] = [
  ...OWN_RECORDS,
  audit(2, {
    actor: { kind: "human", user_id: OTHER, display_name: "acme-dev" },
    operation: "seats.update",
    count: 1234,
    result: { outcome: "rejected", status: 403, reasons: ["role_insufficient"] },
  }),
  // 廃止したスプリントの操作の、前の記録（#632）。記録は操作の名前の文字のまま残り、今の操作の表に無くても読める
  audit(1, { actor: { kind: "system" }, entry: "scheduled", operation: "sprints.cancel", target: null }),
];

// 操作の一覧の最後の行（F20）。表の順に並べるため委任と分けて出す。
// メンバーへ記録を絞るのはサーバーの認可で、役割ごとの見本はその結果を写したもの（#28 の設計の決定 5）
export const AUDIT_OPERATIONS = [
  read("audit_records.list", ["F20"], {
    fields: AUDIT_FIELDS,
    item: itemWith(AUDIT_FIELDS, { team_id: idOf("team"), ...pageItem }),
    result: okList(auditRow),
    rowId: "record_id",
    examples: {
      normal: [list(TEAM_RECORDS)],
      edge: [
        list([
          audit(7, { operation: "organizers.create", target: "t".repeat(128) }),
          audit(6, { actor: { kind: "mission", user_id: SELF, display_name: "o".repeat(32), session_short_id: null }, developer_mode: "agent" }),
          audit(5, { operation: "secret_values.get", target: `sec_${uuid(0xc001)}`, secret_name: "N".repeat(128) }),
        ]),
      ],
      byRole: { owner: [list(TEAM_RECORDS)], member: [list(OWN_RECORDS)] },
    },
  }),
] as const;
