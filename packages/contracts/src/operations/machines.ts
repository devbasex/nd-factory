import { z } from "zod";
import { idOf } from "../ids.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { secretName } from "../rows/secrets.ts";
import { DETACH_CHANGES_MAX, detachAnswer, detachChanges, machineDetach, ownerRemovalKind } from "../rows/local/machine-detaches.ts";
import { malformedAsk } from "../rows/local/malformed-asks.ts";
import { machineTerminals } from "../rows/local/session-terminals.ts";
import { collectorState, CONTAINER_CONCURRENCY_MAX, containerHostState, keyStorage, MACHINE_CONCURRENCY_MAX, machineOwnService, machineStopMark, machineStopProgress, machineStorage, nodeSwitchProblem, offlineReason, runtimeUpdatePhase, runtimeUpdateProblem, storageAlertLevel, storageSilenceCause } from "../rows/local.ts";
import { at, optionalReason } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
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
const { human: humanCarry } = ownedBy("#2251");
const { write: writeStorage } = ownedBy("#1763");
const { human: humanStop } = ownedBy("#1923");
const { human: humanDetach } = ownedBy("#2814");

// プロジェクトのチームを、そのマシンの使用するチームから外している。始める・再開するときの理由
export const TEAM_NOT_ENABLED = { code: "team_not_enabled", status: 409, when: "always", ground: "identity" } as const;

const placeRow = z.strictObject({
  container_id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/),
  container_name: z.string().min(1).max(64).nullable(),
  state: z.enum(["running", "stopped", "removed"]),
  last_seen_at: at,
  removed_at: at.nullable(),
});

