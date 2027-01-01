import { z } from "zod";
import { MESSAGE_FEATURES } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { agentId, containerId, fileId, gapReason, heldInput, INPUT_IMAGES_MAX, inputAnswers, inputCause, inputFailure, inputHeld, inputImageFacts, inputOrigin, inputQuestionId, localInputState, localRole, localSessionStateShape, OPEN_QUESTIONS_MAX, questionId, sessionNumber, wrapperId } from "../rows/local.ts";
import { localSessionStatusView } from "../local-session-status.ts";
import { sessionCommands } from "../session-commands.ts";
import { restCount, sha256Hex, uuid as uuidValue } from "../rows/common.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { list, MACHINE, one, uuid } from "./samples.ts";

// F18・F27: 手元のマシンの配布物と、手元の会話の読み出し（#399）。
// 手元の会話を読めるのは持ち主の利用者と、範囲に自分の手元のマシンを選んだ委任だけ（machines.md の決定 218・I30）
const { read } = ownedBy("#399");
// F28: 手元の会話の問いへの答え（#400）と会話の文（#401）。作る・取り下げるのは持ち主本人のログインだけ（I31）
const { read: readInput, human } = ownedBy("#400");

// 範囲が空の委任が呼べる操作（core の認可と、モジュールが同じ並びを読む）
export const LOCAL_READ_OPERATIONS = ["machines.list", "local_sessions.list", "local_messages.list", "change_marks.get", "local_inputs.list"] as const;

// local_messages.list の 1 ページの上限（チャンクの数）
export const LOCAL_MESSAGES_PAGE_MAX = 50;

// change_marks.get の要素 1 つで指せる、開いているセッションの数
const MARKED_SESSIONS_MAX = 8;

// 変化の印の番号。中身に意味は無く、前と違うかだけを見る。まだ 1 度も進んでいなければ 0
const changeNumber = z.int().min(0);

// 変化の印（docs/nd-factory/detail/machines.md の「変化の印の読み出し」）。PC が受け取るものの番号 asks と、動いているセッションのチームの ID は返さない
const changeMarks = z.strictObject({
  machine_id: idOf("mch"),
  // 印がまだ無い PC は unmarked。番号は無く、フロントは今の間隔で読み直す
  state: z.enum(["marked", "unmarked"]),
  last_heartbeat_at: at.nullable(),
  // PC の番号と、オーガナイザーが捌く期限のうち最も早いもの。見せないセッションの動きが分かるので、委任での読み出しでは無い。unmarked でも無い。
  // 期限は、捌く期限のある依頼が無ければ null、印に期限の列がまだ無ければ無い
  numbers: z.strictObject({ machines: changeNumber, containers: changeNumber, status: changeNumber, queues: changeNumber, approvals: changeNumber }).optional(),
  next_triage_due_at: at.nullable().optional(),
  // 動いているセッションの会話の番号。委任には、見せてよいセッションの分だけを返す
  conversations: z.array(z.strictObject({ container_id: containerId, number: changeNumber })),
  // 受けた container_ids の順。無い ID・まだ変化の無いセッション・委任に見せないセッションは、どれも null で区別しない
  sessions: z.array(z.strictObject({ container_id: containerId, numbers: z.strictObject({ talk: changeNumber, usage: changeNumber, inputs: changeNumber, cards: changeNumber }).nullable() })).max(MARKED_SESSIONS_MAX),
});

// 置き場の表示。name は container.json の名前（無ければ null）
const place = z.strictObject({ name: z.string().min(1).max(64).nullable() });

