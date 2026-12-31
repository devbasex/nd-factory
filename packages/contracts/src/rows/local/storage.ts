import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, type RowKey, versionlessRow } from "../common.ts";
import { PURGE_PENDING } from "./purges.ts";

// PC のストレージの様子・警告・記録の行

// PC 本体のストレージ（docs/nd-factory/disk-space.md）。nd ランタイムが 5 分ごとに測った最新の値を、ハートビートで送る。
// 段階は後ろほど悪い。理由は注意に入った条件（空き・見込み・内訳の急な増え方）。測る場所の種類は「測るファイルシステム」の表の行
export const STORAGE_STAGES = ["normal", "attention", "throttle", "stop"] as const;
export const storageStage = z.enum(STORAGE_STAGES);
export type StorageStage = z.infer<typeof storageStage>;
export const storageReason = z.enum(["free", "forecast", "growth"]);
export const storageTargetKind = z.enum(["docker_desktop_mac", "docker_desktop_linux", "docker_desktop_wsl", "docker_engine_linux", "docker_engine_wsl", "other"]);
// 内訳の上位の数と、内訳の名前の長さの上限（`session:<セッションの ID>:work` など）
export const STORAGE_TOP_MAX = 5;
export const storageItem = z.strictObject({ name: z.string().min(1).max(100), bytes: z.int().min(0) });
export const machineStorage = z.strictObject({
  stage: storageStage,
  reasons: z.array(storageReason).max(storageReason.options.length),
  kind: storageTargetKind,
  // 推定（Docker のデータの置き場が分からず、利用者のホームを測った）・WSL2 で Windows のドライブを測れない
  estimated: z.literal(true).optional(),
  windows_drive_unreadable: z.literal(true).optional(),
  free_bytes: z.int().min(0),
  total_bytes: z.int().min(0),
  // 仮想ディスクのファイルの実際の使用量。仮想ディスクの無い環境と、読めないときは無い
  vdisk_bytes: z.int().min(0).optional(),
  // 停止の下限に届くまでの見込み（秒）。減っていない・2 時間に満たないときは null
  forecast_seconds: z.int().min(0).nullable(),
  // 最後に測った内訳の、大きい順の上位。まだ測っていなければ空
  top: z.array(storageItem).max(STORAGE_TOP_MAX),
  // 内訳のうち top に入れなかった残りの数。切っていなければ 0。数えない前の版の nd ランタイムの報告には無い。
  // ハートビートの要求では、外の storage_top_remaining に載せる
  top_remaining: z.int().min(0).optional(),
  measured_at: utcDateTime,
});
export type MachineStorage = z.infer<typeof machineStorage>;

// ストレージの通知（docs/nd-factory/disk-space.md の「知らせ方」）。段階は後ろほど悪い。reserve_missing は予備タンクが無い。
// notified_at は最後に知らせた時刻、acknowledged_at は利用者が確認した時刻（段階が上がれば null に戻す）、normal_since は平常に戻ってからの時刻（平常でなければ null）
export const STORAGE_ALERT_LEVELS = ["attention", "throttle", "stop", "reserve_missing"] as const;
export const storageAlertLevel = z.enum(STORAGE_ALERT_LEVELS);
export type StorageAlertLevel = z.infer<typeof storageAlertLevel>;
export const storageAlert = z.object({ level: storageAlertLevel, notified_at: utcDateTime, acknowledged_at: utcDateTime.nullable(), normal_since: utcDateTime.nullable() });
export type StorageAlert = z.infer<typeof storageAlert>;
// 途絶えの知らせ。since は最後のハートビートの時刻。つながり直したら ended_at と、届いた推移から分かった理由を入れる（後ろほど確か）
export const STORAGE_SILENCE_CAUSES = ["unknown", "connection", "sleep", "storage"] as const;
export const storageSilenceCause = z.enum(STORAGE_SILENCE_CAUSES);
export type StorageSilenceCause = z.infer<typeof storageSilenceCause>;
export const storageSilence = z.object({ since: utcDateTime, notified_at: utcDateTime, ended_at: utcDateTime.nullable(), cause: storageSilenceCause, acknowledged_at: utcDateTime.nullable() });
export type StorageSilence = z.infer<typeof storageSilence>;