// 手元のマシンの 1 行（R14 のページのマシンの一覧の項目）。状態は登録待ち・オンライン・オフライン・止めた。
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
  // 最後のハートビートの nd ランタイムが、クラウドの自動設定の準備を動かせるか（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）
  cloud_setup: z.boolean(),
  // 最後のハートビートの nd ランタイムが、引継ぎ文書を写して置けるか（session-handoffs.md の「前のセッションから続ける」）。偽のマシンでは、前のセッションから続けられない
  handoff: z.boolean(),
  // 最後のハートビートの nd ランタイムが、別の PC から移したセッションを受け取れるか（docs/nd-factory/session-move.md）。偽のマシンは、移す先に選べない
  session_move: z.boolean(),
  // 最後のハートビートの nd ランタイムが、シークレットの接続を確認できるか（docs/nd-factory/detail/secrets.md の「接続の確認」）。偽のマシンだけなら、入力のカードは確認を勧めず、更新を案内する
  secret_check: z.boolean(),
  // 最後のハートビートの nd ランタイムが、設定の控えを書けるか（docs/nd-factory/detail/settings-backup.md の「フロントの表示」）。偽のマシンだけなら、更新を案内する
  settings_backup: z.boolean(),
  // 停止したときに、別の PC で再開するためのコピーを作るか（持ち主が決めていなければ真）
  session_carry: z.boolean(),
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
  // nd ランタイムがセッションのコンテナの一覧を上限で切って、送らなかった残りの数。切っていないときと、委任の AI には載せない（どのプロジェクトのものか分からないため）
  session_containers_remaining: z.int().min(1).optional(),
  // PC 本体のストレージ（docs/nd-factory/disk-space.md）。最後のハートビートの値。まだ知らせていなければ null
  storage: machineStorage.nullable(),
  // 予備タンクを作れておらず、コンテナを起こせない
  reserve_missing: z.boolean(),
  // 最後のハートビートが送った、連絡が途絶える理由
  offline_reason: offlineReason.nullable(),
  // 今のストレージの通知。平常なら null。確認していれば acknowledged_at を持つ
  storage_alert: z.strictObject({ level: storageAlertLevel, acknowledged_at: at.nullable() }).nullable(),
  // 段階が注意以上のまま連絡が途絶えた知らせ。つながり直したら ended_at と、分かった理由を持つ。無ければ null
  storage_silence: z.strictObject({ since: at, ended_at: at.nullable(), cause: storageSilenceCause, acknowledged_at: at.nullable() }).nullable(),
  // 最後のハートビートの値。PC 本体のストレージの空きを、決めた時間を過ぎても測れていないか（#1902）
  storage_unmeasured: z.boolean(),
  // 同時実行の上限（#628）。持ち主がまだ決めていなければ null（コンテナごとは 5、マシン全体はメモリから決める既定）
  container_concurrency: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX).nullable(),
  machine_concurrency: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).nullable(),
  // 最後のハートビートの値。開発コンテナの会話へのフロントからの送信と回答を、PC で許しているか（#794）
  dev_container_input: z.boolean(),
  // 会話の文に添えた画像を受け取れる版の nd ランタイムか
  input_images: z.boolean(),
  // 渡し始めた後の会話の文も取り消せる版の nd ランタイムか
  input_cancel: z.boolean(),
  // セッションのエディターからファイルの名前を変えられる版の nd ランタイムか
  editor_rename: z.boolean(),
  // PC で打つ診断 `nd-runtime diagnose` を持つ版の nd ランタイムか（docs/nd-factory/pc-diagnosis.md の「出す条件」）
  pc_diagnosis: z.boolean(),
  // nd ランタイムが、署名を検証できない応答を受けたと 7 日以内に報告した時刻。無ければ null
  response_unverified_at: at.nullable(),
  // nd ランタイムの更新（#700）。available_version は、この PC の版より新しい配っている版。無ければ null。
  // supported は、この PC の版がフロントの操作と自動の更新を受けられるか。auto は自動で更新するか。state は最後の更新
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
  // 最後のハートビートの値。nd ランタイムが同梱の Node.js へ移れていない理由（#2114）。移れていれば null
  node_switch_problem: nodeSwitchProblem.nullable(),
  // 最後のハートビートの値。起動の設定を利用者が自分で管理している PC の、設定の Node.js を替える先（#2202）。そうでないか、見分けない前の版では null
  own_service: machineOwnService.nullable(),
  // 形に合わず、依頼にできない質問と検証依頼（docs/nd-factory/detail/decisions.md の「形に合わない質問の知らせ」）。本文は持たない。無いか、知らせない前の版では空
  malformed_asks: z.array(malformedAsk),
  // 最後のハートビートの値。ターミナルパネルの、今動いているシェルの数と、nd ランタイムが起動してから終えた数・終え損ねた数。知らせない前の版では null
  terminals: machineTerminals.nullable(),
  // PC を休ませる・戻す（docs/nd-factory/pc-stop.md の「フロントと操作の形」）。supported は、この PC の版が休ませる・戻す指示を、quit_supported は終了する指示を受けられるか。
  // reported は PC から最後に届いた、止めた印の写し・止める途中の進み・届いた時刻で、休ませていなければ null。委任に見せないセッションの ID は除く。
  // wanted は PC がまだ受けていない指示で、無ければ null。force は今すぐ止める
  stop: z.strictObject({
    supported: z.boolean(),
    quit_supported: z.boolean(),
    // sessions_remaining は、mark の sessions を上限で切って載せなかった残りの数。切っていないときと、委任の AI には載せない（どのプロジェクトのものか分からないため）
    reported: z.strictObject({ mark: machineStopMark, progress: machineStopProgress.nullable(), received_at: at, sessions_remaining: z.int().min(1).optional() }).nullable(),
    wanted: z.strictObject({ kind: z.enum(["rest", "quit", "start"]), force: z.boolean(), at }).nullable(),
  }),
  // つながっている PC の切り離し（docs/nd-factory/detail/pc-stops.md の「つながっている PC の切り離しの受け渡し」）。supported は、この PC の版が受けられるか。
  // progress は進みで、切り離していなければ null。changes は最後に届いた変更の一覧で、まだ届いていなければ null。委任に見せないセッションの分は除く
  detach: z.strictObject({
    supported: z.boolean(),
    progress: machineDetach.omit({ removal_kind: true }).extend({ changes: detachChanges.nullable() }).nullable(),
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
  cloud_setup: true,
  handoff: true,
  session_move: true,
  secret_check: false,
  settings_backup: true,
  session_carry: true,
  quota_state: "none",
  stored_bytes_30d: 1_048_576,
  max_stored_bytes: 1_073_741_824,
  places: [{ container_id: "dev-1-a1b2c3", container_name: "dev-1", state: "running", last_seen_at: "2026-01-02T23:58:00.000Z", removed_at: null }],
  enabled_team_ids: null,
  containers: "ready",
  free_memory_bytes: 8_589_934_592,
  storage: {
    stage: "normal",
    reasons: [],
    kind: "docker_desktop_mac",
    free_bytes: 90_000_000_000,
    total_bytes: 1_000_000_000_000,
    forecast_seconds: null,
    // 見本の値は成果物に入らないよう、本番のコードが持つ名前（docker:Images など）を使わない
    top: [{ name: "outside", bytes: 85_000_000_000 }],
    measured_at: "2026-01-02T23:58:00.000Z",
  },
  reserve_missing: false,
  offline_reason: null,
  storage_alert: null,
  storage_silence: null,
  storage_unmeasured: false,
  container_concurrency: null,
  machine_concurrency: null,
  dev_container_input: false,
  input_images: true,
  input_cancel: true,
  editor_rename: true,
  pc_diagnosis: true,
  response_unverified_at: null,
  runtime_update: { available_version: null, supported: true, auto: true, state: null },
  node_switch_problem: null,
  own_service: null,
  malformed_asks: [],
  terminals: null,
  stop: { supported: true, quit_supported: true, reported: null, wanted: null },
  detach: { supported: false, progress: null },
  ...over,
});