const localSessionRow = z.strictObject({
  machine_id: idOf("mch"),
  container_id: containerId,
  place,
  // 置き場の状態。導き方はサーバーの詳細設計
  place_state: z.enum(["running", "stopped", "removed", "unknown"]),
  session_id: wrapperId,
  // サブエージェントの会話なら Claude Code のエージェントの ID、本体なら null
  agent_id: agentId.nullable(),
  // サブエージェントの会話の親（本体）の会話ログの ID と、親の会話の中の呼び出し（Agent の tool_use）の ID。本体なら null（決定 20）
  parent_file_id: fileId.nullable(),
  tool_use_id: z.string().min(1).max(128).nullable(),
  // 作業フォルダの名前
  name: z.string().max(128),
  role: localRole,
  started_at: at,
  last_chunk_at: at.nullable(),
  // 最後に受けた LocalSessionStatus（無ければ null。サブエージェントの会話は常に null）
  status: localSessionStatusView.nullable(),
  status_received_at: at.nullable(),
  // 今開いていて、フロントから答えられる問いの ID（サブエージェントの会話は常に空）
  open_questions: z.array(questionId).max(OPEN_QUESTIONS_MAX),
  // open_questions を上限で切って載せなかった残りの数。1 つの会話を指して読んだときの本体の会話だけが持ち、切っていないときと、数を送らない版の nd ランタイムの会話には無い
  open_questions_remaining: restCount,
  // 会話の状態と、マシンがそれを最後に確かめた時刻。分からなければ null（サブエージェントの会話は常に null）。
  // マシンとつながらない間は、最後に受けた値のまま変わらない
  state: z.strictObject(localSessionStateShape).nullable(),
  // この会話が続きを受けた、同じ置き場の前の会話の ID。続きでなければ null。前の会話の行は、保存の期限を過ぎて無いことがある
  continues: wrapperId.nullable(),
  // 会話の NDF のバージョン。最後のハートビートが載せた値で、載せなければ（前の版の nd ランタイム・サブエージェントの会話など）null
  ndf_version: z.string().min(1).max(32).nullable(),
  // 会話で使える命令（入力欄の命令の候補）。1 つの会話を指して読んだとき（container_id と session_id を渡したとき）の本体の会話だけが持ち、
  // ほかの読み方・サブエージェントの会話・一覧を送らない版の nd ランタイムの会話は null。null なら、フロントは候補を出さない
  commands: sessionCommands.nullable(),
  // commands の Skill を上限で切って載せなかった残りの数。切っていないときと、数を送らない版の nd ランタイムの会話には無い
  skills_remaining: restCount,
  // 1 つの会話を指して読んだとき、サブエージェントの会話を上限で切って返さなかった残りの数。返した先頭の行（ふつうは本体の会話）だけが持ち、切っていなければ無い
  subagents_remaining: restCount,
});
type LocalSessionRow = z.infer<typeof localSessionRow>;

const session = (over: Partial<LocalSessionRow>): LocalSessionRow => ({
  machine_id: MACHINE,
  container_id: "dev-1-a1b2c3",
  place: { name: "dev-1" },
  place_state: "running",
  session_id: "organizer-1",
  agent_id: null,
  parent_file_id: null,
  tool_use_id: null,
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: "2026-01-02T23:59:00.000Z",
  status: { schema: 1, updated_at: "2026-01-02T23:58:30.000Z", model: { id: "claude-sonnet-5-5", display_name: "Sonnet 5.5" }, context: { used_tokens: 85000, used_percentage: 42.5, window_size: 200000 } },
  status_received_at: "2026-01-02T23:58:40.000Z",
  open_questions: [],
  state: { kind: "waiting", at: "2026-01-02T23:59:30.000Z" },
  continues: null,
  ndf_version: "12.4.29",
  commands: null,
  ...over,
});

const QUESTION = `${"0123456789abcdef".repeat(2)}-1767398280000`;

const SESSIONS: LocalSessionRow[] = [
  session({
    open_questions: [QUESTION],
    state: { kind: "asking", at: "2026-01-02T23:59:30.000Z" },
    commands: { skills: [{ name: "ndf:release", description: "Release a merged change." }], builtins: [] },
  }),
  session({ container_id: "dev-2-d4e5f6", place: { name: "dev-2" }, session_id: "run-7", role: "conductor", name: "acme-run-7", status: null, status_received_at: null, state: { kind: "working", at: "2026-01-02T23:59:30.000Z", since: "2026-01-02T23:58:00.000Z" } }),
  session({ agent_id: "a1b2c3d4e5f6a7b8c", parent_file_id: "0123456789abcdef-0", tool_use_id: "toolu_01", name: "acme-sub", status: null, status_received_at: null, state: null }),
  session({ session_id: "organizer-2", name: "acme-old", status: null, status_received_at: null, state: { kind: "ended", at: "2026-01-02T20:00:00.000Z" } }),
];

