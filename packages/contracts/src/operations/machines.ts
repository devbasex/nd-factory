import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { collectorState, CONTAINER_CONCURRENCY_MAX, containerHostState, keyStorage, MACHINE_CONCURRENCY_MAX, machineStopMark, machineStopProgress, runtimeUpdatePhase, runtimeUpdateProblem } from "../rows/local.ts";
import { at, optionalReason } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { ND_RUNTIME_MIN_VERSION } from "./machine-endpoint.ts";
import { pageItem } from "./paging.ts";
import { list, uuid } from "./samples.ts";

// F18: 手元のマシン（受け持つ子 #7。この課題 #399 が持ち主の利用者に結ぶ形へ直した）。
// マシンは持ち主の利用者に登録する。呼んだ人（machines.list を委任から呼んだときは委任した人）のマシンだけを対象にし、
// ほかの人のマシンは 404 not_found にする。チームの ID は受けない（チームへ結ぶのは #7）。
// machines.list は人のログインと委任から呼べる（human_only にしない）。machines.create と machines.delete は人だけ
const { read, human } = ownedBy("#7");
const { human: humanTeams } = ownedBy("#620");
const { human: humanConcurrency } = ownedBy("#628");
const { human: humanUpdate } = ownedBy("#700");
const { write: writeStop } = ownedBy("#1769");

// プロジェクトのチームを、そのマシンの使用するチームから外している。始める・再開するときの理由
export const TEAM_NOT_ENABLED = { code: "team_not_enabled", status: 409, when: "always" } as const;

const placeRow = z.strictObject({
  container_id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
  container_name: z.string().min(1).max(64).nullable(),
  state: z.enum(["running", "stopped", "removed"]),
  last_seen_at: at,
  removed_at: at.nullable(),
});

// 手元のマシンの 1 行（画面 R14 のマシンの一覧の項目）。状態は登録待ち・オンライン・オフライン・止めた。
// オフラインは最後のハートビートの時刻から導く（保存する状態ではない）。止めた理由は止めたマシンだけが持つ
const machineRow = z.strictObject({
  machine_id: idOf("mch"),
  name: z.string().min(1).max(64),
  state: z.enum(["pending", "online", "offline", "suspended"]),
  last_heartbeat_at: at.nullable(),
  key_storage: keyStorage.nullable(),
  // 最後のハートビートの値
  collector_state: collectorState.nullable(),
  suspended_reason: z.enum(["token_reused", "owner_reported"]).nullable(),
  runtime_version: z.string().min(1).max(64).nullable(),
  // 最後のハートビートで測った時計のずれ（秒）。まだ測っていなければ null
  clock_skew_seconds: z.int().nullable(),
  // 最後のハートビートの値（nd-runtime pause の間は真。設計書の決定 26）
  paused: z.boolean(),
  // 最後のハートビートの runtime_version が最小の版より古いか（決定 30）
  runtime_outdated: z.boolean(),
  min_runtime_version: z.string().min(1).max(64),
  // 最後のハートビートの nd ランタイムが、クラウドの 1 時間の証明を受け取れるか（docs/nd-factory/detail/secrets.md の「渡し方」）。偽のマシンで始めると、連携の無いまま始まる
  cloud_tokens: z.boolean(),
  // 最後のハートビートの nd ランタイムが、引継ぎ文書を写して置けるか（session-handoffs.md の「前のセッションから続ける」）。偽のマシンでは、前のセッションから続けられない
  handoff: z.boolean(),
  quota_state: z.enum(["storage_full", "requests_limited", "none"]),
  // 30 日の窓の中に保存した量と、その上限（決定 28）
  stored_bytes_30d: z.int().min(0),
  max_stored_bytes: z.int().min(1),
  // 集めているコンテナの一覧（決定 24）
  places: z.array(placeRow).max(32),
  // 使用するチーム。まだ選んでいなければ null（所属するすべてのチーム）
  enabled_team_ids: z.array(idOf("team")).nullable(),
  // セッションのコンテナを動かせるか（最後のハートビートの値）。まだ知らせていなければ null
  containers: containerHostState.nullable(),
  // 最後のハートビートで測った、空いているメモリ（バイト）。まだ知らせていなければ null。新しいセッションのマシンを勧める順に使う
  free_memory_bytes: z.int().min(0).nullable(),
  // 同時実行の上限（#628）。持ち主がまだ決めていなければ null（コンテナごとは 5、マシン全体はメモリから決める既定）
  container_concurrency: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX).nullable(),
  machine_concurrency: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).nullable(),
  // 最後のハートビートの値。開発コンテナの会話への画面からの送信と回答を、PC で許しているか（#794）
  dev_container_input: z.boolean(),
  // 会話の文に添えた画像を受け取れる版の nd ランタイムか
  input_images: z.boolean(),
  // nd ランタイムが、署名を検証できない応答を受けたと 7 日以内に報告した時刻。無ければ null
  response_unverified_at: at.nullable(),
  // PC を休ませる（#1769。pc-stop.md の「止めた印」）。supported は、この PC の版がフロントから休ませる・戻す操作を受けられるか。
  // mark は PC から最後に届いた印の写し（休ませていなければ null）、progress は止める途中の進み（知らせていなければ null）、wanted は PC がまだ受けていない操作
  stop: z.strictObject({
    supported: z.boolean(),
    mark: machineStopMark.nullable(),
    progress: machineStopProgress.nullable(),
    wanted: z.enum(["rest", "start"]).nullable(),
  }),
  // nd ランタイムの更新（#700）。available_version は、この PC の版より新しい配っている版。無ければ null。
  // supported は、この PC の版が画面の操作と自動の更新を受けられるか。auto は自動で更新するか。state は最後の更新
  runtime_update: z.strictObject({
    available_version: z.string().min(1).max(64).nullable(),
    supported: z.boolean(),
    auto: z.boolean(),
    state: z
      .strictObject({
        phase: runtimeUpdatePhase,
        version: z.string().min(1).max(64),
        // no_response は、求めたか始めた更新が進まないまま時間が過ぎた
        problem: z.enum([...runtimeUpdateProblem.options, "no_response"]).nullable(),
        started_at: at,
        at,
      })
      .nullable(),
  }),
});
type MachineRow = z.infer<typeof machineRow>;