const MACHINES: MachineRow[] = [
  // 見本の会話（dev-1）に送信と回答ができるよう、PC で許したマシンにする
  machine(1, { container_concurrency: 3, machine_concurrency: 12, dev_container_input: true }),
  machine(2, { storage: null, state: "offline", key_storage: "file", last_heartbeat_at: "2026-01-01T12:00:00.000Z", clock_skew_seconds: 3, collector_state: "not_used", places: [] }),
  machine(3, { state: "suspended", suspended_reason: "token_reused", last_heartbeat_at: "2026-01-01T08:00:00.000Z", paused: true }),
];

// 休ませ終えて戻す指示を待つ PC と、止めている途中で今すぐ止める指示を待つ PC
const STOP_MARK: z.infer<typeof machineStopMark> = { kind: "rest", generation: 1_767_398_280_000, stopped_at: "2026-01-02T23:58:00.000Z", from: "front", sessions: [`ses_${uuid(0xe301)}`], phase: "stopped", left: [] };
const RESTING = machine(5, {
  stop: { supported: true, quit_supported: true, reported: { mark: STOP_MARK, progress: null, received_at: "2026-01-02T23:59:00.000Z" }, wanted: { kind: "start", force: false, at: "2026-01-02T23:59:30.000Z" } },
});
const STOPPING = machine(6, {
  stop: {
    supported: true,
    quit_supported: true,
    reported: {
      mark: { ...STOP_MARK, phase: "stopping" },
      progress: { sessions: [{ session_id: `ses_${uuid(0xe301)}`, step: "push", git: "git push", commits: 2 }], failed: false },
      received_at: "2026-01-02T23:59:00.000Z",
    },
    wanted: { kind: "rest", force: true, at: "2026-01-02T23:59:30.000Z" },
  },
});

// 止め終えて、変更の一覧の答えを待っている PC
const DETACH_ID = uuid(0xe401);
const COUNTED = { changes: 2, commits: 1, stashes: 0, digest: "a".repeat(64) };
const DETACHING = machine(7, {
  stop: { supported: true, quit_supported: true, reported: { mark: STOP_MARK, progress: null, received_at: "2026-01-02T23:59:00.000Z" }, wanted: null },
  detach: {
    supported: true,
    progress: {
      detach_id: DETACH_ID,
      phase: "choosing",
      problem: null,
      at: "2026-01-02T23:59:00.000Z",
      changes: [{ change_id: "b".repeat(64), session_id: `ses_${uuid(0xe301)}`, repository: "acme/web", kind: "repo", path: "web", choices: ["push", "export", "discard"], unknown: false, ...COUNTED }],
    },
  },
});

// 登録で作るマシン（k 件目の成功の結果と、一覧の k 件目の見本が同じ ID を持つ）
const CREATED: MachineRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  machine(0x10 + k, { name: `acme-new-${k + 1}`, state: "pending", storage: null, last_heartbeat_at: null, key_storage: null, collector_state: null, runtime_version: null, clock_skew_seconds: null, places: [] }),
);