// チャンクの 1 件。body は本文のバイト列の base64 で、欠落範囲のマーカーでは null
const localMessageRow = z.strictObject({
  seq: z.int().min(0),
  file_id: fileId,
  offset: z.int().min(0),
  length: z.int().min(1),
  read_at: at,
  gap: z.boolean(),
  // 欠落範囲のマーカーの理由。本文のあるチャンクでは null
  gap_reason: gapReason.nullable(),
  body: z.string().nullable(),
});
type LocalMessageRow = z.infer<typeof localMessageRow>;

const message = (n: number, over: Partial<LocalMessageRow>): LocalMessageRow => ({
  seq: 1_767_000_000_000 + n,
  file_id: "0123456789abcdef-0",
  offset: n * 4,
  length: 4,
  read_at: "2026-01-02T23:59:00.000Z",
  gap: false,
  gap_reason: null,
  body: "eyJ9",
  ...over,
});

const MESSAGES: LocalMessageRow[] = [message(0, {}), message(1, { gap: true, gap_reason: "paused", body: null })];

// local_sessions.list の入力。container_id と session_id は両方渡すか、どちらも渡さない（片方だけは落ちる。refinement は JSON Schema に出ないので、2 つの形の和で書く）
// state は置き場の状態での絞り込み。active は止まっていない置き場の会話（同じ置き場の前の会話を含む）、ended は止まったか消えた置き場の会話で、
// 分け方はフロントの一覧の停止中と同じ（セッションのコンテナがあればその状態、無ければマシンが届けた置き場の状態。削除したセッションは ended）。省くと両方を返す
const SESSIONS_FILTER = {
  machine_id: idOf("mch").optional(),
  state: z.enum(["active", "ended"]).optional(),
  limit: z.int().min(1).max(100).optional(),
  cursor: z.string().min(1).optional(),
};

// 会話を指す 3 つの項目
const SESSION_IDS = { machine_id: idOf("mch"), container_id: containerId, session_id: wrapperId };

// 手元の入力の 1 件。state は、渡す前・渡し始めた・渡した・渡せなかった（問いが閉じていた・会話が受け取れない）・取り下げた。
// failure は渡せなかった会話の文か答えにだけ付く。届いていないと確かか、届いたか確かめられないか。無ければ、確かめられないとみなす。
// cause は、failure が not_delivered のときの、何で止まったか。held は、渡す前の会話の文か答えを待たせている理由と次にすること。一時停止と PC の不在は、フロントがセッションとマシンの状態から出すので載せない（#3599）
// images は画像を添えた会話の文にだけ付く（中身は、渡した後に会話ログから読む）。interrupt は応答の停止にだけ付く。その state は、delivered が止めた、failed がもう終わっていた、withdrawn が時間内に PC で止められなかった
// origin は、人でなく nd-factory の仕組み（エージェント）が組んだ会話の文にだけ付く（#1085）
// message_id は、文の取り消しを兼ねた応答の停止にだけ付く、取り消す文の入力の ID
// from_short_id は、別のセッションから届いた文（origin が session_message）にだけ付く、送り元の短いセッション ID の番号
const sentImage = z.strictObject({ image_id: idOf("img"), type: inputImageFacts.type, bytes: inputImageFacts.bytes });
const localInput = z.strictObject({
  input_id: idOf("inp"),
  question_id: inputQuestionId,
  answers: inputAnswers,
  images: z.array(sentImage).max(INPUT_IMAGES_MAX).optional(),
  interrupt: z.literal(true).optional(),
  message_id: idOf("inp").optional(),
  origin: inputOrigin.optional(),
  from_short_id: sessionNumber.optional(),
  state: localInputState,
  failure: inputFailure.optional(),
  cause: inputCause.optional(),
  held: inputHeld.optional(),
  created_at: at,
});
type LocalInput = z.infer<typeof localInput>;

