import { isDeepStrictEqual } from "node:util";
import { isContainerActive, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { conversationColumn, type MachineMarkRow, type MachineNumber, machineMarkCodec, machineMarkKey, sessionMarkCodec, sessionMarkKey, type SessionNumber } from "@nd-factory/contracts/rows/local/change-marks";
import { TABLES } from "@nd-factory/contracts/tables";
import { v4 } from "uuid";
import { cond, type MarkChange, TRANSACT_MAX_ITEMS, type TransactItem, type UpdateAction, WriteSpecError } from "./conditional-write.ts";
import type { RowKey } from "./db.ts";

// 変化の印（docs/nd-factory/detail/database.md の「印を進める場所」）。書く行の種類から進める番号を決め、印の行の書き込みを同じトランザクションに足す。
// Db の 2 つの書き込みの口（transactWrite・writeOne）が呼ぶので、書き手は印のことを知らなくてよい。フィーチャートグル change_marks は見ない

/** 行の種類 1 つの決まり */
export type MarkRule =
  /** 進めない。文はその理由 */
  | { readonly none: string }
  /** 行の列だけでは分からず、書き手が TransactItem の marks で指定する。文はその理由。指定が無ければ進めない */
  | { readonly writer: string }
  | {
      readonly machine?: readonly MachineNumber[];
      readonly session?: readonly SessionNumber[];
      /** そのセッションの会話の番号（s#<コンテナ>）を進める */
      readonly conversation?: true;
      /** セッションのコンテナの ID の置き場。並びの鍵の 2 つ目の語（key）か、行の列の名前。列に置く行の更新は、書き手が marksOf で指定する */
      readonly container?: "key" | "container_id" | "session_id";
      /** 会話の行と同じ期限を持つ行。セッションの印の期限をそろえる */
      readonly expires?: true;
    };

const OWNER = "利用者の区切りにあり、どの PC に渡るかを行から決められない。書き手が、持ち主のどの PC の asks も進める";
const PROJECT = "プロジェクトの区切りにあり、どの PC の依頼かを行の鍵から決められない";
const PURGE = "片付けの印";
const PROOF = "要求の照合だけに使う";
const NOT_LISTED = "数秒ごとに読む一覧に出さない";
const WITH_CHUNK = "本文の行と一緒に書く";
const WITH_APPROVAL = "依頼の行と一緒に書く";

/** 行の種類と番号の対応。db-local と db-decisions の種類は、どれもここに置く（packages/core/test/change-marks.test.ts が漏れを落とす） */
export const MARK_RULES: Readonly<Record<string, MarkRule>> = {
  // マシンの行と分けた行
  machine: { machine: ["machines", "asks"] },
  // 時刻だけが変わった書き込みは、書き手が marks を空にする。最後のハートビートの時刻は、番号によらず印へ写す
  machine_pulse: { machine: ["machines"] },
  machine_auth: { none: PROOF },
  machine_bytes: { none: NOT_LISTED },
  machine_proof: { none: PROOF },
  machine_proofs_before: { none: PROOF },
  machine_count: { none: NOT_LISTED },
  registration: { none: "登録を待つページが自分で読み直す" },
  retired_key: { none: NOT_LISTED },
  connection: { none: NOT_LISTED },
  receiving_key: { none: NOT_LISTED },
  detach_changes: { machine: ["machines", "asks"] },
  // セッションと会話
  session_container: { machine: ["containers", "asks"], container: "key" },
  session_branches: { none: NOT_LISTED },
  session_queue: { machine: ["queues"] },
  session_editor: { machine: ["asks"] },
  session_terminal: { machine: ["asks"] },
  machine_status_link: { machine: ["asks"] },
  machine_status_read: { machine: ["asks"] },
  session_carry: { machine: ["containers", "asks"] },
  session_handoff: { none: NOT_LISTED },
  session_number: { none: "数えるだけで、PC に渡さない" },
  local_session: { conversation: true, container: "key" },
  session_commands: { conversation: true, container: "key" },
  session_position: { none: WITH_CHUNK },
  status: { machine: ["status"], session: ["usage"], container: "key", expires: true },
  chunk: { session: ["talk"], container: "key", expires: true },
  talk_chunk: { session: ["talk"], container: "key", expires: true },
  tail: { none: WITH_CHUNK },
  local_input: { machine: ["asks"], session: ["inputs"], container: "container_id" },
  github_request: { machine: ["asks"], session: ["cards"], container: "key" },
  browser_connection: { machine: ["asks"], session: ["cards"], container: "session_id" },
  setting_plan: { session: ["cards"], container: "session_id" },
  setting_change: { session: ["cards"], container: "session_id" },
  consultation_diff: { none: NOT_LISTED },
  // PC への頼みと、その結果
  queue_view: { machine: ["asks"] },
  talk_view: { machine: ["asks"] },
  first_guide_view: { machine: ["asks"] },
  own_issues: { machine: ["asks"] },
  acceptance_tests: { machine: ["asks"] },
  acceptance_test: { none: NOT_LISTED },
  acceptance_start: { writer: "利用者の区切りにあり、受け入れテストを始めた書き手だけが PC を知る" },
  local_env: { machine: ["asks"] },
  ndf_view: { machine: ["asks"] },
  ndf_change: { machine: ["asks"] },
  ndf_pull: { machine: ["asks"] },
  ndf_user_settings: { writer: OWNER },
  ndf_user_receipt: { none: "PC が受け取った印" },
  ndf_values: { none: NOT_LISTED },
  ndf_schema: { none: NOT_LISTED },
  auth_login: { machine: ["asks"] },
  cloud_setup: { machine: ["asks"] },
  cloud_setup_latest: { none: NOT_LISTED },
  auth_states: { none: NOT_LISTED },
  secret_scan: { machine: ["asks"] },
  secret_transfer: { machine: ["asks"] },
  secret_check: { writer: OWNER },
  settings_backup: { writer: OWNER },
  development_confirmation: { none: "利用者の区切りにあり、PC に渡さない" },
  mission_token: { none: "PC が自分の要求の応答で受け取り、ハートビートでは渡さない" },
  dev_containers: { none: NOT_LISTED },
  runs: { none: "書く所がもう無い" },
  // 記録と片付け
  read_mark: { none: "ページを見た時刻" },
  front_watch: { writer: "持ち主への知らせが増えるか消えたときだけ、セッションの一覧が変わる" },
  storage_watch: { none: "途絶えを見張る索引" },
  storage_record: { none: NOT_LISTED },
  sub_patrol_pointer: { none: "プロジェクトの区切りにあり、PC に渡さない" },
  purge_mark: { none: PURGE },
  user_purge_mark: { none: PURGE },
  team_purge_mark: { none: PURGE },
  project_purge_mark: { none: PURGE },
  machine_mark: { none: "印の行" },
  session_mark: { none: "印の行" },
  // db-decisions
  open_approval: { machine: ["approvals", "asks"] },
  answered_digest: { machine: ["approvals", "asks"] },
  approval: { writer: PROJECT },
  answer: { writer: PROJECT },
  approval_ref: { none: WITH_APPROVAL },
  approval_material: { none: WITH_APPROVAL },
};

const kindOf = ({ table, key }: TransactItem): string | undefined =>
  table === "local" || table === "decisions" ? TABLES[table].rows.find(({ skPattern }) => skPattern?.test(key.sk ?? "") === true)?.name : undefined;

/** 行の種類の決まりから、進める番号を組む。鍵からセッションの分からない行を更新する書き手も使う */
export function marksOf(kind: string, { machine_id, container_id }: Pick<MarkChange, "machine_id" | "container_id">): readonly MarkChange[] {
  const rule = MARK_RULES[kind];
  if (rule === undefined || "none" in rule || "writer" in rule) return [];
  if (container_id === undefined && rule.container !== undefined) throw new WriteSpecError(`変化の印を進めるセッションが分からない（行の種類 ${kind}）。書き手が marks で指定する`);
  return [
    {
      machine_id,
      ...(rule.machine === undefined ? {} : { machine: rule.machine }),
      ...(container_id === undefined ? {} : { container_id }),
      ...(rule.session === undefined ? {} : { session: rule.session }),
      ...(rule.conversation === true ? { conversation: "advance" as const } : {}),
    },
  ];
}

// 書いた後の列の値。更新では、書き換える列だけが分かる
function writtenValue({ item, update }: TransactItem, column: string): unknown {
  if (item !== undefined) return item[column];
  const action = update?.find(({ path }) => path === column);
  return action?.kind === "set" ? action.value : undefined;
}

const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// 利用者の区切りに置く、マシンの行と分けた行の並びの鍵
const MACHINE_KEY = /^MACHINE(?:_AUTH|_PULSE|_BYTES)?#([^#]+)$/;
// PC の ID。区切りの鍵か並びの鍵から、どちらにも無ければ行の列から読む
const machineOf = (item: TransactItem): string | undefined => /^MACHINE#([^#]+)$/.exec(item.key.pk)?.[1] ?? MACHINE_KEY.exec(item.key.sk ?? "")?.[1] ?? textOf(writtenValue(item, "machine_id"));
const wordOf = ({ key }: TransactItem): string | undefined => key.sk?.split("#")[1];

// 変わっても、フロントと PC の見る中身が変わらない列。これだけの更新では番号を進めない
const QUIET_COLUMNS: ReadonlySet<string> = new Set(["version", "schema_version", "expire_at", "updated_at", "last_chunk_at", "listed_container_id", "sessions_listed"]);
const isQuiet = ({ op, update }: TransactItem): boolean => op === "check" || (op === "update" && update?.every(({ path }) => QUIET_COLUMNS.has(path)) === true);

// 止まったか消えたセッションのコンテナか
function isStopped(item: TransactItem): boolean {
  if (item.op === "delete") return true;
  const state = writtenValue(item, "state");
  return state !== undefined && !isContainerActive({ state: state as SessionContainerRow["state"], step: textOf(writtenValue(item, "step")) ?? null });
}

function changesOf(item: TransactItem, kind: string): readonly MarkChange[] {
  const machine_id = machineOf(item);
  const rule = MARK_RULES[kind];
  if (rule === undefined || machine_id === undefined || isQuiet(item)) return [];
  const place = "container" in rule ? rule.container : undefined;
  const container_id = place === "key" ? wordOf(item) : place === undefined ? undefined : textOf(writtenValue(item, place));
  // どのセッションにも結ばない取り込みの案は、どの会話のカードにも出ない
  if (kind === "setting_plan" && container_id === undefined) return [];
  const changes = marksOf(kind, { machine_id, ...(container_id === undefined ? {} : { container_id }) });
  return kind === "session_container" && isStopped(item) ? changes.map((change) => ({ ...change, conversation: "stop" })) : changes;
}

// 印の行へ重ねる変化。同じ行は、1 つのトランザクションで 2 度書けない
type SessionPlan = { readonly numbers: Set<SessionNumber>; expireAt: number | undefined; isDeleted: boolean };
type MachinePlan = {
  userId: string | undefined;
  heartbeatAt: string | undefined;
  nextTriageDueAt: string | null | undefined;
  forgetsBeat: boolean;
  readonly numbers: Set<MachineNumber>;
  readonly conversations: Map<string, "advance" | "stop">;
  readonly sessions: Map<string, SessionPlan>;
  isDeleted: boolean;
};

const newMachinePlan = (): MachinePlan => ({ userId: undefined, heartbeatAt: undefined, nextTriageDueAt: undefined, forgetsBeat: false, numbers: new Set(), conversations: new Map(), sessions: new Map(), isDeleted: false });

function sessionPlanOf({ sessions }: MachinePlan, containerId: string): SessionPlan {
  const plan = sessions.get(containerId) ?? { numbers: new Set(), expireAt: undefined, isDeleted: false };
  sessions.set(containerId, plan);
  return plan;
}

// 進める番号を重ねる。expireAt は、会話の行と同じ期限を持つ行の期限
function addChange(plan: MachinePlan, { machine = [], container_id, session = [], conversation, next_triage_due_at, forgets_beat }: MarkChange, expireAt: number | undefined): void {
  if (next_triage_due_at !== undefined) plan.nextTriageDueAt = next_triage_due_at;
  if (forgets_beat === true) plan.forgetsBeat = true;
  for (const number of machine) plan.numbers.add(number);
  if (container_id === undefined) return;
  if (conversation !== undefined && plan.conversations.get(container_id) !== "stop") plan.conversations.set(container_id, conversation);
  if (session.length === 0) return;
  const held = sessionPlanOf(plan, container_id);
  for (const number of session) held.numbers.add(number);
  if (expireAt !== undefined) held.expireAt = Math.max(held.expireAt ?? 0, expireAt);
}

function expireAtOf(item: TransactItem, kind: string): number | undefined {
  const rule = MARK_RULES[kind];
  const value = rule !== undefined && "expires" in rule ? writtenValue(item, "expire_at") : undefined;
  return typeof value === "number" ? value : undefined;
}

// 番号のほかに印の行へ写すもの: 行と一緒に消す印と、最後にハートビートを受けた時刻
function addFacts(planOf: () => MachinePlan, item: TransactItem, kind: string): void {
  const containerId = wordOf(item);
  if (kind === "session_container" && item.op === "delete" && item.marks === undefined && containerId !== undefined) sessionPlanOf(planOf(), containerId).isDeleted = true;
  // 登録を解除したら、同じトランザクションで PC の印を消す。セッションの印は、PC の区切りのほかの行と一緒に片付ける
  if (kind === "machine" && writtenValue(item, "state") === "deleted") planOf().isDeleted = true;
  const heartbeatAt = kind === "machine" || kind === "machine_pulse" ? textOf(writtenValue(item, "last_heartbeat_at")) : undefined;
  if (heartbeatAt !== undefined) planOf().heartbeatAt = heartbeatAt;
}

const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));
const upsert = (key: RowKey, update: readonly UpdateAction[]): TransactItem => ({ table: "local", op: "update", key, update, condition: ANY, onConflict: "fail" });
const remove = (key: RowKey): TransactItem => ({ table: "local", op: "delete", key, condition: ANY, onConflict: "fail" });
const set = (path: string, value: unknown): UpdateAction => ({ kind: "set", path, value });
const advance = (path: string): UpdateAction => ({ kind: "increment", path, by: 1, from: 0 });

