import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem } from "../operation.ts";
import { at } from "./fields.ts";
import { missionClosed, ownedBy, PERIODIC } from "./marks.ts";
import { MACHINE, one, uuid } from "./samples.ts";

// F18: 「ステータス」パネルのために、所有PC との中継を開く・切る（docs/nd-factory/detail/machine-status.md）。
// フィーチャートグル status_panel が Off の間は 404 feature_disabled で断る。
// 所有PC の持ち主本人のログインだけ。測った値は中継だけを通り、この操作にもデータベースにも載らない。
// パネルが見えている間にフロントがひとりでに開き直すので、定期の通信の印を付ける
const { human } = ownedBy("#3553");

const LINK = `edt_${uuid(0xed02)}`;
const MARKS = { ...PERIODIC, ...missionClosed("/me/machines?machine={machine_id}") } as const;

export const MACHINE_STATUS_OPERATIONS = [
  // ブラウザー用の接続チケットを 1 回だけ返し、nd ランタイムを起こす。冪等キーを持たない（応答のチケットを残さない）
  human("machine_status.open", ["F18"], "machines.list", MARKS, {
    item: z.strictObject({ machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), editor_id: idOf("edt"), relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ticket_expires_at: at })),
    reasons: [
      FEATURE_DISABLED,
      { code: "editors_unavailable", status: 409, when: "always", ground: "off" },
      { code: "machine_offline", status: 409, when: "always", ground: "wait" },
      { code: "runtime_outdated", status: 409, when: "always", ground: "wait" },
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
] as const;