const machine = (n: number, over: Partial<MachineRow>): MachineRow => ({
  machine_id: `mch_${uuid(0xe200 + n)}`,
  name: `acme-pc-${n}`,
  state: "online",
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  key_storage: "secure_enclave",
  collector_state: "running",
  suspended_reason: null,
  runtime_version: "2026.1216.2230",
  clock_skew_seconds: 0,
  paused: false,
  runtime_outdated: false,
  min_runtime_version: ND_RUNTIME_MIN_VERSION,
  cloud_tokens: true,
  handoff: true,
  quota_state: "none",
  stored_bytes_30d: 1_048_576,
  max_stored_bytes: 1_073_741_824,
  places: [{ container_id: "dev-1-a1b2c3", container_name: "dev-1", state: "running", last_seen_at: "2026-01-02T23:58:00.000Z", removed_at: null }],
  enabled_team_ids: null,
  containers: "ready",
  free_memory_bytes: 8_589_934_592,
  container_concurrency: null,
  machine_concurrency: null,
  dev_container_input: false,
  input_images: true,
  response_unverified_at: null,
  stop: { supported: true, mark: null, progress: null, wanted: null },
  runtime_update: { available_version: null, supported: true, auto: true, state: null },
  ...over,
});

const MACHINES: MachineRow[] = [
  // 見本の会話（dev-1）に送信と回答ができるよう、PC で許したマシンにする
  machine(1, { container_concurrency: 3, machine_concurrency: 12, dev_container_input: true }),
  machine(2, { state: "offline", key_storage: "file", last_heartbeat_at: "2026-01-01T12:00:00.000Z", clock_skew_seconds: 3, collector_state: "not_used", places: [] }),
  machine(3, { state: "suspended", suspended_reason: "token_reused", last_heartbeat_at: "2026-01-01T08:00:00.000Z", paused: true }),
];

// 登録で作るマシン（k 件目の成功の結果と、一覧の k 件目の見本が同じ ID を持つ）
const CREATED: MachineRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  machine(0x10 + k, { name: `acme-new-${k + 1}`, state: "pending", last_heartbeat_at: null, key_storage: null, collector_state: null, runtime_version: null, clock_skew_seconds: null, places: [] }),
);

// 登録の入力欄。フィンガープリントは端末キーの公開鍵のもの（STD160 の jkt）。チームの ID を受けない
const CREATE_FIELDS = z.strictObject({ fingerprint: z.string().min(1).max(128), name: z.string().min(1).max(64) });

// 外す入力欄。外す理由の種類は必ず選ぶ（既定の値を持たない）。自由な文の理由は任意（machine-security.md の決定 170）
const DELETE_FIELDS = z.strictObject({ removal_kind: z.enum(["no_longer_used", "compromised"]), reason: optionalReason });

// 使用するチームを 1 つずつ変える。オフにするときは、動いているセッションを続ける（off_keep）か止める（off_stop）かを必ず選ぶ（既定の値を持たない）
const TEAM_FIELDS = z.strictObject({ use: z.enum(["on", "off_keep", "off_stop"]) });

// 同時実行の上限を変える。コンテナごとは必ず決める。マシン全体を空（null）にすると、メモリから決める既定に戻す
const CONCURRENCY_FIELDS = z.strictObject({
  container: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX),
  machine: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).nullable(),
});

