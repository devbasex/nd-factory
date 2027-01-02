import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { sha256Hex, uuid as uuidValue } from "../rows/common.ts";
import { destinationDevice, destinationEnvironment, destinationKind, destinationName, destinationState, digestHours, OWN_NOTICE_KINDS, noticeKind } from "../rows/notices.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy, SYNC_OUTBOUND } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { APPROVAL_A, list, one, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// F14・F15: 知らせ・通知先（#286）
const { read, write, human } = ownedBy("#286");

// 通知の行（自分宛てだけ）。rows/notices.ts の通知の列から、送り手だけが使う送達の状態を除く
const noticeListRow = z.strictObject({
  notice_id: idOf("ntc"),
  project_id: idOf("prj"),
  // 所有PC のストレージの通知（storage）は、この一覧でなくフロントの帯と所有PC に出す
  kind: noticeKind.exclude(OWN_NOTICE_KINDS),
  // 承認の依頼の ID。spr は、届いてある廃止したスプリントの通知だけが持つ（rows/notices.ts）
  target_id: z.union([idOf("apr"), idOf("spr")]),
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

// 新しい順。承認と質問は未読、廃止したスプリントの前の通知は既読
const NOTICES: NoticeListRow[] = [
  notice(1, {}),
  notice(2, { kind: "question", target_id: `apr_${uuid(0xd072)}`, project_id: PROJECT_B }),
  notice(3, { project_id: PROJECT_B, kind: "sprint_finished", target_id: `spr_${uuid(0xd001)}`, read_at: "2026-01-02T00:30:00.000Z" }),
];

// 通知先の行。宛先の値は返さない。フロントは fingerprint（宛先の値の SHA-256）で、この端末の購読がもう登録してあるかを見分ける
const targetRow = z.strictObject({
  destination_id: idOf("dst"),
  kind: destinationKind,
  last4: z.string().min(1).max(4),
  fingerprint: sha256Hex,
  // 登録した端末の種類。null は、まだ書いていない・見分けられない・Slack
  device: destinationDevice.nullable(),
  // 登録した端末の環境（自動の名前のもと）。null は、まだ書いていない・見分けられない・Slack
  environment: destinationEnvironment.nullable(),
  // 本人が付けた名前。null は付けていない（フロントは自動の名前を出す）
  name: destinationName.nullable(),
  state: destinationState,
  // 詳しい内容（プロジェクトの名前と Issue の題）を文に出すか
  show_details: z.boolean(),
  // まとめて受け取るか。偽ならすぐ送る
  digest: z.boolean(),
  // まとめて送る時刻（利用者の時刻帯の時。早い順）
  digest_hours: digestHours,
  created_at: at,
});
type TargetRow = z.infer<typeof targetRow>;

const target = (n: number, over: Partial<TargetRow>): TargetRow => ({
  destination_id: `dst_${uuid(0xf200 + n)}`,
  kind: "web_push",
  last4: `ab0${n}`,
  fingerprint: String(n).repeat(64),
  device: "phone",
  environment: { os: "ios", browser: "Safari", app: true },
  name: null,
  state: "active",
  show_details: false,
  digest: false,
  digest_hours: [9, 13, 17],
  created_at: "2026-01-01T00:00:00.000Z",
  ...over,
});

const TARGETS: TargetRow[] = [target(1, {}), target(2, { kind: "slack", device: null, environment: null, state: "failed", show_details: true })];
// 足すことで作る通知先（k 件目の成功の結果と、一覧の k 件目の見本が同じ ID を持つ）
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => target(k + 3, {}));

// 詳しい内容を出す設定を変えた後の見本。一覧の行ごとに、設定を反対にした行
const DETAILS_CHANGED = Object.fromEntries([...TARGETS, ...CREATED].map((row): [string, AfterChange] => [row.destination_id, { row: { ...row, show_details: !row.show_details } }]));

// サーバーが要求を送る先なので、ブラウザーの提供元の受け口と Slack の Incoming Webhook だけを受ける
const PUSH_ENDPOINT = /^https:\/\/(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.(?:services\.mozilla|apple)\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)\/[!-~]{1,1900}$/;
const SLACK_WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]{8,64}$/;

// 詳しい内容を出すか。省けば、足すときは出さず、もう足してある宛先では今の設定のまま
const showDetails = { show_details: z.boolean().optional() };

