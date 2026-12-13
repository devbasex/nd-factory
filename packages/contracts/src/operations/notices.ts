import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { noticeKind } from "../rows/notices.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy, SYNC_OUTBOUND } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { APPROVAL_A, list, PROJECT_A, PROJECT_B, QUESTION_A, SPRINT_A, uuid } from "./samples.ts";

// F14・F15: 知らせ・通知先（受け持つ子 #8）
const { read, write, human } = ownedBy("#8");

// 通知の行（自分宛てだけ）。rows/notices.ts の通知の列から、送り手だけが使う送達の状態を除く
const noticeListRow = z.strictObject({
  notice_id: idOf("ntc"),
  project_id: idOf("prj"),
  kind: noticeKind,
  // 依頼・問い・スプリントの ID
  target_id: z.union([idOf("apr"), idOf("qst"), idOf("spr")]),
  occurred_at: at,
  // 空は未読
  read_at: at.nullable(),
});
type NoticeListRow = z.infer<typeof noticeListRow>;

const notice = (n: number, over: Partial<NoticeListRow>): NoticeListRow => ({
  notice_id: `ntc_${uuid(0xf000 + n)}`,
  project_id: PROJECT_A,
  kind: "approval",
  target_id: APPROVAL_A,
  occurred_at: `2026-01-02T0${3 - n}:00:00.000Z`,
  read_at: null,
  ...over,
});

// 新しい順。承認と問いは未読、スプリントは既読
const NOTICES: NoticeListRow[] = [
  notice(1, {}),
  notice(2, { kind: "question", target_id: QUESTION_A }),
  notice(3, { project_id: PROJECT_B, kind: "sprint_finished", target_id: SPRINT_A, read_at: "2026-01-02T00:30:00.000Z" }),
];

export const NOTICE_OPERATIONS = [
  read("notices.list", ["F14"], {
    item: z.strictObject(pageItem),
    result: okList(noticeListRow),
    // 行はプロジェクトと対象の ID も持つので、行自身の ID の項目を示す
    rowId: "notice_id",
    examples: { normal: [list(NOTICES)], edge: [list([notice(1, { read_at: "2026-01-02T03:00:00.000Z" })])] },
  }),
  // 読み出しの notices.list は対象の ID を持たない一覧なので、書いた後の反映先（after）は置けない
  write("notices.mark_read", ["F14"], "run", {}, {
    item: z.strictObject({ notice_id: idOf("ntc") }),
    sameTarget: ["notice_id"],
    result: okItem(z.strictObject({ notice_id: idOf("ntc"), read_at: at })),
    examples: { normal: [{ ok: true, item: { notice_id: `ntc_${uuid(0xf001)}`, read_at: "2026-01-02T03:04:05.000Z" } }], edge: [] },
  }),
  read("notification_targets.list", ["F15"]),
  // Slack の登録を始め、認可の取引を人のサインインセッションに結ぶ（docs/nd-factory/detail/decisions.md#通知先の登録を結ぶ）
  human("notification_targets.authorize", ["F15"], "notification_targets.list"),
  // 送信先の値は秘密の値（docs/nd-factory/detail/api.md の「人に限る操作」）
  human("notification_targets.create", ["F15"], "notification_targets.list", { ...IDEMPOTENT, secretInput: true }),
  // 試しの知らせを外へ送る（要求の中で外へ働きかける）
  write("notification_targets.test", ["F15"], "manage", { ...IDEMPOTENT, ...SYNC_OUTBOUND }),
  // 外すと bot token の秘密も消すため human_only（C1）
  human("notification_targets.delete", ["F15"], "notification_targets.list"),
] as const;
