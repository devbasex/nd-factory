import { z } from "zod";
import { idOf } from "../ids.ts";
import { place, uuid as uuidValue } from "../rows/common.ts";
import { AFTER_ROWS, type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem } from "./paging.ts";
import { APPROVAL_A, byProject, list, ORG_ACTIVE, PROJECT_A, PROJECT_B, QUESTION_A, SPRINT_A, uuid } from "./samples.ts";

// F24・F25: オーガナイザーと会話、オーガナイザーのランナー・手元のマシン向けの HTTP のルート（受け持つ子 #10）。専用の委任だけが呼べる issue_requests.create の制限（I24）の印は、
// #10 が操作を中身ごと作るときに足す（docs/nd-factory/detail/contracts.md の「これから作るもの」）。
// 画面 R2・R15 が読み書きする操作の最初の形は #28 が書く
const { read, write, human, self } = ownedBy("#10");

// ---- 形 ----

// オーガナイザーの状態と、stopped の理由のコード（docs/nd-factory/detail/organizer.md の「状態」）
const organizerState = z.enum(["active", "paused", "stopped", "ended"]);
const stopReason = z.enum([
  "delegation_ended",
  "creator_lost_access",
  "project_transferred",
  "usage_limit",
  "organizer_limit",
  "start_failed",
  "machine_offline",
]);

// オーガナイザーの行。docs/nd-factory/detail/organizer.md の状態と理由に、一覧の行の中身（画面の「オーガナイザー（一覧と会話）」）の
// 最後の項目の要約と時刻・承認待ちの数・終わった時刻を足す
const organizerRow = z.strictObject({
  organizer_id: idOf("org"),
  project_id: idOf("prj"),
  title: z.string().min(1).max(200),
  state: organizerState,
  stop_reason: stopReason.nullable(),
  // 立てた人の利用者の ID。送る・取り下げる・終える・再開するを出すかを画面が照らす
  created_by: idOf("usr"),
  // 実行の場所。立てた時（再開した時）のチームの既定を写した記録で、チームの設定を変えても書き換えない（docs/nd-factory/detail/users-and-teams.md の「チームの設定」）。
  // 会話の見出しが出す（画面の「オーガナイザー（一覧と会話）」）
  place,
  // 処理中の項目。値があれば「応答中」、active で空なら「入力待ち」
  inflight_message_id: idOf("msg").nullable(),
  waiting_count: z.int().min(0),
  last_message: z.strictObject({ summary: z.string().max(200), at }).nullable(),
  // stopped になった時刻（承認待ちの一覧の「止まった時刻」）と、終わった時刻
  stopped_at: at.nullable(),
  ended_at: at.nullable(),
  version,
});
type OrganizerRow = z.infer<typeof organizerRow>;

// 会話の項目の種類（docs/nd-factory/detail/organizer.md の「会話」）。人の項目は指示・質問・起票の依頼
const humanKind = z.enum(["instruction", "question", "issue_request"]);
const messageKind = z.enum([
  ...humanKind.options,
  "withdrawal",
  "answer",
  "phase_report",
  "lane_event",
  "approval_waiting",
  "question_waiting",
  "organizer_state",
]);

// 人の項目の本文の上限（docs/nd-factory/detail/organizer.md の「会話」）
const BODY_MAX = 8000;

const messageRow = z.strictObject({
  message_id: idOf("msg"),
  organizer_id: idOf("org"),
  project_id: idOf("prj"),
  kind: messageKind,
  // 人の項目とオーガナイザーの答えは Markdown。承認待ち・問いは題、フェーズの報告とレーンの動きは 1 行の要約
  body: z.string().max(BODY_MAX).nullable(),
  // 送った主体の名前（委任ならクライアントの名前）。オーガナイザーのモジュールの項目は空
  author_name: z.string().min(1).max(100).nullable(),
  created_at: at,
  // 人の項目をオーガナイザーへ渡した時刻と、取り下げた時刻。どちらも空なら渡す前（「キャッシュ中」）
  delivered_at: at.nullable(),
  withdrawn_at: at.nullable(),
  // 承認待ちと問いの項目の、答えが確定した時刻。値があれば「答えた」を出す（docs/nd-factory/detail/organizer.md の「会話」）。
  // 答えを新しい項目としてどう記録するかは #10 が持ち、読み出しは元の項目にまとめて返す
  answered_at: at.nullable(),
  // 取り下げの項目が指す元の項目
  withdraws: idOf("msg").nullable(),
  // フェーズの報告・レーンの動きのスプリント、承認待ちの依頼、問い
  sprint_id: idOf("spr").nullable(),
  approval_id: idOf("apr").nullable(),
  question_id: idOf("qst").nullable(),
  // オーガナイザーの状態の項目の、移った先の状態と止まった理由
  state_change: z.enum(["paused", "stopped", "resumed", "ended"]).nullable(),
  stop_reason: stopReason.nullable(),
});
type MessageRow = z.infer<typeof messageRow>;