// 更新を求める入力欄は無い。入れる版はサーバーが決める
const NO_FIELDS = z.strictObject({});
// 今すぐ止めるか（区切り・引継ぎ・push と Git の書き込みを待たない）
const STOP_FIELDS = z.strictObject({ force: z.literal(true).optional() });
// 自動の更新を使うか
const AUTO_UPDATE_FIELDS = z.strictObject({ enabled: z.boolean() });

export const MACHINE_OPERATIONS = [
  read("machines.list", ["F18"], {
    item: z.strictObject({ ...pageItem }),
    result: okList(machineRow),
    rowId: "machine_id",
    examples: {
      normal: [list(MACHINES)],
      edge: [list([machine(4, { name: "m".repeat(64), state: "pending", last_heartbeat_at: null, key_storage: null, collector_state: null, runtime_version: null, clock_skew_seconds: null, places: [] })])],
      after: { "machines.create": CREATED },
    },
  }),
  human("machines.create", ["F18"], "machines.list", IDEMPOTENT, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { idempotency_key: uuidValue }),
    sameTarget: "item",
    // token は 1 度だけ返す。冪等の鍵の 2 回目（送り直し）は null を返す
    result: okItem(z.strictObject({ machine_id: idOf("mch"), token: z.string().min(1).nullable(), register_command: z.string().min(1) })),
    onceOnly: ["item.token"],
    after: [{ read: "machines.list", target: "result.item.machine_id" }],
    // machine_key_retired は、止めたキーのフィンガープリントを入れた。だれのキーかは返さない
    reasons: [
      { code: "machine_limit_reached", when: "always", status: 409 },
      { code: "machine_key_retired", when: "always", status: 409 },
    ],
    examples: {
      normal: CREATED.map((m, k) => ({
        ok: true,
        item: { machine_id: m.machine_id, token: `example-machine-token-${k + 1}`, register_command: `nd-runtime register --machine ${k + 1}` },
      })),
      edge: [],
    },
  }),
  // 外したマシンは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（画面は確定の後に読み直す）
  human("machines.delete", ["F18"], "machines.list", IDEMPOTENT, {
    fields: DELETE_FIELDS,
    item: itemWith(DELETE_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
  // 反映先を持たない。画面は確定の後に読み直す
  humanTeams("machine_teams.update", ["F35"], "machines.list", {}, {
    fields: TEAM_FIELDS,
    item: itemWith(TEAM_FIELDS, { machine_id: idOf("mch"), team_id: idOf("team") }),
    sameTarget: ["machine_id", "team_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), enabled_team_ids: z.array(idOf("team")) })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, enabled_team_ids: [] } }], edge: [] },
  }),
  // 反映先を持たない。画面は確定の後に読み直す。nd ランタイムは次のハートビートの応答で受け、動いているものを止めずに効かせる
  humanConcurrency("machine_concurrency.update", ["F35"], "machines.list", {}, {
    fields: CONCURRENCY_FIELDS,
    item: itemWith(CONCURRENCY_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), container_concurrency: z.int().min(1), machine_concurrency: z.int().min(1).nullable() })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, container_concurrency: 3, machine_concurrency: 12 } }], edge: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, container_concurrency: 1, machine_concurrency: null } }] },
  }),
  // nd ランタイムの更新を求める（#700）。反映先を持たない。進み具合は machines.list の runtime_update で読む
  humanUpdate("machine_runtime.update", ["F18"], "machines.list", {}, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), version: z.string().min(1).max(64) })),
    // 入れる新しい版が無いか、この PC の版がフロントからの更新を受けられない
    reasons: [{ code: "runtime_update_unavailable", when: "always", status: 409 }],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, version: "0.2.2" } }], edge: [] },
  }),
  humanUpdate("machine_auto_update.update", ["F18"], "machines.list", {}, {
    fields: AUTO_UPDATE_FIELDS,
    item: itemWith(AUTO_UPDATE_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), enabled: z.boolean() })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, enabled: false } }], edge: [] },
  }),
  // PC を休ませる・戻す（#1769。pc-stop.md の「フロントと操作の形」）。元に戻せるので人に限らず、持ち主が範囲に「自分の手元のマシン」を選んだ委任からも呼べる。
  // 反映先を持たない。指示を残すだけで、止める・戻すのは PC が行い、様子は machines.list の stop で読む
  writeStop("machine_stops.create", ["F18"], "run", IDEMPOTENT, {
    fields: STOP_FIELDS,
    item: itemWith(STOP_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    reasons: [{ code: "runtime_outdated", when: "always", status: 409 }],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
  // generation は、押したときに見えていた印の世代。その後に PC で操作していれば、戻さない
  writeStop("machine_starts.create", ["F18"], "run", IDEMPOTENT, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, { machine_id: idOf("mch"), generation: machineStopMark.shape.generation, idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    reasons: [{ code: "runtime_outdated", when: "always", status: 409 }],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
] as const;
