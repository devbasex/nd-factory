import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { at, optionalReason } from "./fields.ts";
import { OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, uuid } from "./samples.ts";

// F18: 手元のマシン（受け持つ子 #7）。
// 画面 R11 が読む一覧と外す操作の最初の形は #28 が書く（docs/design/api.md の分担の表）。列の名前と型の細部は #7 が決める（data.md の手元のマシン）。
// machines.create は形の未定のまま残す。登録のダイアログは、配布物を示す読み取りの操作（名前は #7 が決める）が値を返すまで
// 最初の段から先へ進まず、machines.create を送らないため（machine.md の「最初の反映」）
const { read, human } = ownedBy("#7");

// 手元のマシンの 1 行（screens.md の R11 の手元のマシン一覧の項目）。状態は machine.md の状態の遷移の、外していない 4 つ。
// 止めた理由は止めたマシンだけが持つ（data.md の止めた時刻と理由）
const machineRow = z.strictObject({
  machine_id: idOf("mch"),
  name: z.string().min(1).max(64),
  state: z.enum(["pending", "online", "offline", "suspended"]),
  last_heartbeat_at: at.nullable(),
  max_lanes: z.int().min(1).max(20),
  key_storage: z.enum(["hardware", "file"]),
  suspended_reason: z.enum(["token_reused", "owner_reported"]).nullable(),
  runtime_version: z.string().min(1).max(64).nullable(),
  // 最後のハートビートで測った時計のずれ（秒）。まだ測っていなければ null
  clock_skew_seconds: z.int().nullable(),
});
type MachineRow = z.infer<typeof machineRow>;

const machine = (n: number, over: Partial<MachineRow>): MachineRow => ({
  machine_id: `mch_${uuid(0xe200 + n)}`,
  name: `acme-pc-${n}`,
  state: "online",
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  max_lanes: 2,
  key_storage: "hardware",
  suspended_reason: null,
  runtime_version: "1.0.0",
  clock_skew_seconds: 0,
  ...over,
});

const MACHINES: MachineRow[] = [
  machine(1, {}),
  machine(2, { state: "offline", key_storage: "file", last_heartbeat_at: "2026-01-01T12:00:00.000Z", clock_skew_seconds: 3 }),
  machine(3, { state: "suspended", suspended_reason: "token_reused", last_heartbeat_at: "2026-01-01T08:00:00.000Z" }),
];

// 外す入力欄。外す理由の種類は必ず選ぶ（既定の値を持たない）。自由な文の理由は任意（machine.md の決定 170）
const DELETE_FIELDS = z.strictObject({ removal_kind: z.enum(["no_longer_used", "compromised"]), reason: optionalReason });

export const MACHINE_OPERATIONS = [
  read("machines.list", ["F18"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(machineRow),
    rowId: "machine_id",
    examples: {
      normal: [list(MACHINES)],
      edge: [list([machine(4, { name: "m".repeat(64), state: "pending", last_heartbeat_at: null, runtime_version: null, clock_skew_seconds: null })])],
    },
  }),
  human("machines.create", ["F18"], "machines.list", OWNER_ONLY_IDEMPOTENT),
  // 外したマシンは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（画面は確定の後に読み直す）
  human("machines.delete", ["F18"], "machines.list", OWNER_ONLY, {
    fields: DELETE_FIELDS,
    item: itemWith(DELETE_FIELDS, { team_id: idOf("team"), machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
] as const;
