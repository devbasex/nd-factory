import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import type { OperationDef } from "@nd-factory/contracts/operation";
import type { Target } from "@nd-factory/core/authorize";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { EditorAccess } from "../local/editors.ts";
import type { FeatureFlags } from "../saas/index.ts";
import type { ConnectionApi } from "../local/wake.ts";
import { type LocalLimits, localLimitsOf } from "./limits.ts";
import { machineDetachesCreateHandler } from "./machine-detaches.ts";
import { machineRegistrationsConfirmCodeHandler, machineRegistrationsCreateHandler, machineRegistrationsGetHandler } from "./registrations.ts";
import { machineStartsCreateHandler, machineStopsCreateHandler } from "./machine-stops.ts";
import { storageAlertAcknowledgeHandler } from "./storage-alerts.ts";
import { machineAutoUpdateHandler, machineRuntimeUpdateHandler, type PointedRelease, pointedReleaseOf, type ReleasedRuntime, releaseOf } from "./runtime-updates.ts";
import { machineDownloadsListHandler, machinesCreateHandler, machinesDeleteHandler, machinesListHandler } from "./registry.ts";

// 手元のマシンのモジュール（#399）。この入口は 12 の操作のハンドラーの表と、エンドポイント machine の要求の処理（createMachineHandler）を組む

export type MachineDeps = {
  readonly limits: LocalLimits;
  // nd ランタイムの配布物の URL と SHA-256。スタックが環境変数で渡す。無ければ null。
  // setup は登録のコマンドが取るスクリプト nd-setup.sh の URL と SHA-256（#1718）。無ければ登録のコマンドを出さない
  readonly downloads: { readonly url: string; readonly sha256: string; readonly setup?: { readonly url: string; readonly sha256: string } } | null;
  // 配っている nd ランタイムの版と、配布キーで署名したマニフェスト。反映のステージが署名を始めるまでは null で、更新を勧めない
  readonly release: ReleasedRuntime | null;
  // dev のチャンネルが指す Release Manifest。機能 release_manifest を知らせるマシンには、release の代わりに渡す。指し先の版が年月日の番号の間は null
  readonly pointedRelease: PointedRelease | null;
  // API の URL（登録のコマンドと配布物の値に載せる）。無ければ null
  readonly apiUrl: string | null;
  // 応答キーの証明（ヘッダ ND-Response-Chain の 2 つ目）。登録のコマンドに入れる配布キーもここから引く。スタックが渡すまでは null で、応答に署名しない。
  // 配布キーの切り替えの宣言は環境変数に収まらないので、ここに入れない（response-declarations.ts）
  readonly responseChain: string | null;
  // WebSocket の接続を切る要求の送り手と、そのログ。無ければ切らない
  readonly connections?: ConnectionApi;
  // セッションのエディターの中継。登録を解除したマシンのエディターを閉じる。無ければ閉じない
  readonly editors?: EditorAccess;
  // フィーチャートグル。無ければ、トグルの下の操作を断る
  readonly flags?: Pick<FeatureFlags, "isOn">;
  readonly log?: Logger;
};

// 環境変数から組む。量の上限と最小の版が読めなければ起動で投げる。空の文字列は無いものとして扱う
export function machineDepsOf(env: Readonly<Record<string, string | undefined>>): MachineDeps {
  const nonEmpty = (name: string): string | null => {
    const value = env[name];
    return value === undefined || value.length === 0 ? null : value;
  };
  const url = nonEmpty("ND_RUNTIME_DOWNLOAD_URL");
  const sha256 = nonEmpty("ND_RUNTIME_SHA256");
  const setupUrl = nonEmpty("ND_SETUP_URL");
  const setupSha256 = nonEmpty("ND_SETUP_SHA256");
  const setup = setupUrl === null || setupSha256 === null ? {} : { setup: { url: setupUrl, sha256: setupSha256 } };
  return { limits: localLimitsOf(env), downloads: url === null || sha256 === null ? null : { url, sha256, ...setup }, release: releaseOf(nonEmpty("ND_RUNTIME_RELEASE"), url), pointedRelease: pointedReleaseOf(nonEmpty(API_ENV_NAMES.releaseChannelDev), url), apiUrl: nonEmpty("API_URL"), responseChain: nonEmpty("RESPONSE_KEY_CHAIN") };
}

export function createMachineHandlers(deps: MachineDeps): Readonly<Record<string, Handler>> {
  return {
    "machines.create": machinesCreateHandler(deps),
    "machines.list": machinesListHandler(deps),
    "machines.delete": machinesDeleteHandler(deps),
    "machine_detaches.create": machineDetachesCreateHandler(deps),
    "machine_downloads.list": machineDownloadsListHandler(deps),
    "machine_registrations.create": machineRegistrationsCreateHandler(deps),
    "machine_registrations.get": machineRegistrationsGetHandler(deps),
    "machine_registrations.confirm_code": machineRegistrationsConfirmCodeHandler(),
    "machine_runtime.update": machineRuntimeUpdateHandler(deps),
    "machine_auto_update.update": machineAutoUpdateHandler,
    "machine_stops.create": machineStopsCreateHandler,
    "machine_starts.create": machineStartsCreateHandler,
    "machine_storage_alerts.acknowledge": storageAlertAcknowledgeHandler,
  };
}

const MACHINE_OPERATIONS: ReadonlySet<string> = new Set(["machines.create", "machines.list", "machines.delete", "machine_detaches.create", "machine_downloads.list", "machine_registrations.create", "machine_registrations.get", "machine_registrations.confirm_code", "machine_runtime.update", "machine_auto_update.update", "machine_stops.create", "machine_starts.create", "machine_storage_alerts.acknowledge"]);

// どの操作の対象も、今ある対象を指さない（none）。持ち主の照合は、チームの席でなく、ハンドラーが持ち主のパーティションを読んで行う。
// 手元のマシンの操作でなければ null（認可の読み手が、対象の無い操作として断つ）
export function machineTargetOf(op: OperationDef): Target | null {
  return MACHINE_OPERATIONS.has(op.name) ? { kind: "none" } : null;
}

export { createMachineHandler } from "./endpoint.ts";
// 定期ジョブ（entries/local-purge-fn.ts）が、消した利用者のマシンを登録解除にする書き込みとして渡す
export { buildRetire } from "./rows.ts";
export { noticeSilentFronts } from "./front-check-notices.ts";
export { noticeSilentMachines } from "./storage-alerts.ts";
