// nd ランタイムのログの行の対応表（docs/nd-factory/runtime-log-reading.md の「ログの種類と、だれに出すか」）。
// 行の名前ごとに、種類・出す範囲・出す項目を持つ。ログを書く関数の型（apps/nd-runtime/src/logs.ts）もここから作り、
// 表に無い名前と項目は型の検査が落とす。セッションの中へログを出す側は、この表が許した行と項目だけを出す

// 種類。connection はサーバーへの要求、wake は起こす合図、update は版の入れ替え、service は nd ランタイムの起動・停止、
// storage は PC 本体の空き、session はセッションの開始・停止・受け渡し、front はフロントとの食い違いの照らし
export const RUNTIME_LOG_KINDS = ["connection", "wake", "update", "service", "storage", "session", "front"] as const;
type RuntimeLogKind = (typeof RUNTIME_LOG_KINDS)[number];

export type RuntimeLogLine = {
  readonly kind: RuntimeLogKind;
  // 出す範囲。
  // - all: 全体。セッションにもプロジェクトにも結び付かない行で、だれにでも出す
  // - session: 行の session_id が、読むコンテナ（セッション）の ID と同じときだけ出す。無い行と空の行は出さない
  // - request: 要求の種類（項目 kind）で分ける。RUNTIME_LOG_PC_REQUESTS にあれば all、無ければ session と同じに扱う
  // - none: 出さない。どのセッションの行か分からない行と、ほかのセッションの数が入る行。迷う行もここに置く
  readonly scope: "all" | "session" | "request" | "none";
  // 出す項目
  readonly shown?: readonly string[];
  // 書くが、出さない項目（PC を特定できる値など）。none の行の項目はすべてここに置く
  readonly hidden?: readonly string[];
  // session の行のうち、セッションの分からないときも書く行。session_id を省ける
  readonly sessionOptional?: true;
};

// PC 全体で 1 本の要求の種類。特定のセッションの分を運ぶ要求・結果を返す要求・迷う要求は入れない
export const RUNTIME_LOG_PC_REQUESTS = [
  "connect",
  "heartbeat",
  "inputs",
  "answers",
  "session_instructions",
  "auth_logins",
  "cloud_setups",
  "secret_scans",
  "secret_checks",
  "secret_transfers",
  "setting_changes",
  "settings_backup",
  "runtime_update",
  "receiving_key",
] as const;

