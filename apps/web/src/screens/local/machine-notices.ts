import { displayVersion } from "@nd-factory/contracts/version";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { isResting, restOf } from "./machine-rest.ts";

// マシンの状態の文言。R2・R14・R17 が同じ文を出す（local-conversation.md の「ページの置き方」）。
// 知らない値では何も足さない

type MachineRow = ListRow<"machines.list">;

export type MachineNotice = {
  kind: "rest" | "outdated" | "unverified" | "offline" | "paused" | "quota" | "collector" | "storage" | "node";
  key: MessageKey;
  tone: "note" | "warn";
  // 文言に差し込む値。at は時刻（ISO 8601）で、描く側が利用者の言語と時刻帯の形にする
  values?: { at?: string; version?: string; path?: string };
  // 更新の手順（PC での打ち直し）を添えるか
  steps?: true;
};

// nd ランタイムが同梱の Node.js へ移れていない理由の文（#2114）。取得できないときは、nd ランタイムが自分でやり直すので手順を添えない
const NODE_SWITCH_NOTICES: Record<NonNullable<MachineRow["node_switch_problem"]>, Pick<MachineNotice, "key" | "tone" | "steps">> = {
  fetch_failed: { key: "local.notices.nodeSwitch.fetch_failed", tone: "note" },
  digest_mismatch: { key: "local.notices.nodeSwitch.digest_mismatch", tone: "warn", steps: true },
  start_failed: { key: "local.notices.nodeSwitch.start_failed", tone: "warn", steps: true },
  replace_failed: { key: "local.notices.nodeSwitch.replace_failed", tone: "warn" },
  service_missing: { key: "local.notices.nodeSwitch.service_missing", tone: "warn", steps: true },
  rolled_back: { key: "local.notices.nodeSwitch.rolled_back", tone: "warn", steps: true },
};

// 起動の設定を利用者が自分で管理している PC の文（#2202）。インストールし直すと常駐が 2 つになるので、手順を添えない。
// 設定を替えればよい PC（service_missing）は、替える先のパスと一緒にだけ出す
const OWN_SERVICE_NOTICES: Record<NonNullable<MachineRow["node_switch_problem"]>, Pick<MachineNotice, "key" | "tone"> | null> = {
  fetch_failed: { key: "local.notices.nodeSwitch.fetch_failed", tone: "note" },
  digest_mismatch: { key: "local.notices.ownService.digest_mismatch", tone: "warn" },
  start_failed: { key: "local.notices.ownService.start_failed", tone: "warn" },
  replace_failed: { key: "local.notices.nodeSwitch.replace_failed", tone: "warn" },
  service_missing: null,
  rolled_back: { key: "local.notices.ownService.rolled_back", tone: "warn" },
};

function nodeNotice({ node_switch_problem: problem, own_service: own }: MachineRow): Omit<MachineNotice, "kind"> | null {
  if (problem == null) return null;
  // own_service は、この項目ができる前に端末へ置いた写しには無い
  if (own == null) return NODE_SWITCH_NOTICES[problem] ?? null;
  if (own.node_path !== null) return { key: "local.notices.ownService.switchPath", tone: "warn", values: { path: own.node_path } };
  return OWN_SERVICE_NOTICES[problem] ?? null;
}

// 休ませた・終了した PC の知らせ（docs/nd-factory/pc-stop.md の「知らせ」）。異常の知らせの代わりに、止めた時刻と戻し方を出す
function restNotice(machine: MachineRow): MachineNotice | null {
  const rest = restOf(machine);
  if (rest === null) return null;
  const base = { kind: "rest", tone: "note", key: `local.notices.rest.${rest.kind}` } as const;
  return rest.kind === "rested" || rest.kind === "quit" ? { ...base, values: { at: rest.mark.stopped_at } } : base;
}

/** 受信が途絶えた PC か。利用者が休ませた・終了した PC は数えない */
export const isCutOff = (machine: Pick<MachineRow, "state" | "stop">): boolean => machine.state === "offline" && !isResting(machine);

/** 出す順（休止中・版の食い違い・検証できない応答・つながっていない・一時停止・量の上限・収集コンテナ・ストレージの空き・同梱の Node.js）に返す。利用者が休ませた・終了した PC では、つながっていないことと収集コンテナ（Docker の停止を含む）を異常として出さない */
export function machineNotices(machine: MachineRow): readonly MachineNotice[] {
  const rest = restNotice(machine);
  const notices: MachineNotice[] = rest === null ? [] : [rest];
  const resting = isResting(machine);
  if (machine.runtime_outdated) {
    notices.push({ kind: "outdated", key: "local.notices.outdated", tone: "warn", values: { version: displayVersion(machine.min_runtime_version) }, steps: true });
  }
  // response_unverified_at は、この項目ができる前に端末へ置いた写しには無い
  if (machine.response_unverified_at != null) {
    notices.push({ kind: "unverified", key: "local.notices.responseUnverified", tone: "warn", values: { at: machine.response_unverified_at } });
  }
  if (isCutOff(machine)) {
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
  if (machine.collector_state === "not_running" && !resting) notices.push({ kind: "collector", key: "local.notices.collectorNotRunning", tone: "warn" });
  if (machine.collector_state === "docker_unavailable" && !resting) notices.push({ kind: "collector", key: "local.notices.dockerUnavailable", tone: "warn" });
  // storage_unmeasured は、この項目ができる前に端末へ置いた写しには無い
  if (machine.storage_unmeasured === true) notices.push({ kind: "storage", key: "local.notices.storageUnmeasured", tone: "warn" });
  // 同じく、前の写しには無い。知らない理由（新しい版の API）では何も足さない
  const nodeSwitch = nodeNotice(machine);
  if (nodeSwitch !== null) notices.push({ kind: "node", ...nodeSwitch });
  return notices;
}
