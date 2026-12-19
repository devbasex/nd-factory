import { heartbeatRequest, type HeartbeatPlace } from "@nd-factory/contracts/machine-endpoint";
import { PLACES_MAX, type PlaceEntry } from "@nd-factory/contracts/rows/local";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Logger } from "@nd-factory/core/log";
import { newTokenSecret } from "@nd-factory/core/ids";
import type { LocalMachineRoutes } from "../local/index.ts";
import type { AskAudit } from "../local/queue-asks.ts";
import type { ApprovalMachineRoutes, ApprovalsHeartbeat } from "../decisions/session.ts";
import type { MachineAuthOk, MachineEndpointDeps } from "./machine-auth.ts";
import type { RatePatch } from "./limits.ts";
import { commitMachineRequest, sha256Hex } from "./rows.ts";
import { supportsFeature } from "./features.ts";
import type { RuntimeFacts } from "./features.ts";
import { finishedUpdate, runtimeUpdateWanted } from "./runtime-updates.ts";

// ハートビート（エンドポイント machine の machine.heartbeats.create）。照合の書き込みに、状態・版・最後のハートビートの時刻・キーの保存先・収集コンテナの状態・
// 一時停止・置き場の一覧・token の差し替えを重ね、手元の会話の行とセッションの状態の行の書き込みを同じトランザクションで書く

// removed の置き場を残す長さ（一覧の長さの上限は行の形の PLACES_MAX）
const REMOVED_KEEP_MS = 30 * 86_400_000;

// 報告された置き場を前の値に重ねる。報告に有れば状態・名前・最後に見た時刻を書き、報告に無い前の置き場は removed にする（removed_at を残す）。
// removed から 30 日を過ぎた置き場と、33 個目からの古い removed を落とす。reported が無い（一時停止の間・収集コンテナを使えなかった回）ときは前の値をそのまま返す。ホストは持たない
export function mergePlaces(prev: readonly PlaceEntry[], reported: readonly HeartbeatPlace[] | undefined, nowMs: number): readonly PlaceEntry[] {
  if (reported === undefined) return prev;
  const nowIso = new Date(nowMs).toISOString();
  const reportedIds = new Set(reported.map((place) => place.container_id));
  const fromReport = reported.map((place): PlaceEntry => {
    const before = prev.find((entry) => entry.container_id === place.container_id);
    const base = { container_id: place.container_id, container_name: place.container_name, state: place.state, last_seen_at: place.last_seen_at };
    return place.state === "removed" ? { ...base, removed_at: before?.removed_at ?? nowIso } : base;
  });
  const vanished = prev.filter((entry) => !reportedIds.has(entry.container_id)).map((entry): PlaceEntry => ({ ...entry, state: "removed", removed_at: entry.removed_at ?? nowIso }));
  const kept = [...fromReport, ...vanished].filter((entry) => entry.removed_at === undefined || nowMs - Date.parse(entry.removed_at) <= REMOVED_KEEP_MS);
  // 上限を超えるときは、removed の古いものから落とす
  const overflow = kept.length - PLACES_MAX;
  if (overflow <= 0) return kept;
  const dropped = new Set(
    kept
      .filter((entry) => entry.removed_at !== undefined)
      .sort((a, b) => Date.parse(a.removed_at ?? "") - Date.parse(b.removed_at ?? ""))
      .slice(0, overflow)
      .map((entry) => entry.container_id),
  );
  return kept.filter((entry) => !dropped.has(entry.container_id)).slice(0, PLACES_MAX);
}

export type HeartbeatResult =
  | { readonly kind: "ok"; readonly body: Record<string, unknown> }
  // 本文の形が違う（一時停止の間に sessions を持つなど）
  | { readonly kind: "invalid" }
  // 書き込みの条件に外れた。呼び手が行を読み直して 401 か 409 にする
  | { readonly kind: "conflict" };

export type HeartbeatContext = {
  readonly runtime: RuntimeFacts;
  // 要求の数の窓の列
  readonly rate: RatePatch;
  // 要求 1 回の操作の記録の行（同じトランザクションで書く）
  readonly audit: TransactItem;
  // キューの失敗を会話へ自動で頼んだときの、操作の記録の行を作る（#1084）
  readonly askAudit: AskAudit;
  readonly log: Logger;
};