// どの印の行も持つ列。行が無ければ、この更新が作る
const shared = (schemaVersion: number, machineId: string, { userId }: MachinePlan): UpdateAction[] => [
  set("schema_version", schemaVersion),
  set("machine_id", machineId),
  ...(userId === undefined ? [] : [set("user_id", userId)]),
  { kind: "set", path: "incarnation", value: v4(), ifAbsent: true },
  advance("version"),
];

function machineMarkWrites(machineId: `mch_${string}`, plan: MachinePlan): TransactItem[] {
  const key = machineMarkKey({ machine_id: machineId });
  if (plan.isDeleted) return [remove(key)];
  if (plan.numbers.size + plan.conversations.size === 0 && plan.heartbeatAt === undefined && plan.nextTriageDueAt === undefined && !plan.forgetsBeat) return [];
  const conversations = [...plan.conversations].map(([containerId, change]): UpdateAction => {
    const path = conversationColumn(containerId);
    // 列を外してから足し直しても前と同じ番号に戻らないよう、増え続ける行の版から数える
    return change === "stop" ? { kind: "remove", path } : { kind: "increment", path, base: "version", by: 1, from: 0 };
  });
  const heartbeat = plan.heartbeatAt === undefined ? [] : [set("last_heartbeat_at", plan.heartbeatAt)];
  const due = plan.nextTriageDueAt === undefined ? [] : [set("next_triage_due_at", plan.nextTriageDueAt)];
  const forgotten: UpdateAction[] = plan.forgetsBeat ? [{ kind: "remove", path: "settled_beat" }] : [];
  return [upsert(key, [...shared(machineMarkCodec.writeVersion, machineId, plan), ...[...plan.numbers].map(advance), ...conversations, ...heartbeat, ...due, ...forgotten])];
}

