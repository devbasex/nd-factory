import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { refusal } from "../refusal.ts";
import { utcDateTime } from "../values.ts";
import { approvalGate } from "./decisions.ts";
import { frontNoticeKind } from "./local/front-watches.ts";
import { storageItem, storageNoticeKind, storedStorageNoticeKind } from "./local.ts";
import { deviceOs } from "./local/acceptance-environments.ts";
import { deviceBrowser, mfaChange } from "./mfa.ts";
import { expireAfterDays, expireAt, identifier, ISSUE_TITLE_MAX, overwriteRow, ROW_KEEP_DAYS, type RowKey, sha256Hex } from "./common.ts";

// db-notices の行（知らせ・通知先）

// question は `ndf ask` の質問（docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」）、verification は `ndf ask` の検証依頼（同じ文書の「検証依頼」）。
// sprint_finished と sprint_stopped は、廃止したスプリントの通知（#632）。届いた通知を読むためだけに残し、新しい行には書かない。
// storage は所有PC のストレージの通知（docs/nd-factory/disk-space.md の「知らせ方」）で、プロジェクトを持たず、「承認待ち・問い合わせ」と通知の一覧に並べない。
// front は、フロントとの食い違いと、つながらない PC の知らせ（docs/nd-factory/detail/decisions.md の「持ち主への知らせ」）で、storage と同じ扱いにする。
// mfa は、多要素認証の変更の知らせ（docs/nd-factory/mfa.md の「知らせと記録」）で、これも storage と同じ扱いにする。
// mfa_request は、PC の操作をスマートフォンで確かめる依頼の知らせ（docs/nd-factory/mfa-phone.md の「知らせる先」）で、扱いは storage と同じだが、送る先をスマートフォンとタブレットの Web Push に絞る
// connector_auth は、コネクタの認証の依頼ができたことの知らせ（docs/nd-factory/connector-auth-requests.md の「知らせと片付け」）で、扱いは storage と同じ
export const noticeKind = z.enum(["approval", "sprint_finished", "sprint_stopped", "cap_reached", "question", "verification", "storage", "front", "mfa", "mfa_request", "connector_auth"]);
/** プロジェクトを持たず、本人だけに作る知らせの種類（所有PC の知らせ・多要素認証の変更と確かめの依頼の知らせ・コネクタの認証の依頼の知らせ） */
export const OWN_NOTICE_KINDS = ["storage", "front", "mfa", "mfa_request", "connector_auth"] as const satisfies readonly z.infer<typeof noticeKind>[];
export type OwnNoticeKind = (typeof OWN_NOTICE_KINDS)[number];
export const isOwnNotice = (kind: z.infer<typeof noticeKind>): kind is OwnNoticeKind => (OWN_NOTICE_KINDS as readonly string[]).includes(kind);
// 確かめの依頼の通知の印と、押したときに開く所（docs/nd-factory/mfa-phone.md の「スマートフォンの側」）。どの依頼でも同じにし、フロントはこの 2 つで見分ける
export const MFA_REQUEST_NOTICE = { tag: "mfa-request", path: "/?mfa=phone" } as const;
// 1 つの通知に載せる Issue の番号の数の上限
const NOTICE_ISSUES_MAX = 20;
// 承認の通知に書いておくリリースの版と、変わる動作の 1 文の上限
const NOTICE_VERSION_MAX = 64;
export const NOTICE_BEHAVIOR_MAX = 200;
// ストレージの通知に載せる、多く使っているものの数の上限
export const STORAGE_NOTICE_TOP_MAX = 3;
export const destinationKind = z.enum(["web_push", "slack"]);
// 通知先を登録した端末の種類
export const destinationDevice = z.enum(["phone", "tablet", "pc"]);
// 通知先を登録した端末の環境。フロントがこれから自動の名前を組む。app は、タブでなくアプリの窓か。見分けられない OS とブラウザーは null
export const destinationEnvironment = z.strictObject({ os: deviceOs.nullable(), browser: deviceBrowser.nullable(), app: z.boolean() });
// 本人が付ける名前の長さの上限
export const DESTINATION_NAME_MAX = 64;
export const destinationName = z.string().trim().min(1).max(DESTINATION_NAME_MAX);
// 送れる・購読が切れた（Web Push）・相手が宛先の誤りを返した（Slack）
export const destinationState = z.enum(["active", "invalid", "failed"]);
// 印 digest_pending の値
export const DIGEST_PENDING = "DIGEST";
// まとめて送る時刻（利用者の時刻帯の時）の既定と、設定できる数の上限
export const DIGEST_HOURS_DEFAULT: readonly number[] = [9, 13, 17];
export const DIGEST_HOURS_MAX = 24;
// まとめて送る時刻（0〜23 時）。受けた値は、書く前に早い順にそろえ、重なりを除く（digestHoursOf）
export const digestHours = z.array(z.int().min(0).max(23)).min(1).max(DIGEST_HOURS_MAX);
export const digestHoursOf = (hours: readonly number[]): number[] => [...new Set(hours)].sort((a, b) => a - b);

