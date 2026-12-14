import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// マシンの状態の文言。R2・R14・R17 が同じ文を出す（local-conversation.md の「画面の置き方」）。
// 知らない値では何も足さない

type MachineRow = ListRow<"machines.list">;

export type MachineNotice = {
  kind: "outdated" | "unverified" | "offline" | "paused" | "quota" | "collector" | "lanes";
  key: MessageKey;
  tone: "note" | "warn";
  // 文言に差し込む値。at は時刻（ISO 8601）で、描く側が利用者の言語と時刻帯の形にする
  values?: { at?: string; version?: string };
};

const LANE_PROBLEM_KEYS: Record<NonNullable<MachineRow["lanes"]>["problems"][number], MessageKey> = {
  tmux_missing: "local.notices.tmuxMissing",
  ndf_missing: "local.notices.ndfMissing",
  ndf_too_old: "local.notices.ndfTooOld",
  ndf_failed: "local.notices.ndfFailed",
};

/** 出す順（版の食い違い・検証できない応答・つながっていない・一時停止・量の上限・収集コンテナ・レーンを受けられない理由）に返す */
export function machineNotices(machine: MachineRow): readonly MachineNotice[] {
  const notices: MachineNotice[] = [];
  if (machine.runtime_outdated) {
    notices.push({ kind: "outdated", key: "local.notices.outdated", tone: "warn", values: { version: machine.min_runtime_version } });
  }
  // response_unverified_at は、この項目ができる前に端末へ置いた写しには無い
  if (machine.response_unverified_at != null) {
    notices.push({ kind: "unverified", key: "local.notices.responseUnverified", tone: "warn", values: { at: machine.response_unverified_at } });
  }
  if (machine.state === "offline") {
    notices.push(
      machine.last_heartbeat_at === null
        ? { kind: "offline", key: "local.notices.offlineNever", tone: "note" }
        : { kind: "offline", key: "local.notices.offline", tone: "note", values: { at: machine.last_heartbeat_at } },
    );
  }
  if (machine.paused) notices.push({ kind: "paused", key: "local.notices.paused", tone: "note" });
  if (machine.quota_state === "storage_full" || machine.quota_state === "requests_limited") {
    notices.push({ kind: "quota", key: "local.notices.quota", tone: "warn" });
  }
  if (machine.collector_state === "not_running") notices.push({ kind: "collector", key: "local.notices.collectorNotRunning", tone: "warn" });
  if (machine.collector_state === "docker_unavailable") notices.push({ kind: "collector", key: "local.notices.dockerUnavailable", tone: "warn" });
  // lanes は、この項目ができる前に端末へ置いた写しには無い
  for (const problem of machine.lanes?.problems ?? []) notices.push({ kind: "lanes", key: LANE_PROBLEM_KEYS[problem], tone: "warn" });
  return notices;
}