function sessionMarkWrites(machineId: `mch_${string}`, plan: MachinePlan): TransactItem[] {
  return [...plan.sessions].map(([containerId, { numbers, expireAt, isDeleted }]) => {
    const key = sessionMarkKey({ machine_id: machineId, container_id: containerId });
    if (isDeleted) return remove(key);
    const expires = expireAt === undefined ? [] : [set("expire_at", expireAt)];
    return upsert(key, [...shared(sessionMarkCodec.writeVersion, machineId, plan), set("container_id", containerId), ...[...numbers].map(advance), ...expires]);
  });
}

/** 書き込みに、変化の印の行の書き込みを足す。進める番号が無ければ、渡した並びのまま返す。足す行は後ろに並び、条件で外れない */
export function withMarks(items: readonly TransactItem[]): readonly TransactItem[] {
  const plans = new Map<string, MachinePlan>();
  const planOf = (machineId: string): MachinePlan => {
    const plan = plans.get(machineId) ?? newMachinePlan();
    plans.set(machineId, plan);
    return plan;
  };
  for (const item of items) {
    const kind = kindOf(item);
    // 書き手が指定した番号は、行の種類の表に無い表の行（利用者の行など）でも進める
    const changes = item.marks ?? (kind === undefined ? [] : changesOf(item, kind));
    for (const change of changes) addChange(planOf(change.machine_id), change, kind === undefined ? undefined : expireAtOf(item, kind));
    if (kind === undefined) continue;
    const machineId = machineOf(item);
    if (machineId !== undefined) addFacts(() => planOf(machineId), item, kind);
  }
  // 持ち主は、同じトランザクションの、利用者の区切りに置くマシンの行か照合の行の鍵から分かる
  for (const { key } of plans.size === 0 ? [] : items) {
    const plan = plans.get(MACHINE_KEY.exec(key.sk ?? "")?.[1] ?? "");
    if (plan !== undefined) plan.userId = /^USER#([^#]+)$/.exec(key.pk)?.[1];
  }
  const marks = [...plans].flatMap(([id, plan]) => {
    const machineId = id as `mch_${string}`;
    return [...machineMarkWrites(machineId, plan), ...sessionMarkWrites(machineId, plan)];
  });
  return marks.length === 0 ? items : [...items, ...marks];
}