// 送る項目の入力欄。種類と本文
const MESSAGE_FIELDS = z.strictObject({ kind: humanKind, body: z.string().min(1).max(BODY_MAX) });
// 立てる入力欄。プロジェクトと題
const CREATE_FIELDS = z.strictObject({ project_id: idOf("prj"), title: z.string().min(1).max(200) });
// 取り下げの入力欄。理由は任意（docs/nd-factory/detail/api.md の「承認する以外の答えの理由」）
const WITHDRAW_FIELDS = z.strictObject({ reason: z.string().min(1).max(2000).optional() });

// 終えるの入力欄。理由は任意（docs/nd-factory/detail/api.md の「承認する以外の答えの理由」）
const CLOSE_FIELDS = WITHDRAW_FIELDS;
// 終える・再開するのアイテム。読んだ時のバージョンを条件に書く（docs/nd-factory/detail/organizer.md の「状態」）
const STATE_ITEM = { organizer_id: idOf("org"), version, idempotency_key: uuidValue };
// 終える・再開するの結果。移った先の状態とバージョン
const STATE_RESULT = okItem(z.strictObject({ organizer_id: idOf("org"), state: organizerState, version }));

// 送る・取り下げる・終える・再開するを、立てた人でない主体が呼んだときの理由（docs/nd-factory/detail/organizer.md の「呼べる主体」）。
// プロジェクトは読めたままなので、権限の喪失を示さない印を付ける
const OWNER_ONLY = { code: "organizer_owner_only", status: 403, when: "always", keepsAccess: true } as const;

// ---- 見本 ----

/** ダミーのサインインした利用者の ID。見本のオーガナイザーの多くはこの利用者が立てた（ダミーのクライアントの利用者の読み出しと同じ値） */
export const SAMPLE_SELF_ID = `usr_${uuid(0xb001)}`;
const OTHER_USER = `usr_${uuid(0xb002)}`;

const organizer = (n: number, over: Partial<OrganizerRow>): OrganizerRow => ({
  organizer_id: `org_${uuid(0xc000 + n)}`,
  project_id: PROJECT_A,
  title: `acme-web の作業 ${n}`,
  state: "active",
  stop_reason: null,
  created_by: SAMPLE_SELF_ID,
  place: "hosted",
  inflight_message_id: null,
  waiting_count: 0,
  last_message: { summary: "作り物の項目の要約", at: "2026-01-02T02:00:00.000Z" },
  stopped_at: null,
  ended_at: null,
  version: 1,
  ...over,
});

// 一覧の見本。止まったもの・動いているもの（応答中・入力待ち・休止中・立てた人でない）・終わったもの（7 日以内と、それより前）。
// 並びは API の返す順のままにせず、画面が区画ごとに並べ直すことを確かめられるよう混ぜる
const ORGANIZERS: OrganizerRow[] = [
  organizer(1, { title: "ログイン画面の課題を進める", inflight_message_id: `msg_${uuid(0xe008)}`, waiting_count: 1, last_message: { summary: "設計の承認を待っています", at: "2026-01-02T02:50:00.000Z" } }),
  organizer(2, { title: "請求の画面を直す", project_id: PROJECT_B, state: "paused", place: "machine", last_message: { summary: "入力を待つ間に休止しました", at: "2026-01-02T01:00:00.000Z" } }),
  organizer(3, { title: "検索の速さを上げる", state: "stopped", stop_reason: "usage_limit", stopped_at: "2026-01-01T22:00:00.000Z", last_message: { summary: "使える量の上限で止まりました", at: "2026-01-01T22:00:00.000Z" } }),
  organizer(4, { title: "通知の文言をそろえる", state: "ended", ended_at: "2025-12-31T03:04:05.000Z", last_message: null }),
  organizer(5, { title: "古いレーンを片づける", state: "ended", ended_at: "2025-12-20T03:04:05.000Z", last_message: null }),
  organizer(6, { title: "API の型を見直す", created_by: OTHER_USER, last_message: { summary: "作り物の答え", at: "2026-01-02T02:30:00.000Z" } }),
];