// 通知先ごとの送達の状態。pending は、まとめて受け取る通知先へ、決めた時刻か急ぎへ変わるまで送るのを待っている。
// disabled は、受け取る人にフィーチャートグルが Off なので送らなかった（On に戻しても送り直さない）
export const noticeDelivery = z.strictObject({
  state: z.enum(["pending", "sent", "failed", "skipped", "disabled"]),
  attempts: z.int().min(0),
});

// ストレージの通知の文の材料（サービスの通知と PC の OS の通知で同じ。storage-alerts.ts の storageNoticeText）。top は内訳の大きい順の上位
export const storageNoticeFacts = z.object({
  notice: storageNoticeKind,
  machine_name: z.string().min(1).max(64),
  free_bytes: z.int().min(0).nullable(),
  forecast_seconds: z.int().min(0).nullable(),
  top: z.array(storageItem).max(STORAGE_NOTICE_TOP_MAX),
  // top に入れなかった残りの数（報告で切った数と、通知で切った数の和）。残りの数が無い報告から作った通知には無い
  top_remaining: z.int().min(0).optional(),
});
export type StorageNoticeFacts = z.infer<typeof storageNoticeFacts>;

// 食い違いの通知の文の材料。題・名前・文など、食い違ったものの中身は持たない
export const frontNoticeFacts = z.object({ machine_name: z.string().min(1).max(64), kinds: z.array(frontNoticeKind).min(1) });
export type FrontNoticeFacts = z.infer<typeof frontNoticeFacts>;

