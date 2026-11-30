import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// F16・F20: 委任・操作の記録（受け持つ子 #11）。
// 画面 R14 が読み書きする操作の最初の形は #28 が書く（docs/design/api.md の分担の表）
const { read, human } = ownedBy("#11");

const at = z.iso.datetime();
const kind = z.enum(["read", "run", "manage"]);

// 委任の一覧の行（docs/design/api.md の「委任」と、screens.md の R14 の委任の一覧の項目）。token は持たない
const delegationRow = z.strictObject({
  delegation_id: idOf("dlg"),
  client_name: z.string().min(1).max(64),
  kind,
  project_ids: z.array(idOf("prj")).min(1).max(100),
  expires_at: at,
  last_used_at: at.nullable(),
  state: z.enum(["active", "revoked", "expired"]),
});
type DelegationRow = z.infer<typeof delegationRow>;

// 発行の入力欄。期限は 1 時間〜30 日の範囲から画面が選ばせる
const CREATE_FIELDS = z.strictObject({
  client_name: z.string().min(1).max(64),
  kind,
  project_ids: z.array(idOf("prj")).min(1).max(100),
  expires_at: at,
});
// 取り消しの入力欄。理由は任意（docs/design/api.md の「承認する以外の答えの理由」）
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
    result: okItem(z.strictObject({ delegation_id: idOf("dlg"), state: z.literal("revoked") })),
    after: [{ read: "delegations.list", target: "item.delegation_id" }],
    examples: {
      normal: [{ ok: true, item: { delegation_id: DELEGATIONS[0]!.delegation_id, state: "revoked" } }],
      edge: [],
    },
  }),
] as const;

// 操作の一覧の最後の行（F20）。表の順に並べるため委任と分けて出す
export const AUDIT_OPERATIONS = [read("audit_records.list", ["F20"])] as const;