// PC の印に持つ値だけを書き換える。番号は進めない。読んだ後に印が進んでいれば外れる
const markValuesWrite = (mark: MachineMarkRow, values: Partial<MachineMarkRow>): TransactItem => ({
  ...upsert(machineMarkKey(mark), [...Object.entries(values).map(([path, value]) => set(path, value)), advance("version")]),
  condition: cond.and(cond.eq("version", mark.version), cond.eq("incarnation", mark.incarnation)),
  onConflict: "rebuild",
});

/** ハートビートの終わりに、短い道の控えと、最後に照らした時刻を書く。無いものは前の値のまま残す。mark は、受け取るものを読む前に読んだ印 */
export const beatEndWrite = (mark: MachineMarkRow, values: Partial<Pick<MachineMarkRow, "settled_beat" | "front_checked_at" | "front_states_checked_at">>): TransactItem => markValuesWrite(mark, values);

/**
 * PC の印に持つ事実（動いているセッションのチームと、最も早い捌く期限）を、今の値に合わせる書き込み。同じなら null。番号は進めない。
 * mark を読んだ後に印が進んでいれば外れるので、事実は mark より後に読む
 */
export function markFactsWrite(mark: MachineMarkRow, facts: Required<Pick<MachineMarkRow, "running_team_ids" | "next_triage_due_at">>): TransactItem | null {
  const { running_team_ids, next_triage_due_at } = mark;
  if (isDeepStrictEqual({ running_team_ids, next_triage_due_at }, facts)) return null;
  return markValuesWrite(mark, facts);
}

/**
 * 印の行の分を含めて 1 つのトランザクションに収まるよう、並びのまま分ける。reserved は、呼び手が同じトランザクションに足す件の数（その印の行を含む）。
 * 分けた組は別々に確定するので、一緒に確定しなければならない書き込みには使わない
 */
export function transactionsOf(items: readonly TransactItem[], reserved = 0): readonly (readonly TransactItem[])[] {
  const groups: TransactItem[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last !== undefined && withMarks([...last, item]).length + reserved <= TRANSACT_MAX_ITEMS) last.push(item);
    else groups.push([item]);
  }
  return groups;
}