const input = (n: number, over: Partial<LocalInput>): LocalInput => ({
  input_id: `inp_${uuid(0xe300 + n)}`,
  question_id: QUESTION,
  answers: ["進める"],
  state: "pending",
  created_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

// answers が空でよいのは、画像だけの会話の文。images は会話の文にだけ付ける。どちらも外れたらハンドラーが 400 item_invalid で断る
// origin は、フロントの仕組みが組んだ会話の文（「会話に対処を頼む」）に付ける。人が打った文と答えには付けない。
// シークレットを渡した知らせ（secrets_given）は API だけが組むので、ここでは受けない。
// feature は、この文を送るのに使った機能。操作の記録に名前だけを残し、入力の行と会話には渡さない
const ANSWER_FIELDS = z.strictObject({ question_id: inputQuestionId, answers: inputAnswers, images: z.array(idOf("img")).max(INPUT_IMAGES_MAX).optional(), origin: inputOrigin.extract(["ask_conversation"]).optional(), feature: z.enum(MESSAGE_FEATURES).optional() });
// 送り先を求める画像。合計の上限は refinement が JSON Schema に出ないので、ハンドラーが見る
const IMAGE_FIELDS = z.strictObject({ images: z.array(z.strictObject(inputImageFacts)).min(1).max(INPUT_IMAGES_MAX) });
// 画像の送り先。url へ、fields を先に、画像を最後の file の欄に入れて、multipart/form-data の POST で送る
const imageTarget = z.strictObject({ image_id: idOf("img"), url: z.string().min(1), fields: z.array(z.strictObject({ name: z.string().min(1), value: z.string() })), expires_at: at });
// 開発コンテナの会話で持ち主が PC で許していないことと、画像を受け取れない版の nd ランタイム
const READONLY = { code: "local_readonly", status: 403, when: "always", ground: "identity", keepsAccess: true } as const;
const MACHINE_READ_ONLY = { code: "local_machine_read_only", status: 409, when: "always", ground: "wait" } as const;
const IMAGES_UNSUPPORTED = { code: "images_unsupported", status: 409, when: "always", ground: "wait" } as const;
const NO_FIELDS = z.strictObject({});

// 配布物の 1 件（nd ランタイムの配布物と、その SHA-256 と、API の端点）
const downloadRow = z.strictObject({
  url: z.string().min(1),
  sha256: sha256Hex,
  api_endpoint: z.string().min(1),
});

const MARKS: z.infer<typeof changeMarks> = {
  machine_id: MACHINE,
  state: "marked",
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  numbers: { machines: 3, containers: 5, status: 41, queues: 7, approvals: 2 },
  next_triage_due_at: null,
  conversations: [{ container_id: "dev-0", number: 12 }],
  sessions: [{ container_id: "dev-0", numbers: { talk: 88, usage: 40, inputs: 4, cards: 0 } }],
};

export const LOCAL_OPERATIONS = [
  // R14 の登録のダイアログが読む。値が無ければ空の一覧
  read("machine_downloads.list", ["F18"], {
    item: z.strictObject({}),
    result: okList(downloadRow),
    rowId: "url",
    examples: {
      normal: [list([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }])],
      edge: [list([])],
    },
  }),
  // container_id と session_id は両方渡すと、その手元の会話の本体とサブエージェントの会話だけを返す。渡さなければ本体だけを返す。
  // container_id だけを渡すと、その置き場の会話の本体だけを返す（変化の印で、動いているか・質問・名前の変わったセッションだけを読み直す）
  read("local_sessions.list", ["F27"], {
    item: z.union([
      z.strictObject({ ...SESSIONS_FILTER, container_id: containerId, session_id: wrapperId }),
      z.strictObject({ ...SESSIONS_FILTER, container_id: containerId.optional() }),
    ]),
    result: okList(localSessionRow),
    rowId: "session_id",
    examples: { normal: [list(SESSIONS)], edge: [list([])] },
  }),
  // newer（既定）はカーソルの次から新しい方へ、older はカーソルの前から古い方へ読む。どちらも 50 チャンクか本文の合計 4 MB の早い方で切り、古い順に並べて返す
  read("local_messages.list", ["F27"], {
    item: z.strictObject({
      machine_id: idOf("mch"),
      container_id: containerId,
      session_id: wrapperId,
      agent_id: agentId.optional(),
      direction: z.enum(["newer", "older"]).default("newer"),
      limit: z.int().min(1).max(LOCAL_MESSAGES_PAGE_MAX).optional(),
      cursor: z.string().min(1).optional(),
    }),
    result: okList(localMessageRow),
    examples: { normal: [list(MESSAGES)], edge: [list([])] },
  }),
  // 自分の PC 1 台の変化の印。container_ids は、開いているセッションのコンテナ。省くと PC の印を強整合で読むので、会話を開いて 2 秒ごとに読むページは、会話の無い PC にも空の並びを付ける。無い PC とほかの人の PC は、同じ 404 not_found
  read("change_marks.get", ["F27"], {
    item: z.strictObject({ machine_id: idOf("mch"), container_ids: z.array(containerId).max(MARKED_SESSIONS_MAX).optional() }),
    result: okItem(changeMarks),
    targetId: "machine_id",
    examples: { normal: [one(MARKS)], edge: [one({ machine_id: MACHINE, state: "unmarked", last_heartbeat_at: null, conversations: [], sessions: [] })] },
  }),
  // 会話 1 つに送った入力を、作った順に返す。作ってから 24 時間で消える。人が送った会話の文で渡せなかったものは、渡す期限の 7 日後まで残る
  readInput("local_inputs.list", ["F28"], {
    item: z.strictObject(SESSION_IDS),
    result: okList(localInput),
    rowId: "input_id",
    examples: { normal: [list([input(1, { state: "failed" }), input(2, {}), input(3, { question_id: null, answers: ["テストも足して"], held: heldInput("terminal_draft") }), input(4, { question_id: null, answers: ["見本: 止まっています"], origin: "ask_conversation" })])], edge: [list([])] },
  }),
  human("local_inputs.create", ["F28"], "local_inputs.list", { ...IDEMPOTENT, ...missionClosed("/m/{machine_id}/c/{container_id}/sessions/{session_id}", "per_item") }, {
    fields: ANSWER_FIELDS,
    item: itemWith(ANSWER_FIELDS, { ...SESSION_IDS, idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ input_id: idOf("inp") })),
    reasons: [
      READONLY,
      MACHINE_READ_ONLY,
      { code: "question_closed", status: 409, when: "always", ground: "corruption" },
      IMAGES_UNSUPPORTED,
      // 画像が置き場に無いか、求めたときと違うか、ほかの入力が使った
      { code: "image_mismatch", status: 409, when: "always", ground: "corruption" },
    ],
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => one({ input_id: input(0x10 + k, {}).input_id })), edge: [] },
  }),
  // 会話の文に添える画像の、期限付きの送り先を求める。期限を過ぎたら、新しい冪等キーで求め直す
  human("local_input_images.create", ["F28"], "local_inputs.list", IDEMPOTENT, {
    fields: IMAGE_FIELDS,
    item: itemWith(IMAGE_FIELDS, { ...SESSION_IDS, idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ images: z.array(imageTarget).min(1).max(INPUT_IMAGES_MAX) })),
    reasons: [READONLY, MACHINE_READ_ONLY, IMAGES_UNSUPPORTED],
    examples: { normal: [one({ images: [{ image_id: `img_${uuid(0xe400)}`, url: "https://example.com/input-images", fields: [{ name: "key", value: "example" }], expires_at: "2026-01-03T00:05:00.000Z" }] })], edge: [] },
  }),
  // 渡す前の答えと文を取り下げる。渡せなかった会話の文は、フロントから消す
  human("local_inputs.withdraw", ["F28"], "local_inputs.list", {}, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, { machine_id: idOf("mch"), input_id: idOf("inp") }),
    sameTarget: ["input_id"],
    result: okItem(z.strictObject({ input_id: idOf("inp") })),
    reasons: [
      { code: "already_delivered", status: 409, when: "always", ground: "irreversible" },
      { code: "input_closed", status: 409, when: "always", ground: "corruption" },
    ],
    examples: { normal: [one({ input_id: input(2, {}).input_id })], edge: [] },
  }),
  // 今の応答を止める（端末の Esc と同じ）。裏の作業は止めない。止められるのは、フロントから始めたセッションのコンテナの会話だけ。
  // message_id を添えると、その文がまだ会話に渡っていなければ文だけを取り消し、渡っていれば、その文を読んだ応答を止める。渡す前の文なら、その場で取り下げてその文の ID を返す
  human("local_inputs.interrupt", ["F28"], "local_inputs.list", IDEMPOTENT, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, { ...SESSION_IDS, container_id: idOf("ses"), message_id: idOf("inp").optional(), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ input_id: idOf("inp") })),
    reasons: [
      READONLY,
      // 渡し始めた後の取り消しを受け取れない版の nd ランタイムか、取り下げる間に渡し始めた
      { code: "already_delivered", status: 409, when: "always", ground: "irreversible" },
      { code: "input_closed", status: 409, when: "always", ground: "corruption" },
    ],
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => one({ input_id: input(0x20 + k, {}).input_id })), edge: [] },
  }),
] as const;
