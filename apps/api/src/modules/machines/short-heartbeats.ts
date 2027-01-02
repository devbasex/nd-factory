import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { machineMarkCodec, machineMarkKey, type MachineMarkRow, type SettledBeat } from "@nd-factory/contracts/rows/local/change-marks";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import type { LocalMachineRoutes } from "../local/index.ts";
import { load } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import type { RuntimeFacts } from "./features.ts";
import type { MachineAuthChecked, MachineEndpointDeps } from "./machine-auth.ts";
import { isSeenRecently, seenWrite, type SplitCheck, withoutSeenAt } from "./machine-form.ts";
import { commitCheckedRequest, sha256Hex } from "./rows.ts";

// ハートビートの道を選び、報告も PC への頼みも変わっていない回を短い道で終える（docs/nd-factory/detail/machines.md の「短い道」）

/** 全部の読みから次の全部の読みまでの、最も長い間 */
const FULL_READ_MS = 60_000;
/** 送る時刻の揺れの分。次の回が少し遅れても FULL_READ_MS を超えないようにする */
const JITTER_MS = 1_000;

type PartKind = "standing" | "changed" | "asked";

/**
 * 要求の項目の扱い。項目を足したら、ここで決める。
 * standing: 毎回載せる今の様子。前と同じなら書くものが無い。
 * changed: 変わったときだけ載せる報告。載っていれば書く。
 * asked: 応答を待つか、次の回に無くなること自体が知らせである項目（PC の操作の途中を含む）。載っている回も、その次の回も全部を読む
 */
const PARTS: Readonly<Record<keyof HeartbeatRequest, PartKind>> = {
  sessions: "standing",
  places: "standing",
  places_partial: "standing",
  approvals_waiting: "standing",
  malformed_asks: "standing",
  approvals_unread_repositories: "standing",
  containers: "standing",
  session_containers_remaining: "standing",
  open_questions_remaining: "standing",
  storage: "standing",
  storage_top_remaining: "standing",
  reserve_missing: "standing",
  storage_unmeasured: "standing",
  node_switch_problem: "standing",
  own_service: "standing",
  terminals: "standing",
  acceptance_tests: "standing",
  unplaced_plugins: "standing",
  unplaced_plugins_remaining: "standing",
  session_members: "standing",
  dev_container_input: "standing",
  paused: "standing",
  collector: "standing",
  no_organizer: "standing",
  rejected_sessions: "standing",
  key_storage: "standing",
  front_unsettled: "standing",
  front_digests: "standing",
  front_records_taken: "standing",
  statuses: "changed",
  session_skills_remaining: "changed",
  queues: "changed",
  dev_containers: "changed",
  dev_containers_remaining: "changed",
  placed_plugins: "changed",
  local_envs: "changed",
  session_refusals: "changed",
  reports: "changed",
  offline_reason: "asked",
  storage_log: "asked",
  owner_wanted: "asked",
  queue_order_results: "asked",
  own_issues_results: "asked",
  queue_add_results: "asked",
  default_branch_reads: "asked",
  machine_status_result: "asked",
  context_extensions: "asked",
  context_extension_results: "asked",
  local_env_results: "asked",
  resume_sessions: "asked",
  stop: "asked",
  stop_sessions_remaining: "asked",
  broken_repositories_remaining: "asked",
  stop_progress: "asked",
  stop_taken: "asked",
  registration_jwk: "asked",
};

const isGiven = (value: unknown): boolean => value !== undefined && !(Array.isArray(value) && value.length === 0);
const hasPart = (request: HeartbeatRequest, kind: PartKind): boolean => Object.entries(request).some(([name, value]) => PARTS[name as keyof HeartbeatRequest] === kind && isGiven(value));

/**
 * 報告の要約値。どの回も変わる測った値（会話の状態を確かめた時刻・置き場を見た時刻・ストレージを測った時刻・空いているメモリ）は入れない。
 * 版と使える機能を入れるのは、応答に載せるものがそれで変わるためである
 */
function digestOf(request: HeartbeatRequest, runtime: RuntimeFacts): string {
  const standing = Object.fromEntries(Object.entries(request).filter(([name]) => PARTS[name as keyof HeartbeatRequest] === "standing"));
  const report = {
    ...standing,
    sessions: request.sessions.map(({ commands: _changed, state, ...session }) => ({ ...session, state: state === undefined ? null : { ...state, at: null } })),
    places: request.places === undefined ? null : withoutSeenAt(request.places).places,
    containers: request.containers === undefined ? null : { ...request.containers, free_memory_bytes: null },
    storage: request.storage === undefined ? null : { ...request.storage, measured_at: null },
  };
  return sha256Hex(JSON.stringify([runtime, report]));
}

/** 変わったときだけ載る報告があるか */
const hasChanges = (request: HeartbeatRequest): boolean => hasPart(request, "changed") || request.sessions.some(({ commands }) => commands !== undefined);

/**
 * この回の道。short は書くものも渡すものも無い回、report は PC への頼みの行を読まずに報告を書く回、full は全部を読む回。
 * base は、終わりに受け取るものが残っていなければ印に置く控えのもと。null なら置かず、次の回も全部を読む。
 * hasNoInputs は、渡す入力が無いと控えから分かる回。60 秒ごとの全部の読みで、配達の済んだ 24 時間分の入力の行を読まずに済ませる。
 * 入力の行は、どの書き込みも行の種類の決まり（packages/core の MARK_RULES）で asks を進めるので、asks が控えと同じ間は増えない
 */