// 立てる書き込みが作るオーガナイザー（k 件目の成功の結果と、一覧・1 件の読み出しの k 件目の見本が同じ ID を持つ）
const CREATED_ORGANIZERS: OrganizerRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  organizer(0x10 + k, { title: `作り物のオーガナイザー ${k + 1}`, last_message: null }),
);

const message = (n: number, over: Partial<MessageRow>): MessageRow => ({
  message_id: `msg_${uuid(0xe000 + n)}`,
  organizer_id: ORG_ACTIVE,
  project_id: PROJECT_A,
  kind: "instruction",
  body: null,
  author_name: null,
  created_at: `2026-01-02T02:${String(10 + n * 5).padStart(2, "0")}:00.000Z`,
  delivered_at: null,
  withdrawn_at: null,
  answered_at: null,
  withdraws: null,
  sprint_id: null,
  approval_id: null,
  question_id: null,
  state_change: null,
  stop_reason: null,
  ...over,
});

// オーガナイザーの答えの本文。信頼しない入力として描くことを確かめる記法（生の HTML・画像・押せないリンク）を含む
const ANSWER = [
  "ログイン画面の課題を 2 つに分けました。",
  "",
  `- [スプリントの詳細](/p/${PROJECT_A}/sprints/${SPRINT_A})`,
  "- [課題](https://github.com/acme/web/issues/12)",
  "- [外のページ](https://example.com/acme)",
  "- [スクリプト](javascript:alert(1))",
  "",
  "<script>alert(1)</script>",
  "",
  "![画像](https://example.com/acme.png)",
].join("\n");

// 会話の見本（時系列の昇順）。項目の種類をひととおり持ち、最後の人の項目はまだ渡していない
const MESSAGES: MessageRow[] = [
  message(1, { body: "ログイン画面の課題を進めてください", author_name: "acme", delivered_at: "2026-01-02T02:16:00.000Z" }),
  message(2, { kind: "answer", body: ANSWER }),
  message(3, { kind: "phase_report", body: "設計から実装へ進みました", sprint_id: SPRINT_A }),
  message(4, { kind: "lane_event", body: "レーン 1 が始まりました", sprint_id: SPRINT_A }),
  message(5, { kind: "approval_waiting", body: "設計の承認", approval_id: APPROVAL_A }),
  // 承認待ちは待っているまま、問いは答えた後
  message(6, { kind: "question_waiting", body: "課題を分けますか", question_id: QUESTION_A, answered_at: "2026-01-02T02:42:00.000Z" }),
  message(7, { kind: "organizer_state", state_change: "paused" }),
  message(8, { kind: "question", body: "レビューの観点を教えてください", author_name: "acme" }),
];

// 送る書き込みが作る項目
const CREATED_MESSAGES: MessageRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  message(0x20 + k, { body: `作り物の指示 ${k + 1}`, author_name: "acme", created_at: `2026-01-02T03:0${k}:30.000Z` }),
);

// 取り下げの見本。会話に現れうる行（normal の行と送る書き込みが作る行）ごとに、取り下げた後の行と足す取り下げの項目
const WITHDRAWN = Object.fromEntries(
  [...MESSAGES, ...CREATED_MESSAGES].map((row, i): [string, AfterChange] => [
    row.message_id,
    {
      row: { ...row, withdrawn_at: "2026-01-02T03:10:00.000Z" },
      appended: message(0x40 + i, { kind: "withdrawal", author_name: "acme", created_at: "2026-01-02T03:10:00.000Z", withdraws: row.message_id }),
    },
  ]),
);