export async function heartbeatsCreate(auth: MachineAuthOk, body: unknown, deps: MachineEndpointDeps, local: LocalMachineRoutes, approvals: ApprovalMachineRoutes, context: HeartbeatContext): Promise<HeartbeatResult> {
  const parsed = heartbeatRequest.safeParse(body);
  if (!parsed.success) return { kind: "invalid" };
  const request = parsed.data;
  const { row } = auth;
  const nowMs = deps.clock.epochMs();
  const first = row.state === "pending";
  const secret = newTokenSecret();
  const token = `ndfm_${auth.userId}.${auth.machineId}.${secret}`;

  const set: Record<string, unknown> = {
    ...context.rate,
    state: "online",
    last_heartbeat_at: new Date(nowMs).toISOString(),
    key_storage: request.key_storage,
    collector_state: request.collector,
    paused: request.paused,
    // 載せない前の版に戻ったら、許していないものに戻す
    dev_container_input: request.dev_container_input ?? false,
    ...context.runtime,
    clock_skew_seconds: Math.round(auth.accept.iat - nowMs / 1000),
    ...(request.reports?.includes("response_unverified") === true ? { response_unverified_at: new Date(nowMs).toISOString() } : {}),
  };
  const finished = finishedUpdate(row.runtime_update, context.runtime.runtime_version, new Date(nowMs).toISOString());
  if (finished !== null) set["runtime_update"] = finished;
  const devRequests = row.dev_container_requests?.filter((r) => request.dev_containers?.some((c) => c.docker_container_id === r.docker_container_id) ?? true) ?? [];
  if (devRequests.length < (row.dev_container_requests?.length ?? 0)) set["dev_container_requests"] = devRequests;
  const also: TransactItem[] = [];
  if (!request.paused) {
    if (request.places !== undefined) set["places"] = mergePlaces(row.places ?? [], request.places, nowMs);
    if (request.containers !== undefined) set["containers"] = request.containers.state;
    if (request.containers?.free_memory_bytes !== undefined) set["free_memory_bytes"] = request.containers.free_memory_bytes;
    const statuses = request.statuses ?? [];
    const retention = await local.retentionOf(deps.db, auth.machineId);
    also.push(...(await local.buildSessionWrites(deps.db, auth.machineId, request.sessions, nowMs, retention)));
    if (statuses.length > 0) {
      const built = local.buildStatusWrites(auth.machineId, statuses, new Map(Object.entries(row.status_keys ?? {})), nowMs, retention);
      also.push(...built.writes);
      set["status_keys"] = Object.fromEntries(built.statusKeys);
    }
  }
  if (request.dev_containers !== undefined) also.push(local.buildDevContainersWrite(auth.machineId, request.dev_containers, nowMs));
  also.push(context.audit);

  const outcome = await commitMachineRequest(
    deps.db,
    row,
    auth.accept,
    { nowMs, expectState: first ? "pending" : "online", set, rotation: "replace", newSha256: sha256Hex(secret), advanceNonce: true },
    also,
    context.log,
  );
  if (outcome === "conflict") return { kind: "conflict" };
  if (outcome === "invalid") return { kind: "invalid" };

  // 要求の照合と記録が確定した後に、承認の依頼ごとの別のトランザクションで書く。失敗しても差し替えた token は返す
  // （同じ一覧が次のハートビートでもう一度来るので、そこから続く）
  let approvalsReply: ApprovalsHeartbeat = {};
  try {
    approvalsReply = await approvals.heartbeat(deps.db, { machineId: auth.machineId, waiting: request.approvals_waiting, containers: request.containers?.sessions, now: new Date(nowMs).toISOString(), log: context.log, ask: { clock: deps.clock, audit: context.askAudit } });
  } catch (error) {
    context.log.error("承認の依頼を書けない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }

  let hasSessionInstructions = false;
  try {
    hasSessionInstructions = await local.containersHeartbeat(deps.db, auth, request.containers?.sessions, nowMs);
    // まだ nd ランタイムのチケットを渡していないエディターがあれば、指示を読ませる
    if (!hasSessionInstructions && supportsFeature(auth.row, "editor")) hasSessionInstructions = await local.hasPendingEditors(deps.db, auth.machineId, nowMs);
  } catch (error) {
    context.log.error("セッションのコンテナの状態を書けない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }
  // 一時停止の間は載らない（要求の形が断る）
  try {
    await local.queuesHeartbeat(deps.db, auth.machineId, request.queues ?? [], nowMs, { clock: deps.clock, audit: context.askAudit });
  } catch (error) {
    context.log.error("セッションのキューを書けない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }

  // 読めなければ載せない。nd ランタイムは、前に受けた置き場を使い続ける
  let documentPlaces: Awaited<ReturnType<typeof local.sessionDocumentPlaces>> | null = null;
  let devDocumentPlaces: Awaited<ReturnType<typeof local.devContainerDocumentPlaces>> = null;
  try {
    if (deps.webOrigin !== null && !request.paused) {
      documentPlaces = await local.sessionDocumentPlaces(deps.db, auth, deps.webOrigin);
      devDocumentPlaces = await local.devContainerDocumentPlaces(deps.db, row, deps.webOrigin);
    }
  } catch (error) {
    context.log.error("共有文書の置き場を読めない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }
  // 読めなければ載せない。nd ランタイムは、前に置いた一覧を残す
  let sessionNumbers: Awaited<ReturnType<typeof local.sessionNumberLists>> | null = null;
  try {
    if (!request.paused) sessionNumbers = await local.sessionNumberLists(deps.db, auth);
  } catch (error) {
    context.log.error("短いセッション ID の一覧を読めない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }
  // 読めなければ載せない。nd ランタイムは、前に置いた写しを残す
  let sessionProjects: Awaited<ReturnType<typeof local.sessionProjects>> | null = null;
  try {
    if (!request.paused) sessionProjects = await local.sessionProjects(deps.db, auth);
  } catch (error) {
    context.log.error("プロジェクトの設定の写しを読めない", { machine_id: auth.machineId, error: error instanceof Error ? error.name : "unknown" });
  }

  const [interval, hasInputs, hasAuthLogins, settingsViewed, queueViewed, hasNdfChanges] = await Promise.all([
    local.intervalFor(deps.db, auth.userId, nowMs),
    local.hasInputs(deps.db, auth.machineId, nowMs),
    local.hasAuthLogins(deps.db, auth.machineId, nowMs),
    local.ndfSettingsViewed(deps.db, auth.machineId, nowMs),
    local.queueRunViewed(deps.db, auth.machineId, nowMs),
    local.hasNdfSettingChanges(deps.db, row, nowMs),
  ]);
  return {
    kind: "ok",
    body: {
      request_interval_seconds: interval,
      token,
      ...(deps.socketUrl === null ? {} : { socket_url: deps.socketUrl }),
      ...(first && row.owner_name !== undefined ? { owner_name: row.owner_name } : {}),
      ...(hasInputs ? { has_inputs: true } : {}),
      ...approvalsReply,
      ...(hasSessionInstructions ? { has_session_instructions: true } : {}),
      ...(hasAuthLogins ? { has_auth_logins: true } : {}),
      ...(settingsViewed === null ? {} : { ndf_settings_viewed: settingsViewed }),
      ...(queueViewed === null ? {} : { queue_run_viewed: queueViewed }),
      ...(hasNdfChanges ? { has_ndf_setting_changes: true } : {}),
      ...(documentPlaces === null ? {} : { shared_document_places: documentPlaces }),
      ...(devDocumentPlaces === null ? {} : { dev_container_document_places: devDocumentPlaces }),
      ...(sessionNumbers === null ? {} : { session_numbers: sessionNumbers }),
      ...(sessionProjects === null ? {} : { session_projects: sessionProjects }),
      concurrency: { container: row.container_concurrency ?? null, machine: row.machine_concurrency ?? null },
      ...(devRequests.length === 0 ? {} : { dev_containers_wanted: devRequests }),
      ...(runtimeUpdateWanted(row, context.runtime, deps.release, nowMs) === null ? {} : { has_runtime_update: true }),
    },
  };
}