const CREATE_FIELDS = z.discriminatedUnion("kind", [
  // PushSubscription の endpoint と、P-256 の公開鍵（65 バイト）・認証の秘密（16 バイト）の base64url
  z.strictObject({ kind: z.literal("web_push"), endpoint: z.string().regex(PUSH_ENDPOINT), p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/), auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/), device: destinationDevice.optional(), environment: destinationEnvironment.optional(), ...showDetails }),
  z.strictObject({ kind: z.literal("slack"), webhook_url: z.string().regex(SLACK_WEBHOOK), ...showDetails }),
]);

// via は、外へ送った通知から開いたときの、その通知先の種類。操作の記録に、使った通知のトグルの名前だけを残す
const MARK_READ_FIELDS = z.strictObject({ via: destinationKind.optional() });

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
    fields: MARK_READ_FIELDS,
    item: itemWith(MARK_READ_FIELDS, { notice_id: idOf("ntc") }),
    sameTarget: ["notice_id"],
    result: okItem(z.strictObject({ notice_id: idOf("ntc"), read_at: at })),
    examples: { normal: [{ ok: true, item: { notice_id: `ntc_${uuid(0xf001)}`, read_at: "2026-01-02T03:04:05.000Z" } }], edge: [] },
  }),
  read("notification_targets.list", ["F15"], {
    item: z.strictObject(pageItem),
    result: okList(targetRow),
    rowId: "destination_id",
    examples: { normal: [list(TARGETS)], edge: [list([target(1, { state: "invalid", environment: null }), target(2, { name: "仕事用のスマートフォン" })])], after: { "notification_targets.create": CREATED, "notification_targets.update": DETAILS_CHANGED } },
  }),
  // 送信先の値は秘密の値（docs/nd-factory/detail/api.md の「人に限る操作」）
  human("notification_targets.create", ["F15"], "notification_targets.list", { ...IDEMPOTENT, secretInput: true }, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(targetRow),
    after: [{ read: "notification_targets.list", target: "result.item.destination_id" }],
    examples: { normal: CREATED.map(one), edge: [] },
  }),
  // 詳しい内容を出すか・まとめて受け取るか・まとめて送る時刻・名前を変え、端末の種類と環境を書き足す。省いた設定は今のまま。name の null は、付けた名前を消して自動の名前に戻す。外へ出る中身が増えるので、危険を読んだ本人だけが変える
  human("notification_targets.update", ["F15"], "notification_targets.list", {}, {
    item: z.strictObject({ destination_id: idOf("dst"), show_details: z.boolean().optional(), digest: z.boolean().optional(), digest_hours: digestHours.optional(), device: destinationDevice.optional(), environment: destinationEnvironment.optional(), name: destinationName.nullable().optional() }),
    sameTarget: ["destination_id"],
    result: okItem(targetRow),
    after: [{ read: "notification_targets.list", target: "item.destination_id" }],
    examples: { normal: [one({ ...TARGETS[0]!, show_details: true })], edge: [] },
  }),
  // 試しの知らせを外へ送る（要求の中で外へ働きかける）。届かなければ sent が偽、時間切れなどで届いたか分からなければ null で、state は送った後の通知先の状態。
  // 本人にその種類の通知のトグルが Off なら、送らずに 404 feature_disabled で断る
  write("notification_targets.test", ["F15"], "manage", { ...IDEMPOTENT, ...SYNC_OUTBOUND }, {
    item: z.strictObject({ destination_id: idOf("dst"), idempotency_key: uuidValue }),
    sameTarget: ["destination_id"],
    result: okItem(z.strictObject({ destination_id: idOf("dst"), sent: z.boolean().nullable(), state: destinationState })),
    reasons: [FEATURE_DISABLED],
    examples: { normal: [{ ok: true, item: { destination_id: TARGETS[0]!.destination_id, sent: true, state: "active" } }], edge: [{ ok: true, item: { destination_id: TARGETS[0]!.destination_id, sent: null, state: "active" } }] },
  }),
  // 外すと宛先の値の秘密も消すため human_only（C1）。外した行は一覧から消えるが、見本は行を消す形を持たないので反映先を持たない
  human("notification_targets.delete", ["F15"], "notification_targets.list", {}, {
    item: z.strictObject({ destination_id: idOf("dst") }),
    sameTarget: ["destination_id"],
    result: okItem(z.strictObject({ destination_id: idOf("dst") })),
    examples: { normal: [{ ok: true, item: { destination_id: TARGETS[0]!.destination_id } }], edge: [] },
  }),
] as const;