// 登録の入力欄。フィンガープリントは端末キーの公開鍵のもの（STD160 の jkt）。チームの ID を受けない
const CREATE_FIELDS = z.strictObject({ fingerprint: z.string().min(1).max(128), name: z.string().min(1).max(64) });

// 外す入力欄。外す理由の種類は必ず選ぶ（既定の値を持たない）。自由な文の理由は任意（machine-security.md の決定 170）
const DELETE_FIELDS = z.strictObject({ removal_kind: ownerRemovalKind, reason: optionalReason });

// つながっている PC の切り離し。start は止めて変更を数えさせ、answer は一覧の全部に選んだ答えと、確かめた数を渡す
const CONNECTED_DETACH = z.discriminatedUnion("step", [
  z.strictObject({ step: z.literal("start") }),
  z.strictObject({ step: z.literal("answer"), detach_id: uuidValue, answers: z.array(detachAnswer).max(DETACH_CHANGES_MAX) }),
]);

// 使用するチームを 1 つずつ変える。オフにするときは、動いているセッションを続ける（off_keep）か止める（off_stop）かを必ず選ぶ（既定の値を持たない）
const TEAM_FIELDS = z.strictObject({ use: z.enum(["on", "off_keep", "off_stop"]) });

// 同時実行の上限を変える。コンテナごとは必ず決める。マシン全体を空（null）にすると、メモリから決める既定に戻す
const CONCURRENCY_FIELDS = z.strictObject({
  container: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX),
  machine: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).nullable(),
});

// 更新を求める入力欄は無い。入れる版はサーバーが決める
const NO_FIELDS = z.strictObject({});
// 自動の更新を使うか
const AUTO_UPDATE_FIELDS = z.strictObject({ enabled: z.boolean() });
// 停止したときに、再開用のコピーを作るか
const SESSION_CARRY_FIELDS = z.strictObject({ enabled: z.boolean() });

// この PC の nd ランタイムの版が、休ませる・戻す・切り離す指示を受けられない
// 機能を知らせない版の PC
const RUNTIME_OUTDATED = { code: "runtime_outdated", status: 409, when: "always", ground: "wait" } as const;

