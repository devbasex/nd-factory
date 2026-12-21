import { displayVersion } from "@nd-factory/contracts/version";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { restOf } from "./machine-rest.ts";

// マシンの状態の文言。R2・R14・R17 が同じ文を出す（local-conversation.md の「ページの置き方」）。
// 知らない値では何も足さない

type MachineRow = ListRow<"machines.list">;

export type MachineNotice = {
  kind: "outdated" | "unverified" | "offline" | "paused" | "quota" | "collector" | "resting" | "rested";
  key: MessageKey;
  tone: "note" | "warn";
  // 文言に差し込む値。at は時刻（ISO 8601）で、描く側が利用者の言語と時刻帯の形にする
  values?: { at?: string; version?: string };
};

/**
 * 出す順（版の食い違い・検証できない応答・休ませている・つながっていない・一時停止・量の上限・収集コンテナ）に返す。
 * 利用者が休ませている間は、つながっていない・一時停止・収集コンテナの知らせを出さず、休ませていることを出す（pc-stop.md の「知らせ」）
 */
export function machineNotices(machine: MachineRow): readonly MachineNotice[] {
  const notices: MachineNotice[] = [];
  const { phase, mark } = restOf(machine);
  if (machine.runtime_outdated) {
    notices.push({ kind: "outdated", key: "local.notices.outdated", tone: "warn", values: { version: displayVersion(machine.min_runtime_version) } });
  }
  // response_unverified_at は、この項目ができる前に端末へ置いた写しには無い
  if (machine.response_unverified_at != null) {
    notices.push({ kind: "unverified", key: "local.notices.responseUnverified", tone: "warn", values: { at: machine.response_unverified_at } });
  }
  if (phase === "stopping") notices.push({ kind: "resting", key: "local.notices.resting", tone: "note" });
  if (phase === "rested" && mark !== null) notices.push({ kind: "rested", key: "local.notices.rested", tone: "note", values: { at: mark.stopped_at } });
  const resting = phase === "stopping" || phase === "rested";
  if (machine.state === "offline" && !resting) {
    notices.push(
      machine.last_heartbeat_at === null
        ? { kind: "offline", key: "local.notices.offlineNever", tone: "note" }
        : { kind: "offline", key: "local.notices.offline", tone: "note", values: { at: machine.last_heartbeat_at } },
    );
  }
  if (machine.paused && !resting) notices.push({ kind: "paused", key: "local.notices.paused", tone: "note" });
  if (machine.quota_state === "storage_full" || machine.quota_state === "requests_limited") {
    notices.push({ kind: "quota", key: "local.notices.quota", tone: "warn" });
  }
  if (resting) return notices;
  if (machine.collector_state === "not_running") notices.push({ kind: "collector", key: "local.notices.collectorNotRunning", tone: "warn" });
  if (machine.collector_state === "docker_unavailable") notices.push({ kind: "collector", key: "local.notices.dockerUnavailable", tone: "warn" });
  return notices;
}
