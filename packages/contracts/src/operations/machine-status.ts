import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { type MachineStatusReading, machineStatusReading } from "../machine-status.ts";
import { okItem } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { at } from "./fields.ts";
import { missionClosed, ownedBy, PERIODIC } from "./marks.ts";
import { MACHINE, one, uuid } from "./samples.ts";

// F18: 「ステータス」パネルのために所有PC との中継を開く・切る操作と、同じ数値を 1 回分だけ読む操作（docs/nd-factory/detail/machine-status.md）。
// フィーチャートグル status_panel が Off の間は 404 feature_disabled で断る。
// 中継は所有PC の持ち主本人のログインだけ。中継で届ける値は、操作にもデータベースにも載らない。
// パネルが見えている間にフロントがひとりでに開き直すので、中継の操作には定期の通信の印を付ける
const { human } = ownedBy("#3553");
const { read } = ownedBy("#3839");

const LINK = `edt_${uuid(0xed02)}`;
const MARKS = { ...PERIODIC, ...missionClosed("/me/machines?machine={machine_id}") } as const;

const MACHINE_OFFLINE = { code: "machine_offline", status: 409, when: "always", ground: "wait" } as const;
const RUNTIME_OUTDATED = { code: "runtime_outdated", status: 409, when: "always", ground: "wait" } as const;

const GB = 1024 ** 3;
const AT = "2026-01-02T23:59:00.000Z";
const NONE = { ai: 0, processes: 0 };
const COUNTS = { organizer: { ai: 1, processes: 1 }, butler: { ai: 1, processes: 1 }, referee: NONE, worker: { ai: 2, processes: 3 }, other: NONE };
const SESSION = `ses_${uuid(0x91)}` as const;
const READING: MachineStatusReading = {
  measured_at: AT,
  cpu: { used_percent: 42.5, cores: 9 },
  memory: { available_bytes: 16 * GB, total_bytes: 36 * GB },
  swap: { used_bytes: 0, total_bytes: 0 },
  storage: { stage: "normal", free_bytes: 64 * GB, total_bytes: 90 * GB, measured_at: AT },
  containers: { sessions: { running: 1, stopped: 0 }, nd_factory: 2, others: 3 },
  roles: { counts: COUNTS, total: { ai: 4, processes: 5 }, complete: true },
  comparisons: [{ session_id: SESSION, target: "judge", goal: 120, done: 20, arms: [{ arm: "fresh_rules", count: 20, failed: 0, stopped: false }] }],
  sessions: [{ session_id: SESSION, running: true, attached_containers: 1, roles: COUNTS, container_sizes: { work_bytes: 38 * GB, docker_bytes: 21 * GB, layer_bytes: GB, measured_at: AT } }],
};
const ASKED = { machine_id: MACHINE, read_id: uuid(0x92), expires_at: "2026-01-03T00:09:00.000Z" };

export const MACHINE_STATUS_OPERATIONS = [
  // ブラウザー用の接続チケットを 1 回だけ返し、nd ランタイムを起こす。冪等キーを持たない（応答のチケットを残さない）
  human("machine_status.open", ["F18"], "machines.list", MARKS, {
    item: z.strictObject({ machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), editor_id: idOf("edt"), relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ticket_expires_at: at })),
    reasons: [
      FEATURE_DISABLED,
      { code: "editors_unavailable", status: 409, when: "always", ground: "off" },
      MACHINE_OFFLINE,
      RUNTIME_OUTDATED,
    ],
    examples: {
      normal: [one({ machine_id: MACHINE, editor_id: LINK, relay_url: "wss://relay.example.com/acme-dev-ws", ticket: "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke", ticket_expires_at: "2026-01-02T23:59:00.000Z" })],
      edge: [],
    },
  }),
  // 中継の両方の接続を切る。もう切れた中継も、同じ結果を返す
  human("machine_status.close", ["F18"], "machines.list", MARKS, {
    item: z.strictObject({ machine_id: idOf("mch"), editor_id: idOf("edt") }),
    sameTarget: ["editor_id"],
    result: okItem(z.strictObject({ editor_id: idOf("edt") })),
    reasons: [FEATURE_DISABLED],
    examples: { normal: [one({ editor_id: LINK })], edge: [] },
  }),
  // 1 回分の測定。read_id を付けなければ測るよう頼んで受付の ID を返し、付ければその結果を返す（測り終えるまで status は null）。受付と結果は 10 分で消える。
  // 本人と、範囲に「自分の手元のマシン」を選んだ本人の委任だけが読め、読み直せるのは頼んだ主体だけ。ほかの委任・ほかの人のマシン・無い ID・ほかの主体の受付には、同じ 404 を返す。
  // 委任に見せないセッションの分は除くが、除いたことは応答に書かない。数が見える分だけであることは、操作の説明がいつも同じ文で伝える
  read("machine_status.read", ["F18"], {
    item: z.strictObject({ machine_id: idOf("mch"), read_id: uuidValue.optional() }),
    result: okItem(z.strictObject({ machine_id: idOf("mch"), read_id: uuidValue, expires_at: at, status: machineStatusReading.nullable() })),
    reasons: [FEATURE_DISABLED, MACHINE_OFFLINE, RUNTIME_OUTDATED],
    examples: { normal: [one({ ...ASKED, status: READING })], edge: [one({ ...ASKED, status: null })] },
    description_en:
      "Measure one of your machines once. Call without read_id to start a measurement, then call again with the returned read_id until status is not null. The result expires 10 minutes after the request. Session, container, role and A/B test counts cover only the sessions visible to the caller.",
  }),
] as const;