export const MACHINE_OPERATIONS = [
  read("machines.list", ["F18"], {
    item: z.strictObject({ ...pageItem }),
    result: okList(machineRow),
    rowId: "machine_id",
    examples: {
      normal: [list(MACHINES)],
      edge: [list([machine(4, { name: "m".repeat(64), state: "pending", storage: null, last_heartbeat_at: null, key_storage: null, collector_state: null, runtime_version: null, clock_skew_seconds: null, places: [] })]), list([RESTING, STOPPING, DETACHING])],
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
      { code: "machine_limit_reached", when: "always", status: 409, ground: "capacity" },
      { code: "machine_key_retired", when: "always", status: 409, ground: "identity" },
    ],
    examples: {
      normal: CREATED.map((m, k) => ({
        ok: true,
        item: { machine_id: m.machine_id, token: `example-machine-token-${k + 1}`, register_command: `nd-runtime register --machine ${k + 1}` },
      })),
      edge: [],
    },
  }),
  // 外したマシンは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（フロントは確定の後に読み直す）
  human("machines.delete", ["F18"], "machines.list", { ...IDEMPOTENT, ...missionClosed("/me/machines?machine={machine_id}") }, {
    fields: DELETE_FIELDS,
    item: itemWith(DELETE_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
  // PC を切り離す。connected が無ければ、無くした・壊れた PC を、サーバーの側だけで切り離す（docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。オフラインの PC だけを受け、ほかは state_mismatch。
  // connected があれば、つながっている PC の切り離しを始めるか、選んだ答えを渡す。オンラインの PC だけを受け、オフラインの PC は machine_offline、切り離しを受けられない版の PC は runtime_outdated、
  // 答えが最後に届いた一覧の全部にそろわないか、確かめた数が違えば detach_changes_mismatch。登録は、PC が消す前に自分で解除するので、ここでは解除せず、secret_names は空にする
  // 登録の解除は machines.delete と同じ。secret_names は、その PC のセッションに渡したシークレットの名前（値は返さない）。登録を解除した後は読めないので、ここで返す
  humanDetach("machine_detaches.create", ["F18"], "machines.list", { ...IDEMPOTENT, ...missionClosed("/me/machines?machine={machine_id}") }, {
    fields: DELETE_FIELDS,
    item: itemWith(DELETE_FIELDS, { machine_id: idOf("mch"), connected: CONNECTED_DETACH.optional(), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), secret_names: z.array(secretName) })),
    reasons: [FEATURE_DISABLED, RUNTIME_OUTDATED, { code: "machine_offline", when: "always", status: 409, ground: "wait" }, { code: "detach_changes_mismatch", when: "always", status: 409, ground: "irreversible" }],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, secret_names: ["ACME_API_TOKEN"] } }], edge: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, secret_names: [] } }] },
  }),
  // 反映先を持たない。フロントは確定の後に読み直す
  humanTeams("machine_teams.update", ["F35"], "machines.list", {}, {
    fields: TEAM_FIELDS,
    item: itemWith(TEAM_FIELDS, { machine_id: idOf("mch"), team_id: idOf("team") }),
    sameTarget: ["machine_id", "team_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), enabled_team_ids: z.array(idOf("team")) })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, enabled_team_ids: [] } }], edge: [] },
  }),
  // 反映先を持たない。フロントは確定の後に読み直す。nd ランタイムは次のハートビートの応答で受け、動いているものを止めずに効かせる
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
    // 入れる新しい版が無ければ runtime_update_unavailable、この PC の版がフロントからの更新を受けられなければ runtime_outdated
    reasons: [{ code: "runtime_update_unavailable", when: "always", status: 409, ground: "wait" }, RUNTIME_OUTDATED],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, version: "0.2.2" } }], edge: [] },
  }),
  humanUpdate("machine_auto_update.update", ["F18"], "machines.list", {}, {
    fields: AUTO_UPDATE_FIELDS,
    item: itemWith(AUTO_UPDATE_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), enabled: z.boolean() })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, enabled: false } }], edge: [] },
  }),
  // 停止したときの再開用のコピーを、この PC で作るか（docs/nd-factory/session-move.md の「コピーを作る時」）。切ると、置いてあるこの PC のコピーも消す。
  // 反映先を持たない。フロントは確定の後に読み直す。フィーチャートグル session_move が Off の間は 404 feature_disabled で断る
  humanCarry("machine_session_carry.update", ["F18"], "machines.list", {}, {
    fields: SESSION_CARRY_FIELDS,
    item: itemWith(SESSION_CARRY_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), enabled: z.boolean() })),
    reasons: [FEATURE_DISABLED],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, enabled: false } }], edge: [] },
  }),
  // PC を休ませるか、nd-factory を終了する（docs/nd-factory/pc-stop.md）。kind を省けば休ませる。PC のすべてのセッションに当たるので、戻す操作とともに、セッションの停止・再開と同じく人に限る。force は今すぐ止める。指示をマシンの行に残し、PC がつながったときに渡す。PC の様子は machines.list の stop で読む。
  // 反映先を持たない。フロントは確定の後に読み直す
  humanStop("machine_stops.create", ["F18"], "machines.list", IDEMPOTENT, {
    item: z.strictObject({ machine_id: idOf("mch"), kind: z.enum(["rest", "quit"]).optional(), force: z.boolean(), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    reasons: [RUNTIME_OUTDATED],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
  // 休ませた PC を戻す。generation は、押したときに見えていた印の世代。休ませ終えていないか、最後に届いた写しの世代と違えば state_mismatch
  humanStop("machine_starts.create", ["F18"], "machines.list", IDEMPOTENT, {
    item: z.strictObject({ machine_id: idOf("mch"), generation: z.int().min(1), idempotency_key: uuidValue }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch") })),
    reasons: [RUNTIME_OUTDATED],
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id } }], edge: [] },
  }),
  // ストレージの通知を確認する（disk-space.md の「知らせ方」）。今の知らせと途絶えの知らせの両方に確認の時刻を書き、繰り返しを止める。
  // 段階が上がれば、確認の後でもまた知らせる。知らせが無ければ state_mismatch、確認してあれば今の値を返す
  writeStorage("machine_storage_alerts.acknowledge", ["F18"], "run", {}, {
    item: itemWith(NO_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), acknowledged_at: at })),
    examples: { normal: [{ ok: true, item: { machine_id: MACHINES[0]!.machine_id, acknowledged_at: "2026-01-02T00:05:00.000Z" } }], edge: [] },
  }),
] as const;