// session_id は、いつもコンテナ（セッション）の ID である。開発コンテナの行にはそのコンテナの ID を入れるので、どのセッションにも一致しない。
// 中の Claude Code の会話の ID は conversation_id に書く
export const RUNTIME_LOG_LINES = {
  // ---- サーバーへの要求 ----
  // status は状態コード、api_reason は API が返した理由の名前、signed は応答に API の署名があったか、since は失敗が始まった時刻、failures は続いた回数
  send_failed: { kind: "connection", scope: "request", shown: ["kind", "session_id", "reason", "status", "api_reason", "signed", "since", "failures"] },
  // 失敗が続いた後に通った。lasted_ms は失敗が続いた長さ
  send_recovered: { kind: "connection", scope: "request", shown: ["kind", "session_id", "since", "lasted_ms", "failures"] },
  // 会話の送っていない分が残ったまま、長く送れなかった。reason は待ちの一番長かった理由（backoff・limited・paused・queued・other）、
  // since は始まった時刻、lasted_ms はここまでの長さ、ended は送れて終わったか（偽なら続いている）
  chunks_held: { kind: "connection", scope: "session", shown: ["session_id", "reason", "since", "lasted_ms", "ended"] },
  limited: { kind: "connection", scope: "all", shown: ["reason", "retry_after"] },
  clock_skew_waiting: { kind: "connection", scope: "all" },
  stopped: { kind: "connection", scope: "all", shown: ["reason", "status"] },
  // キーの保存先と、署名の失敗の詳しい文は出さない
  run_error: { kind: "connection", scope: "all", shown: ["reason"], hidden: ["key_storage", "detail"] },
  goodbye_not_sent: { kind: "connection", scope: "all", shown: ["reason"] },
  // 会話の送信の要求で、複数のセッションの分を運ぶ
  request_invalid: { kind: "connection", scope: "none", hidden: ["reason"] },
  response_invalid: { kind: "connection", scope: "none", hidden: ["reason"] },

  // ---- 起こす合図 ----
  wake_connected: { kind: "wake", scope: "all", shown: ["reconnect"] },
  // error は回線の誤りの名前、close_code は WebSocket の終了の番号
  wake_closed: { kind: "wake", scope: "all", shown: ["reason", "status", "connected_ms", "error", "close_code"] },

  // ---- 版の入れ替え ----
  runtime_outdated: { kind: "update", scope: "all", shown: ["min_version"] },
  runtime_update_started: { kind: "update", scope: "all", shown: ["version"] },
  runtime_updated: { kind: "update", scope: "all", shown: ["version", "node"] },
  // refused は、署名の合う Release Manifest を受けなかった理由（release-receipts.ts の ReleaseRefusal）
  runtime_update_failed: { kind: "update", scope: "all", shown: ["version", "reason", "refused"] },
  runtime_rolled_back: { kind: "update", scope: "all", shown: ["from", "to", "reason", "node"] },
  // 新しい版が起動の途中で落ちた。step は落ちた段階、error は誤りの名前
  run_start_failed: { kind: "update", scope: "all", shown: ["version", "step", "error"] },
  node_switched: { kind: "update", scope: "all", shown: ["node", "service"] },
  node_switch_failed: { kind: "update", scope: "all", shown: ["node", "reason", "code"] },
  runtime_container_updated: { kind: "update", scope: "all", shown: ["version"] },
  runtime_container_not_updated: { kind: "update", scope: "all", shown: ["version", "reason"] },
  runtime_container_rolled_back: { kind: "update", scope: "all", shown: ["version"] },

  // ---- nd ランタイムの起動と停止 ----
  // last_alive_at は前に動いていた最後の時刻、previous_stopped は前の回が run_stopped を残して終わったか
  run_started: { kind: "service", scope: "all", shown: ["version", "last_alive_at", "previous_stopped"] },
  run_stopped: { kind: "service", scope: "all", shown: ["reason", "exit_code"] },
  clock_jumped: { kind: "service", scope: "all", shown: ["moved_ms"] },
  paused: { kind: "service", scope: "all" },
  resumed: { kind: "service", scope: "all" },
  pause_log_locked: { kind: "service", scope: "all" },
  pause_log_unreadable: { kind: "service", scope: "all" },
  pc_stop_failed: { kind: "service", scope: "all", shown: ["kind"] },
  // フロントからの切り離しで、一覧を作れないか、途中で失敗した
  detach_failed: { kind: "service", scope: "all", shown: ["reason"] },
  // 選んだとおりに残せなかった。choice は残し方
  detach_save_failed: { kind: "service", scope: "session", shown: ["session_id", "choice"] },
  power_watch_unavailable: { kind: "service", scope: "all", shown: ["command"] },
  status_write_failed: { kind: "service", scope: "all", shown: ["reason"] },
  collector_unavailable: { kind: "service", scope: "all", shown: ["reason"] },
  runtime_container_opened: { kind: "service", scope: "all", shown: ["version"] },
  runtime_container_failed: { kind: "service", scope: "all", shown: ["reason"] },
  runtime_container_stopped: { kind: "service", scope: "all", shown: ["reason"] },
  runtime_container_not_ready: { kind: "service", scope: "all", shown: ["reason"] },
  // どのセッションのための仕事か分からない
  runtime_container_refused: { kind: "service", scope: "none", hidden: ["operation"] },
  // reason は refused（断られた）・wrong_shape（結果の形が違う）・timed_out・closed（通り道が切れた）。fields は形の合わなかった項目の名前で、値は書かない
  runtime_container_job_failed: { kind: "service", scope: "none", hidden: ["job", "reason", "fields"] },
  // プロジェクトのリポジトリや、会話を動かす PC の持ち主のログインに結び付く
  ndf_auth_problem: { kind: "service", scope: "none", hidden: ["reason"] },
  // 会話を動かす PC の持ち主の、クラウドのログインに結び付く
  cloud_setup_problem: { kind: "service", scope: "none", hidden: ["reason"] },
  ndf_settings_not_read: { kind: "service", scope: "none", hidden: ["reason"] },
  ndf_settings_not_written: { kind: "service", scope: "none", hidden: ["reason"] },
  settings_backup_written: { kind: "service", scope: "none", hidden: ["state"] },
  settings_backup_not_written: { kind: "service", scope: "none", hidden: ["reason"] },
  // 開発コンテナは、どのセッションのものでもない
  dev_container_problem: { kind: "service", scope: "none", hidden: ["reason"] },
  dev_containers_not_read: { kind: "service", scope: "none", hidden: ["reason"] },

  // ---- PC 本体の空き ----
  // last_measured_at は最後に測れた時刻、step は止まっている段階
  storage_unmeasured: { kind: "storage", scope: "all", shown: ["kind", "reason", "last_measured_at", "step"] },
  // gap_ms は途切れた長さ
  storage_measured: { kind: "storage", scope: "all", shown: ["gap_ms"] },
  storage_stage_changed: { kind: "storage", scope: "all", shown: ["from", "to", "reasons", "free_bytes", "kind"] },
  storage_docker_disk_missing: { kind: "storage", scope: "all" },
  storage_local_env_unreadable: { kind: "storage", scope: "all", shown: ["reason"] },
  storage_history_written: { kind: "storage", scope: "all" },
  storage_history_write_failed: { kind: "storage", scope: "all", shown: ["reason"] },
  storage_os_notice: { kind: "storage", scope: "all", shown: ["notice", "result"] },
  storage_docker_restart_waiting: { kind: "storage", scope: "all", shown: ["attempt"] },
  storage_reserve_phase: { kind: "storage", scope: "all", shown: ["phase", "desktop", "full", "free_bytes", "tries"] },
  storage_reserve_not_created: { kind: "storage", scope: "all", shown: ["result"] },
  storage_reserve_short: { kind: "storage", scope: "all", shown: ["short_bytes", "free_bytes"] },
  storage_reserve_released: { kind: "storage", scope: "all", shown: ["free_bytes"] },
  storage_reserve_missing: { kind: "storage", scope: "all" },
  storage_reserve_failed: { kind: "storage", scope: "all", shown: ["reason"] },
  storage_cleaned: { kind: "storage", scope: "session", shown: ["session_id", "test_containers"] },
  storage_cleanup_failed: { kind: "storage", scope: "session", sessionOptional: true, shown: ["session_id", "target"] },
  // 片付けの判断。session_id が空の行は、どのセッションのものでもない
  storage_decision: { kind: "storage", scope: "session", shown: ["session_id", "by", "kind", "operation", "outcome"] },
  storage_decision_not_recorded: { kind: "storage", scope: "none", hidden: ["operation"] },
  storage_judge_unavailable: { kind: "storage", scope: "none", hidden: ["reason"] },
  storage_asks_failed: { kind: "storage", scope: "none", hidden: ["target"] },
  // ほかのセッションの数が入る
  storage_sessions_resume_asked: { kind: "storage", scope: "none", hidden: ["count"] },
  host_disk_not_delivered: { kind: "storage", scope: "none", hidden: ["containers", "reason"] },

  // ---- セッション ----
  // text は手順の出力の末尾で、渡した値を伏せたもの
  session_start_trouble: { kind: "session", scope: "session", shown: ["session_id", "step", "problem", "text", "relaunched"] },
  // 止める・削除・続きを流す指示の失敗。instruction は指示の種類で、ほかの項目は session_start_trouble と同じ
  session_instruction_failed: { kind: "session", scope: "session", shown: ["session_id", "instruction", "step", "problem", "text", "relaunched"] },
  // 止める指示の進み（server-diagnosis.md の「時刻で並べて追う」）。phase は、指示を受けた（received）か、コンテナを止めた（stopped）
  session_stop_progress: { kind: "session", scope: "session", shown: ["session_id", "phase"] },
  // exit_code は失敗したコマンドの終了コード。running_major と current_major は、動いている中継と今入っている NDF のメジャーバージョン（session_butler_version_mixed だけ）
  session_container_problem: { kind: "session", scope: "session", sessionOptional: true, shown: ["session_id", "reason", "exit_code", "running_major", "current_major"] },
  session_out_of_memory: { kind: "session", scope: "session", shown: ["session_id", "killed", "total"] },
  session_tmp_not_cleared: { kind: "session", scope: "session", shown: ["session_id", "left", "kilobytes"] },
  session_checked: { kind: "session", scope: "session", shown: ["session_id", "broken", "runs"] },
  session_check_failed: { kind: "session", scope: "session", shown: ["session_id"] },
  session_not_read: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "reason"] },
  session_state_unchecked: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "reason"] },
  session_queue_not_read: { kind: "session", scope: "session", shown: ["session_id", "reason"] },
  session_handoff_too_large: { kind: "session", scope: "session", shown: ["session_id", "count"] },
  session_message_sent: { kind: "session", scope: "session", shown: ["session_id", "result", "reason"] },
  session_carry_sent: { kind: "session", scope: "session", shown: ["session_id", "part", "bytes", "omitted"] },
  session_carry_failed: { kind: "session", scope: "session", shown: ["session_id", "reason"] },
  session_carry_peer_rejected: { kind: "session", scope: "session", shown: ["session_id", "reason"] },
  session_carry_received: { kind: "session", scope: "session", shown: ["session_id", "part", "bytes", "omitted", "kept", "runs"] },
  session_carry_not_received: { kind: "session", scope: "session", shown: ["session_id", "part", "reason"] },
  conversation_woken: { kind: "session", scope: "session", shown: ["session_id", "conversation_id"] },
  conversation_wake_held: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "reason"] },
  message_not_landed: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "origin"] },
  message_not_delivered: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "origin", "reason"] },
  message_not_placed: { kind: "session", scope: "session", shown: ["session_id", "conversation_id"] },
  message_image_not_placed: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "reason"] },
  answer_not_placed: { kind: "session", scope: "session", shown: ["session_id", "conversation_id"] },
  response_not_interrupted: { kind: "session", scope: "session", shown: ["session_id", "conversation_id"] },
  command_not_typed: { kind: "session", scope: "session", shown: ["session_id", "conversation_id", "reason"] },
  acceptance_tests_dropped: { kind: "session", scope: "session", shown: ["session_id", "count"] },
  browser_connection_asked: { kind: "session", scope: "session", shown: ["session_id", "result"] },
  // nd-app の操作。op は操作の名前、result は status・removed か、断った理由の種類
  local_env_asked: { kind: "session", scope: "session", shown: ["session_id", "op", "result"] },
  // どのセッションの検証環境か分からない
  local_env_stopped: { kind: "session", scope: "none", hidden: ["reason"] },
  // 上限と期限による片付け。removed は消したイメージ・ボリューム・ビルドキャッシュの記録の数、failed は消せなかった種類の数
  local_env_cleaned: { kind: "storage", scope: "none", hidden: ["removed", "failed"] },
  // 頼まれた Tailscale の serve を張れなかった
  local_env_serve_refused: { kind: "session", scope: "none", hidden: ["reason"] },
  local_env_failed: { kind: "session", scope: "none", hidden: ["step", "reason"] },
  feature_usage_read: { kind: "session", scope: "session", shown: ["session_id", "result"] },
  // nd-diagnose でログか状態を読んだ。command は logs か status。読んだ中身は書かない
  diagnosis_read: { kind: "session", scope: "session", shown: ["session_id", "command", "kinds", "since", "until"] },
  // nd-diagnose session で、ほかのセッションを読んだ。reader_id は読んだ側、target_id は読まれた側（読めない相手なら空）、outcome は read・started・not_found。
  // 表示の文・種類の名前・最後の失敗の出力は書かない。2 つのセッションの ID が入るので、どのセッションにも出さない
  session_screen_read: { kind: "session", scope: "none", hidden: ["reader_id", "target_id", "outcome"] },
  context_extension_not_given: { kind: "session", scope: "session", shown: ["session_id"] },
  mission_token_not_removed: { kind: "session", scope: "session", shown: ["session_id"] },
  connector_proof_not_removed: { kind: "session", scope: "session", shown: ["session_id"] },
  // ほかのセッションの数が入る
  containers_swept: { kind: "session", scope: "none", hidden: ["count"] },
  sessions_stopped_for_os: { kind: "session", scope: "none", hidden: ["count", "left"] },
  sessions_not_stopped_for_os: { kind: "session", scope: "none" },
  secret_checks_started: { kind: "session", scope: "none", hidden: ["checks"] },
  // どのセッションの行か分からない
  session_project_dockerfile: { kind: "session", scope: "none", hidden: ["repository", "commit", "digest"] },
  session_ndf_not_read: { kind: "session", scope: "none", hidden: ["reason"] },
  queue_concurrency_not_set: { kind: "session", scope: "none", hidden: ["reason"] },
  sub_problems_not_told: { kind: "session", scope: "none", hidden: [] },
  approval_triages_not_read: { kind: "session", scope: "none", hidden: ["reason"] },
  approval_triages_not_written: { kind: "session", scope: "none", hidden: ["reason"] },
  approval_answer_not_done: { kind: "session", scope: "none", hidden: ["reason"] },
  approval_rejected: { kind: "session", scope: "none", hidden: ["step", "status", "reason"] },
  settings_planned: { kind: "session", scope: "none", hidden: ["kinds", "result"] },
  secret_planned: { kind: "session", scope: "none", hidden: ["action", "candidates", "entries", "result"] },
  secret_scanned: { kind: "session", scope: "none", hidden: ["scans", "candidates"] },
  secret_transferred: { kind: "session", scope: "none", hidden: ["entries", "unread", "result"] },
  held_value_not_removed: { kind: "session", scope: "none" },
  terminal_opened: { kind: "session", scope: "none" },
  terminal_open_failed: { kind: "session", scope: "none", hidden: ["reason"] },
  terminal_resize_failed: { kind: "session", scope: "none" },
  terminal_ended: { kind: "session", scope: "none", hidden: ["reason"] },
  terminal_end_failed: { kind: "session", scope: "none", hidden: ["reason"] },
  editor_files_failed: { kind: "session", scope: "none", hidden: ["reason"] },
  editor_linked: { kind: "session", scope: "none" },
  editor_unlinked: { kind: "session", scope: "none" },
  editor_refused: { kind: "session", scope: "none", hidden: ["status"] },
  editor_relay_error: { kind: "session", scope: "none", hidden: ["reason"] },
  browser_linked: { kind: "session", scope: "none" },
  browser_unlinked: { kind: "session", scope: "none" },
  browser_refused: { kind: "session", scope: "none", hidden: ["status"] },
  browser_relay_error: { kind: "session", scope: "none", hidden: ["reason"] },
  machine_status_linked: { kind: "service", scope: "none" },
  machine_status_unlinked: { kind: "service", scope: "none" },
  machine_status_refused: { kind: "service", scope: "none", hidden: ["status"] },
  machine_status_relay_error: { kind: "service", scope: "none", hidden: ["reason"] },
  // 「ステータス」パネルの値の一部を測れなくなった。part は測れなかった欄（頼みを読めなければ request）、session_id は役ごとの数（roles）かコンテナの中の大きさ（workspace）を測れなかったセッション
  machine_status_unmeasured: { kind: "session", scope: "session", shown: ["session_id", "part", "reason"], sessionOptional: true },
  browser_port_failed: { kind: "session", scope: "none", hidden: ["reason"] },
  // 断られたことの、出した側の会話への知らせ
  refusal_marks_unreadable: { kind: "session", scope: "none" },
  refusal_unreadable: { kind: "session", scope: "session", shown: ["session_id"] },
  // 束で送った要求のうち、API が形の誤りで断った 1 件。特定のセッションの分でなければ、session_id は無い
  item_refused: { kind: "session", scope: "session", shown: ["session_id", "operation", "reason"], sessionOptional: true },
  refusal_undelivered: { kind: "session", scope: "session", shown: ["session_id"] },

  // ---- フロントとの食い違いの照らし ----
  // 1 行が API の返した記録 1 つ。target は対象の種類、reason は理由の種類、found・fixed・asked・noticed は見つけた・直した・頼んだ・知らせた数、lasted_ms は続いた長さ。
  // 題・名前・文・依頼を指す値は書かない
  front_checked: { kind: "front", scope: "session", shown: ["session_id", "target", "reason", "found", "fixed", "asked", "noticed", "lasted_ms"] },
  // 残した記録の ID を読めなかった。セッションごとの記録でないので、種類 front に混ぜない
  front_records_unreadable: { kind: "service", scope: "none" },
} as const satisfies Record<string, RuntimeLogLine>;

type Lines = typeof RUNTIME_LOG_LINES;
export type RuntimeLogName = keyof Lines;

type FieldValue = string | number | boolean | null | readonly string[];
type FieldNames<L, K extends "shown" | "hidden"> = L extends { readonly [P in K]: readonly (infer F extends string)[] } ? F : never;
// session の行は、セッションの分からないときも書く行を除いて、session_id が要る
type RequiredField<L> = L extends { readonly sessionOptional: true } ? never : L extends { readonly scope: "session" } ? "session_id" : never;

// 行に書ける項目。表に無い項目は書けない
export type RuntimeLogFields<N extends RuntimeLogName> = { readonly [F in RequiredField<Lines[N]>]: string } & {
  readonly [F in Exclude<FieldNames<Lines[N], "shown"> | FieldNames<Lines[N], "hidden">, RequiredField<Lines[N]>>]?: FieldValue;
};