// 知らせ（USER#<利用者> / NOTICE#<時刻>#<ID>）。上書き（既読はフロント、送達は送り手が、読んだ行から作った行全体を replaceIfVersion で書く）
export const noticeRow = overwriteRow(1, {
  notice_id: idOf("ntc"),
  user_id: idOf("usr"),
  // 本人だけに作る知らせ（OWN_NOTICE_KINDS）の行だけが持たない
  project_id: idOf("prj").optional(),
  kind: noticeKind,
  // 承認の依頼の ID。spr は廃止したスプリントの通知の行だけが、mch（マシンの ID）は所有PC の知らせの行だけが、usr（本人の ID）は mfa と mfa_request の行だけが、car（認証の依頼の ID）は connector_auth の行だけが持つ
  target_id: z.union([idOf("apr"), idOf("spr"), idOf("mch"), idOf("usr"), idOf("car")]),
  // storage の行だけが持つ、文の材料。送る関数はマシンの行を読めないので、行を作るときに書いておく
  storage: storageNoticeFacts.extend({ notice: storedStorageNoticeKind }).optional(),
  // front の行だけが持つ、文の材料
  front: frontNoticeFacts.optional(),
  // mfa の行だけが持つ、文の材料
  mfa: mfaChange.optional(),
  // connector_auth の行だけが持つ、文の材料。認証を待つコネクタの種類の ID
  connector: identifier.optional(),
  // 知らせる Issue の番号と、その 1 つ目の題。前の版の書き手が作った行には無い
  issue_numbers: z.array(z.int().min(1)).min(1).max(NOTICE_ISSUES_MAX).optional(),
  issue_title: z.string().min(1).max(ISSUE_TITLE_MAX).optional(),
  // 承認の通知の 1 行目に載せる、何を承認するか（区分とリリースの版）と、知らせた時点の CI（passed: PR の CI が通った・none: PR が無く CI を待たない）。
  // behavior は承認資料の変わる動作の 1 文で、詳しい内容を出す通知先にだけ載せる。行を作るときに書いておく。前の版の行と質問には無い
  approval: z
    .strictObject({ gate: approvalGate, ci: z.enum(["passed", "none"]), version: z.string().min(1).max(NOTICE_VERSION_MAX).optional(), behavior: z.string().min(1).max(NOTICE_BEHAVIOR_MAX).optional() })
    .optional(),
  // 持ち主だけが読める依頼（依頼の行の owner_only）の通知。題と番号を通知先へ送らず、本人の委任にも見せない
  owner_only: z.literal(true).optional(),
  // 待たせている依頼（リポジトリの登録などが済むまで回答できない）の通知の、理由のコード。ほかの通知と前の版の行には無い
  hold: refusal.shape.reason.optional(),
  occurred_at: utcDateTime,
  read_at: utcDateTime.optional(),
  // 通知先の ID から送達の状態への地図
  deliveries: z.record(idOf("dst"), noticeDelivery),
  // まとめて受け取る通知先へ送るのを待つ間だけ付ける印（スパースインデックス digest-pending のパーティションキー）。待ちが無くなれば消し、索引から外れる
  digest_pending: z.literal(DIGEST_PENDING).optional(),
  // noticeExpireAt の値。期限を付ける前の版が書いた行には無い
  expire_at: expireAt.optional(),
});
export type NoticeRow = z.infer<typeof noticeRow>;
// 通知は、届いてから ROW_KEEP_DAYS 日で消える
export const noticeExpireAt = (row: Pick<NoticeRow, "occurred_at">): number => expireAfterDays(row.occurred_at, ROW_KEEP_DAYS);
export const noticeKey = (row: NoticeRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `NOTICE#${row.occurred_at}#${row.notice_id}` });

// 通知先（USER#<利用者> / DEST#<通知先>）。上書き。宛先の値は秘密の器に置き、行は名前と要約値と末尾 4 字だけを持つ
export const destinationRow = overwriteRow(1, {
  destination_id: idOf("dst"),
  user_id: idOf("usr"),
  kind: destinationKind,
  secret_name: z.string().min(1),
  // 宛先の値の SHA-256
  fingerprint: sha256Hex,
  last4: z.string().min(1).max(4),
  // Web Push の通知先を登録した端末の種類。フロントが書く。無い行（前からある通知先・見分けられない端末・Slack）へは mfa_request を送らない
  device: destinationDevice.optional(),
  // 自動の名前のもと。フロントが書く。無い行（前からある通知先・見分けられない端末・Slack）は、端末の種類と登録した日で見分ける
  environment: destinationEnvironment.optional(),
  // 本人が付けた名前。無ければ自動の名前を出す。通知の文には入れない
  name: destinationName.optional(),
  state: destinationState,
  // 詳しい内容（プロジェクトの名前と Issue の題と、承認資料の変わる動作の 1 文）を文に出すか。無ければ出さない
  show_details: z.boolean().optional(),
  // まとめて受け取るか。真なら、急ぎだけをすぐ送り、ほかは digest_hours の時刻に件数をまとめて 1 通で送る。無ければすぐ送る
  digest: z.boolean().optional(),
  // まとめて送る時刻。無ければ DIGEST_HOURS_DEFAULT
  digest_hours: digestHours.optional(),
  created_at: utcDateTime,
});
export type DestinationRow = z.infer<typeof destinationRow>;
export const destinationKey = (row: DestinationRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `DEST#${row.destination_id}` });

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const noticeCodec = rowCodec({ latest: { version: 1, schema: noticeRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: noticeKey });
export const destinationCodec = rowCodec({ latest: { version: 1, schema: destinationRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: destinationKey });