export type HeartbeatPath =
  | { readonly kind: "short"; readonly check: SplitCheck; readonly interval: number; readonly beat: SettledBeat; readonly lastHeartbeatAt: string | undefined }
  | { readonly kind: "report"; readonly base: BeatBase }
  | { readonly kind: "full"; readonly base: BeatBase | null; readonly hasNoInputs?: true };
type BeatBase = Pick<SettledBeat, "report_sha256" | "asks" | "read_at">;

/** 照合を通り、本文の形を確かめたハートビート */
export type CheckedBeat = {
  readonly auth: MachineAuthChecked;
  readonly request: HeartbeatRequest;
  readonly deps: MachineEndpointDeps;
  readonly local: LocalMachineRoutes;
  readonly runtime: RuntimeFacts;
  readonly nowMs: number;
  readonly log: Logger;
};

/** 動いているセッションのチームのすべてに、持ち主が今も席を持っているか。席は強整合で読み、結果を控えない */
async function isSeated({ auth, deps }: CheckedBeat, mark: MachineMarkRow): Promise<boolean> {
  if (mark.running_team_ids === undefined) return false;
  const seats = await Promise.all(mark.running_team_ids.map((teamId) => seatOf(deps.db, teamId as Id<"team">, auth.userId)));
  return seats.every((seat) => seat !== null);
}

async function choose(given: CheckedBeat): Promise<HeartbeatPath> {
  const { auth, request, deps, local, runtime, nowMs, log } = given;
  if (request.paused || hasPart(request, "asked") || (await deps.featureFlags?.isOn("change_marks", auth.userId)) !== true) return { kind: "full", base: null };
  // PC の行と頼みの行より先に読む。読んだ後に書かれた頼みは asks が進み、次の回で渡る
  const mark = (await load(deps.db, machineMarkCodec, machineMarkKey({ machine_id: auth.machineId }), "local"))?.row;
  const report_sha256 = digestOf(request, runtime);
  const asks = mark?.asks ?? 0;
  const full: HeartbeatPath = { kind: "full", base: { report_sha256, asks, read_at: new Date(nowMs).toISOString() } };
  const beat = mark?.settled_beat;
  if (mark === undefined || beat === undefined || beat.asks !== asks) return full;
  // 捌く期限が過ぎた依頼は、全部を読む回が人へ出す
  if (mark.next_triage_due_at != null && Date.parse(mark.next_triage_due_at) <= nowMs) return full;
  const interval = await local.intervalFor(deps.db, auth.userId, nowMs, log);
  if (nowMs + interval * 1_000 + JITTER_MS >= Date.parse(beat.read_at) + FULL_READ_MS) return { ...full, hasNoInputs: true };
  if (beat.report_sha256 !== report_sha256 || hasChanges(request)) return { kind: "report", base: { report_sha256, asks, read_at: beat.read_at } };
  const { check } = auth;
  // 照合の行だけで確かめられない回（止めた直後など）は、PC の行を読む
  if (check.auth === null || check.state !== "online" || !(await isSeated(given, mark))) return full;
  return { kind: "short", check: { ...check, auth: check.auth }, interval, beat, lastHeartbeatAt: mark.last_heartbeat_at };
}

/** この回の道を選ぶ。フィーチャートグル change_marks が Off の間と、選べなかった回は、全部を読む */
export async function chooseHeartbeatPath(given: CheckedBeat): Promise<HeartbeatPath> {
  try {
    return await choose(given);
  } catch (error) {
    given.log.error("ハートビートの道を選べない。全部を読む", { machine_id: given.auth.machineId, error: error instanceof Error ? error.name : "unknown" });
    return { kind: "full", base: null };
  }
}

/** 短い道の確定。照合の行・proof の行と、しばらく進めていなければ最後のハートビートの時刻だけを書く */
export const commitShort = ({ auth, request, deps, nowMs, log }: CheckedBeat, { check, lastHeartbeatAt }: Extract<HeartbeatPath, { kind: "short" }>, newSha256: string): Promise<"ok" | "conflict"> =>
  commitCheckedRequest(deps.db, check, auth.accept, { nowMs, aliveMs: nowMs, rotation: "replace", newSha256, advanceNonce: true }, isSeenRecently(lastHeartbeatAt, nowMs) ? [] : [seenWrite(check, request.places, nowMs)], log);

// 載っていても、受け取るものが残っていない応答の項目。どの回の応答にも載せるものと、省けば nd ランタイムが前の値を使い続けるもの
const SETTLED_PARTS: ReadonlySet<string> = new Set([
  "request_interval_seconds",
  "token",
  "socket_url",
  "feature_flags",
  "guide_mode",
  "concurrency",
  "ndf_features",
  "shared_document_places",
  "dev_container_document_places",
  "session_numbers",
  "readable_sessions",
  "session_projects",
  "session_plugins",
  "storage_acknowledged",
  "dev_containers_wanted",
]);

/** 応答に、PC がこれから受け取るか行うものが残っていないか */
export const isSettled = (body: Readonly<Record<string, unknown>>): boolean => Object.keys(body).every((part) => SETTLED_PARTS.has(part));