const one = <T>(item: T) => ({ ok: true, item });

// 終えた後と再開した後の見本。一覧と 1 件の読み出しに現れうる行（normal の行と立てる書き込みが作る行）ごとの、変えた後の行。
// 一覧は行を、1 件の読み出しは結果の全体を替える
const changedTo = (over: Partial<OrganizerRow>, wrap: (row: OrganizerRow) => unknown) =>
  Object.fromEntries(
    [...ORGANIZERS, ...CREATED_ORGANIZERS].map((row): [string, AfterChange] => [row.organizer_id, { row: wrap({ ...row, ...over, version: row.version + 1 }) }]),
  );
const CLOSE_CHANGE: Partial<OrganizerRow> = { state: "ended", stop_reason: null, inflight_message_id: null, ended_at: "2026-01-02T03:20:00.000Z" };
const RESUME_CHANGE: Partial<OrganizerRow> = { state: "active", stop_reason: null, stopped_at: null };
const asRow = (row: OrganizerRow) => row;
// 再開の見本の対象。止まったもの（使える量の上限）
const STOPPED_SAMPLE = ORGANIZERS[2]!;

export const ORGANIZER_OPERATIONS = [
  read("organizers.list", ["F24"], {
    // 承認待ちの一覧は、自分が立てた止まったものを state と created_by で指して、プロジェクトごとに読む
    item: z.strictObject({ state: organizerState.optional(), created_by: idOf("usr").optional(), ...projectsItem, ...pageItem }),
    result: okList(organizerRow),
    // 行はプロジェクトと立てた人と処理中の項目の ID も持つので、行自身の ID の項目を示す
    rowId: "organizer_id",
    examples: {
      normal: [list(ORGANIZERS)],
      edge: [list([organizer(7, { title: "t".repeat(200) })])],
      byProject: byProject(ORGANIZERS),
      after: {
        "organizers.create": CREATED_ORGANIZERS,
        "organizers.close": changedTo(CLOSE_CHANGE, asRow),
        "organizers.resume": changedTo(RESUME_CHANGE, asRow),
      },
    },
  }),
  read("organizers.get", ["F24"], {
    item: z.strictObject({ organizer_id: idOf("org") }),
    result: okItem(organizerRow),
    targetId: "organizer_id",
    examples: {
      normal: [one(ORGANIZERS[0])],
      edge: [one(organizer(1, { title: "t".repeat(200), waiting_count: 1000 }))],
      after: {
        "organizers.create": CREATED_ORGANIZERS.map(one),
        "organizers.close": changedTo(CLOSE_CHANGE, one),
        "organizers.resume": changedTo(RESUME_CHANGE, one),
      },
    },
  }),
  human("organizers.create", ["F24"], "organizers.list", IDEMPOTENT, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ organizer_id: idOf("org"), project_id: idOf("prj") })),
    after: [
      { read: "organizers.list", target: "result.item.organizer_id" },
      { read: "organizers.get", target: "result.item.organizer_id" },
    ],
    reasons: [
      { code: "organizer_limit", status: 409, when: "always" },
      { code: "project_transfer_in_progress", status: 409, when: "always" },
      { code: "credential_rotation_in_progress", status: 409, when: "always" },
      { code: "monthly_cap_reached", status: 403, when: "always", keepsAccess: true },
    ],
    examples: {
      normal: CREATED_ORGANIZERS.map((o) => one({ organizer_id: o.organizer_id, project_id: o.project_id })),
      edge: [],
    },
  }),
  // 戻せない ended へ移す。専用の委任を取り消し、レーンを止める（外へ働きかける）ので冪等キーを持つ。
  // 始めたスプリントは止めない（docs/nd-factory/detail/organizer.md の「状態」）
  human("organizers.close", ["F24"], "organizers.get", IDEMPOTENT, {
    fields: CLOSE_FIELDS,
    item: itemWith(CLOSE_FIELDS, STATE_ITEM),
    sameTarget: ["organizer_id"],
    result: STATE_RESULT,
    after: [
      { read: "organizers.list", target: "item.organizer_id" },
      { read: "organizers.get", target: "item.organizer_id" },
    ],
    reasons: [OWNER_ONLY],
    examples: { normal: [one({ organizer_id: ORG_ACTIVE, state: "ended", version: 2 })], edge: [] },
  }),
  // stopped から active へ戻す。新しい専用の委任を作るので冪等キーを持つ。照合が外れたら止めずにエラーを返す
  // （docs/nd-factory/detail/organizer.md の「状態」）
  human("organizers.resume", ["F24"], "organizers.get", IDEMPOTENT, {
    item: z.strictObject(STATE_ITEM),
    sameTarget: ["organizer_id"],
    result: STATE_RESULT,
    after: [
      { read: "organizers.list", target: "item.organizer_id" },
      { read: "organizers.get", target: "item.organizer_id" },
    ],
    reasons: [
      OWNER_ONLY,
      { code: "organizer_limit", status: 409, when: "always" },
      { code: "project_transfer_in_progress", status: 409, when: "always" },
      { code: "credential_rotation_in_progress", status: 409, when: "always" },
      { code: "monthly_cap_reached", status: 403, when: "always", keepsAccess: true },
    ],
    examples: { normal: [one({ organizer_id: STOPPED_SAMPLE.organizer_id, state: "active", version: STOPPED_SAMPLE.version + 1 })], edge: [] },
  }),
  read("organizer_messages.list", ["F25"], {
    item: z.strictObject({ organizer_id: idOf("org"), ...pageItem }),
    result: okList(messageRow),
    // 行は会話の ID とプロジェクトの ID も持つので、行自身の ID の項目を示す
    rowId: "message_id",
    examples: {
      normal: [list(MESSAGES)],
      edge: [list([message(1, { body: "b".repeat(BODY_MAX), author_name: "a".repeat(100) })])],
      after: { "organizer_messages.create": CREATED_MESSAGES, "organizer_messages.withdraw": WITHDRAWN },
    },
  }),
  write("organizer_messages.create", ["F25"], "run", IDEMPOTENT, {
    fields: MESSAGE_FIELDS,
    item: itemWith(MESSAGE_FIELDS, { organizer_id: idOf("org"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ message_id: idOf("msg"), organizer_id: idOf("org") })),
    after: [{ read: "organizer_messages.list", target: "item.organizer_id" }],
    reasons: [OWNER_ONLY],
    examples: {
      normal: CREATED_MESSAGES.map((m) => one({ message_id: m.message_id, organizer_id: m.organizer_id })),
      edge: [],
    },
  }),
  write("organizer_messages.withdraw", ["F25"], "run", {}, {
    fields: WITHDRAW_FIELDS,
    item: itemWith(WITHDRAW_FIELDS, { message_id: idOf("msg"), organizer_id: idOf("org") }),
    sameTarget: ["message_id"],
    result: okItem(z.strictObject({ message_id: idOf("msg"), organizer_id: idOf("org"), withdrawn_at: at })),
    after: [{ read: "organizer_messages.list", target: "item.organizer_id", appendedRef: "withdraws" }],
    // 渡した後の項目は取り下げられない（docs/nd-factory/detail/organizer.md の「会話」）
    reasons: [{ code: "already_delivered", status: 409, when: "always" }, OWNER_ONLY],
    examples: {
      normal: [one({ message_id: MESSAGES[7]!.message_id, organizer_id: ORG_ACTIVE, withdrawn_at: "2026-01-02T03:10:00.000Z" })],
      edge: [],
    },
  }),
  write("issue_requests.create", ["F25"], "run", IDEMPOTENT),
] as const;

// オーガナイザーのレーンのランナー向けのルート。どれも書き込み（渡した世代・受け取り・キャッシュの確定を記す）
export const ORGANIZER_RUNNER_OPERATIONS = [
  self("runner", "runner.organizer_inputs.list", "write"),
  self("runner", "runner.organizer_replies.create", "write"),
  self("runner", "runner.organizer_receipts.create", "write"),
  self("runner", "runner.organizer_transcripts.create", "write"),
] as const;

// 手元のマシンが作業の場所を消し終えたことを通知するルート
export const ORGANIZER_MACHINE_OPERATIONS = [self("machine", "machine.organizer_wipes.create", "write")] as const;