// 推移の記録のうち、nd ランタイムがハートビートで送る行。sample はサーバーに届かない間の空きだけを送る（つながっている間は storage の最新の値で足りる）。
// どれも量・時刻・決まった語だけを持つ
const logAt = { at: utcDateTime };
export const STORAGE_LOG_MAX = 300;
// 知らせの種類。silent は連絡の途絶え、was_full は途絶えの理由がストレージ不足と分かった知らせ、docker_stopped は PC の OS の通知だけが使う。
export const storageNoticeKind = z.enum([...STORAGE_ALERT_LEVELS, "silent", "was_full", "docker_stopped"]);
export type StorageNoticeKind = z.infer<typeof storageNoticeKind>;
// docker_settings_blocked は、廃止した macOS の許可の案内（#1912）。保存した通知と記録の行と、前の版の nd ランタイムが送る出来事を読むためだけに残し、新しい知らせには使わない
export const storedStorageNoticeKind = z.enum([...storageNoticeKind.options, "docker_settings_blocked"]);
// PC の OS の通知の結果。shown は OS の通知に出した、terminal は代わりにログインした端末へ書いた、unavailable は出す方法が無い、failed は打ったが失敗した
export const osNoticeResult = z.enum(["shown", "terminal", "unavailable", "failed"]);
export type OsNoticeResult = z.infer<typeof osNoticeResult>;
export const storageLogLine = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sample"), ...logAt, free_bytes: z.int().min(0), total_bytes: z.int().min(0), stage: storageStage }),
  z.object({ type: z.literal("stage"), ...logAt, from: storageStage, to: storageStage, reasons: z.array(storageReason).max(storageReason.options.length), free_bytes: z.int().min(0) }),
  // 判断の要らない片付けの 1 回。消したテスト用コンテナの数と、片付けられなかったセッションの数
  z.object({ type: z.literal("cleaned"), ...logAt, sessions: z.int().min(0), test_containers: z.int().min(0), failed: z.int().min(0) }),
  z.object({ type: z.literal("os_notice"), ...logAt, notice: storedStorageNoticeKind, result: osNoticeResult }),
  // 時計の飛びから分かった、スリープしていた間（from から at まで）
  z.object({ type: z.literal("asleep"), ...logAt, from: utcDateTime }),
]);
export type StorageLogLine = z.infer<typeof storageLogLine>;

// 段階が注意以上のマシンの見張り（MACHINE#<マシン> / STORAGE_WATCH）。定期ジョブが、連絡の途絶えたマシンを探す候補にする。段階が平常に戻ると消す。
// 定期ジョブが拾う行だけのスパースインデックス purge-pending に相乗りし、ソートキーで削除待ちと見分ける（索引を増やさない）
export const storageWatchRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  user_id: idOf("usr"),
  purge_pending: z.literal(PURGE_PENDING),
});
export type StorageWatchRow = z.infer<typeof storageWatchRow>;
export const storageWatchKey = (row: Pick<StorageWatchRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "STORAGE_WATCH" });

// ストレージの記録（MACHINE#<マシン> / STORAGE_LOG#<時刻>#<書き手>）。追記だけで、90 日で TTL。書き手は、推移と出来事を送った nd ランタイム（machine）・
// 知らせを確認した持ち主（owner）・途絶えの知らせを直したサーバー（server）
export const STORAGE_RECORD_TTL_SECONDS = 90 * 86_400;
export const storageRecordRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  at: utcDateTime,
  source: z.enum(["machine", "owner", "server"]),
  lines: z
    .array(
      z.union([
        storageLogLine,
        // だれがどの入口（フロントのログインか、委任）で、どの知らせを確認したか。level は途絶えの知らせだけなら null
        z.object({ type: z.literal("acknowledged"), ...logAt, user_id: idOf("usr"), via: z.enum(["human", "delegation"]), level: storageAlertLevel.nullable(), silence: z.boolean() }),
        z.object({ type: z.literal("silence_explained"), ...logAt, since: utcDateTime, cause: storageSilenceCause }),
      ]),
    )
    .min(1)
    .max(STORAGE_LOG_MAX),
  expire_at: expireAt,
});
export type StorageRecordRow = z.infer<typeof storageRecordRow>;
export const storageRecordKey = (row: Pick<StorageRecordRow, "machine_id" | "at" | "source">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `STORAGE_LOG#${row.at}#${row.source}` });
export const storageWatchCodec = rowCodec({ latest: { version: 1, schema: storageWatchRow }, writeVersion: 1, keyOf: storageWatchKey });
export const storageRecordCodec = rowCodec({ latest: { version: 1, schema: storageRecordRow }, writeVersion: 1, keyOf: storageRecordKey });
