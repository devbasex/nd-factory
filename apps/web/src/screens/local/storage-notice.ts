import { type StorageAction, storageActionOf, storageGigabytes, forecastHours } from "@nd-factory/contracts/storage-alerts";
import type { ListRow } from "../../app/operations.ts";

// 所有PC のストレージの通知を、帯と所有PC に出す形にする（docs/nd-factory/disk-space.md の「フロント」）。読み書きはしない

type Machine = ListRow<"machines.list">;
type Alert = NonNullable<Machine["storage_alert"]>;
type Silence = NonNullable<Machine["storage_silence"]>;

/** 帯の 1 行の種類。level は知らせの段階、recovered は片付けで空きが戻った、silent は連絡が途絶えている、explained はつながり直して理由が分かった */
type StorageLine =
  | { readonly kind: "level"; readonly level: Alert["level"]; readonly acknowledged: boolean }
  | { readonly kind: "recovered"; readonly level: Alert["level"] }
  | { readonly kind: "silent"; readonly acknowledged: boolean }
  | { readonly kind: "explained"; readonly cause: Silence["cause"] };

export type StorageNotice = {
  readonly machine: Machine;
  readonly line: StorageLine;
  readonly action: StorageAction;
  /** 閉じられるか。停止と予備タンクが無いは閉じられない */
  readonly closable: boolean;
  /** 閉じたことを覚える印。段階が上がると変わるので、閉じた後でも出し直す */
  readonly key: string;
};

const RANK: Readonly<Record<Alert["level"], number>> = { attention: 0, throttle: 1, stop: 2, reserve_missing: 3 };

// 端末に残した前の写しには、この項目が無い
const alertOf = (machine: Machine): Alert | null => machine.storage_alert ?? null;
const silenceOf = (machine: Machine): Silence | null => machine.storage_silence ?? null;

/** マシン 1 台の、帯に出す知らせ。出すものが無ければ null */
export function storageNoticeOf(machine: Machine): StorageNotice | null {
  const silence = silenceOf(machine);
  const alert = alertOf(machine);
  const top = machine.storage?.top ?? [];
  if (silence !== null && silence.ended_at === null) {
    return { machine, line: { kind: "silent", acknowledged: silence.acknowledged_at !== null }, action: storageActionOf("silent", top), closable: silence.acknowledged_at !== null, key: `silent:${silence.since}` };
  }
  if (alert !== null) {
    const level = alert.level;
    const back = (machine.storage?.stage ?? null) === "normal" && machine.reserve_missing !== true;
    if (back) return { machine, line: { kind: "recovered", level }, action: storageActionOf(level, top), closable: true, key: `recovered:${level}` };
    // 注意と抑制は、確認したら帯から外す。停止と予備タンクが無いは、空きが戻るまで出し続ける
    const pinned = RANK[level] >= RANK.stop;
    if (alert.acknowledged_at !== null && !pinned) return null;
    return { machine, line: { kind: "level", level, acknowledged: alert.acknowledged_at !== null }, action: storageActionOf(level, top), closable: !pinned, key: `level:${level}` };
  }
  if (silence !== null && silence.acknowledged_at === null) {
    return { machine, line: { kind: "explained", cause: silence.cause }, action: storageActionOf(silence.cause === "storage" ? "was_full" : "silent", top), closable: true, key: `explained:${silence.since}` };
  }
  return null;
}

/** 量と見込みを、帯と所有PC に出す値にする */
export const freeText = (bytes: number): string => storageGigabytes(bytes);
export const hoursOf = (seconds: number): number => forecastHours(seconds);
