import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { inference, place, uuid as uuidValue } from "../rows/common.ts";
import { at, REASON_FIELDS, version } from "./fields.ts";
import { OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, uuid } from "./samples.ts";
import { TEAM_A, teamScopeItem } from "./team-scope.ts";

// F17: 実行の場所と推論の手段・持ち込みのキー（受け持つ子 #6）。
// 画面 R11 が読み書きする操作の最初の形は #28 が書く
const { read, human } = ownedBy("#6");

const one = <T>(item: T) => ({ ok: true, item });

// チームの既定の実行の場所と推論の手段（rows/teams.ts のチームの default_place・default_inference）。
// ホステッドを作るまで選べるのは手元のマシンだけで、画面は出さない（docs/nd-factory/detail/web-routes.md の「やめるルート」）
const executionSettings = z.strictObject({ team_id: idOf("team"), place, inference, version });
type ExecutionSettings = z.infer<typeof executionSettings>;

const SETTINGS: ExecutionSettings = { team_id: TEAM_A, place: "hosted", inference: "managed", version: 1 };

// 実行の場所と推論の手段の入力欄（R11 の「変える」）
const SETTINGS_FIELDS = z.strictObject({ place, inference });

// 持ち込みのキーの 1 行（rows/teams.ts の持ち込みのキーの行とキーの最後に使った時刻の行）。キーの値と値の一部
// （末尾の数文字・ハッシュなど、値から導ける列）は持たない（I9・設計文書の「非機能の実現方式」のセキュリティの行）
const provider = z.string().min(1).max(64);
const modelKeyRow = z.strictObject({
  model_key_id: idOf("key"),
  provider,
  created_at: at,
  // まだ使っていなければ null
  last_used_at: at.nullable(),
});
type ModelKeyRow = z.infer<typeof modelKeyRow>;

const modelKey = (n: number, over: Partial<ModelKeyRow>): ModelKeyRow => ({
  model_key_id: `key_${uuid(0xe100 + n)}`,
  provider: "acme-inference",
  created_at: "2026-01-01T00:00:00.000Z",
  last_used_at: "2026-01-02T01:00:00.000Z",
  ...over,
});

const MODEL_KEYS: ModelKeyRow[] = [modelKey(1, {}), modelKey(2, { provider: "acme-inference-eu", last_used_at: null })];

// 足したキー。成功の結果の k 件目と、model_keys.list の書いた後の見本の k 件目が同じ ID を持つ
const CREATED_KEYS: ModelKeyRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  modelKey(0x10 + k, { created_at: "2026-01-02T03:00:00.000Z", last_used_at: null }),
);

// 持ち込みのキーを足す入力欄。key は秘密の値で、この入力欄にだけあり、結果の形・見本・生成物には現れない
const KEY_FIELDS = z.strictObject({ provider, key: z.string().min(1).max(4096) });

// 一覧への反映先は、読み出しの対象（一覧のアイテムのチームの ID）を指す（team.ts の席と招待の一覧と同じ）
export const EXECUTION_OPERATIONS = [
  read("execution_settings.get", ["F17"], {
    item: teamScopeItem,
    result: okItem(executionSettings),
    examples: {
      normal: [one(SETTINGS)],
      edge: [one({ ...SETTINGS, place: "machine", inference: "byok" })],
      // 実行の場所の画面（R11）の未設定の状態。チームを作ったときの既定のまま変えていない設定（#28 の設計の「いつもある設定を読む」）
      empty: one(SETTINGS),
      after: { "execution_settings.update": [one({ ...SETTINGS, place: "machine", inference: "byok", version: 2 })] },
    },
  }),
  human("execution_settings.update", ["F17"], "execution_settings.get", OWNER_ONLY, {
    fields: SETTINGS_FIELDS,
    item: itemWith(SETTINGS_FIELDS, { team_id: idOf("team"), version }),
    sameTarget: ["team_id"],
    result: okItem(z.strictObject({ team_id: idOf("team"), version })),
    after: [{ read: "execution_settings.get", target: "item.team_id" }],
    // 選べるのは手元のマシンだけ。ホステッドは #372 が足す
    reasons: [{ code: "place_not_allowed", status: 403, when: "always", keepsAccess: true }],
    examples: { normal: [one({ team_id: TEAM_A, version: 2 })], edge: [] },
  }),
  read("model_keys.list", ["F17"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(modelKeyRow),
    rowId: "model_key_id",
    examples: { normal: [list(MODEL_KEYS)], edge: [list([modelKey(3, { provider: "p".repeat(64) })])], after: { "model_keys.create": CREATED_KEYS } },
  }),
  // 持ち込みのキーは秘密の値（docs/nd-factory/detail/api.md の「人に限る操作」）
  human(
    "model_keys.create",
    ["F17"],
    "model_keys.list",
    { ...OWNER_ONLY_IDEMPOTENT, secretInput: true },
    {
      fields: KEY_FIELDS,
      item: itemWith(KEY_FIELDS, { team_id: idOf("team"), idempotency_key: uuidValue }),
      sameTarget: "item",
      result: okItem(z.strictObject({ model_key_id: idOf("key"), team_id: idOf("team") })),
      after: [{ read: "model_keys.list", target: "item.team_id" }],
      examples: { normal: CREATED_KEYS.map((k) => one({ model_key_id: k.model_key_id, team_id: TEAM_A })), edge: [] },
    },
  ),
  // 外したキーは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（画面は確定の後に読み直す）
  human("model_keys.delete", ["F17"], "model_keys.list", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { team_id: idOf("team"), model_key_id: idOf("key") }),
    sameTarget: ["model_key_id"],
    result: okItem(z.strictObject({ model_key_id: idOf("key") })),
    examples: { normal: [one({ model_key_id: MODEL_KEYS[0]!.model_key_id })], edge: [] },
  }),
] as const;
