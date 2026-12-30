import { z } from "zod";
import { type AfterReadOf, changedRowIdOf, createdInProject, createdSampleOf, madeIdOf, type ResolvedTarget, resolvedTargetsOf, successCandidatesOf } from "./after-pool.ts";
import { unappliedOnFailure } from "./all-or-nothing.ts";
import type { Capacity } from "./capacity.ts";
import {
  type AfterChange,
  afterKindOf,
  type AfterPath,
  afterPathOf,
  afterSampleKey,
  afterTargetIdOf,
  createdIdsOf,
  type DiscriminatorValue,
  isPending,
  type ItemOf,
  listRowIdFieldOf,
  type OperationDef,
  projectOf,
  refusalOf,
  type ResultOf,
  resultItemFieldOf,
  resultMatchesRow,
  resultSchemaOf,
  rowIdOf,
  withoutOnceOnly,
} from "./operation.ts";
import { OPERATIONS } from "./operations/index.ts";
import { itemFailureOf, requestProblem, requestProblemOf } from "./reasons.ts";
import { bodyFaultOf, replayFingerprintOf } from "./request-body.ts";
import { readTolerant } from "./tolerant.ts";

// フロントとテストが操作を呼ぶ口と、生成したダミーを返す送り手（設計の決定 16）。
// フロントの外のコードのため、zod と操作の表だけを読み、React・DOM・node: の組み込みを import しない

export type Transport = (op: OperationDef, items: readonly unknown[]) => Promise<{ status: number; body: unknown }>;

export type DummyScenario = "normal" | "empty" | "error" | "slow" | "notFound";

export type DummyFailure = { ok: false; status: number; reason: string };

// generated/dummy/<操作>.json の形。normal と failures は送り手が要素ごとに 1 件を選ぶ元の並び。
// byRole は席の役割ごとの normal、byProject はプロジェクトの ID ごとの一覧、after は書いた後の読み出しの見本（鍵は操作の定義の examples.after と同じ）、
// refusals は書き込みの対象の ID ごとの失敗の理由のコード（操作の定義の examples.refusals と同じ）
export type DummyDoc = {
  operation: string;
  normal: unknown[];
  empty: unknown;
  edge: unknown[];
  failures: DummyFailure[];
  byRole: { owner: unknown[]; member: unknown[] } | null;
  after: Record<string, unknown[] | Record<string, AfterChange>>;
  byProject: Record<string, unknown[]> | null;
  refusals: Record<string, string> | null;
};

export type DummyRole = "owner" | "member";

// 書いた後の記録の 1 件。行を作る書き込みは組の中での何件目か（1 から）と成功の結果の ID、既にある行を変える書き込みは変える行の ID を持つ。
// 読み出しの側は、作った行の見本を成功の結果の ID で引く（結果の ID ごとに記録する組では、組の中の何件目かはいつも 1 のため）
export type AfterEntry = { write: string; discriminator?: DiscriminatorValue } & ({ kind: "create"; nth: number; resultId: string } | { kind: "modify"; rowId: string });

// 要求ごとの見本の選び方。after は読み出しの名前と対象の ID の組の記録の並び（成功した順）、afterAll はその読み出しのすべての組の記録を
// 組を初めて記録した順につないだ並び（アイテムに対象の ID が無い一覧の読み出しが使う）、attempt は冪等の鍵ごとの今の送信が何回目か（1 から）、
// replay は操作の名前と冪等の鍵の組で前の要求が確定したときの再送の記録（dummyReplayOf が作るもの。無ければ null）を返す。API と同じく操作ごとに照らすため、
// 別の操作が同じ鍵で確定した結果は返さない。記録と数えは呼び手（ダミーのクライアント）が持つ
export type DummyPick = {
  scenario: DummyScenario;
  role: DummyRole;
  failure: string | null;
  offline: boolean;
  after: (op: string, targetId: string) => readonly AfterEntry[];
  afterAll: (op: string) => readonly AfterEntry[];
  attempt: (key: string) => number;
  replay: (op: string, key: string) => DummyReplay | null;
};

// 操作の名前と冪等の鍵の組で前の要求が確定したときの再送の記録。アイテムそのものは持たず、照合に使う指紋（fingerprint。API と同じ replayFingerprintOf）と、
// 1 回だけ返す値（onceOnly）の場所を null にした成功の結果（result）を持つ。指紋と結果は利用者がフォームに入力した値に由来するため、
// 呼び手は操作によらずどの記録も端末の暗号化（apps/web の offline/crypto.ts の seal。AES-GCM）を通してだけ端末（sessionStorage）に残し、平文で書かない
export type DummyReplay = { fingerprint: string; result: unknown };

// 確定した書き込みの、端末に残す再送の記録。どの操作も記録を返し、同じ冪等の鍵の送り直しに確定した結果を返せるようにする
export async function dummyReplayOf(op: OperationDef, item: unknown, result: unknown): Promise<DummyReplay> {
  return { fingerprint: await replayFingerprintOf(op, item), result: withoutOnceOnly(result, op.onceOnly) };
}

export type RequestFailure = { ok: false; status: number; reason: string; capacity?: Capacity };

export type CallResult<Op extends OperationDef> = { ok: true; results: ResultOf<Op>[] } | RequestFailure;

type OpNamed<Ops extends readonly OperationDef[], N> = Extract<Ops[number], { name: N }>;

export type OperationClient<Ops extends readonly OperationDef[]> = {
  call<N extends Ops[number]["name"]>(
    name: N,
    items: readonly [ItemOf<OpNamed<Ops, N>>, ...ItemOf<OpNamed<Ops, N>>[]],
  ): Promise<CallResult<OpNamed<Ops, N>>>;
};

// 応答が結果の形に合わないとき。status 0 は HTTP の状態でなく呼び出しの口の判定であることを示す
const RESPONSE_INVALID: RequestFailure = { ok: false, status: 0, reason: "response_invalid" };

// 要素の配列を送り、応答を結果の zod で検証して型つきで返す。応答の誤りは値で返し、例外を投げない。
// 表は既定で操作の表で、テストは同じ defineOperation で組んだ操作の表を渡せる
export function createOperationClient<const Ops extends readonly OperationDef[] = typeof OPERATIONS>(
  transport: Transport,
  ops: Ops = OPERATIONS as unknown as Ops,
): OperationClient<Ops> {
  const byName = new Map<string, OperationDef>(ops.map((op) => [op.name, op]));
  return {
    async call(name, items) {
      const op = byName.get(name);
      if (op === undefined) throw new TypeError(`操作の表に無い操作: ${name}`);
      const res = await transport(op, items);
      if (res.status !== 200) {
        // 要求全体の誤りは、生成物と同じ problem の形で、本文の status が HTTP の状態と同じで、理由の表の組のときだけ受ける。
        // それ以外（中継が返した 502 の本文など）は API が返した正規の失敗とみなさない
        const problem = requestProblemOf(res.status, res.body);
        return problem === null ? RESPONSE_INVALID : { ok: false, status: res.status, reason: problem.reason, ...(problem.capacity === undefined ? {} : { capacity: problem.capacity }) };
      }
      if (isPending(op.result) || !Array.isArray(res.body) || res.body.length !== items.length) return RESPONSE_INVALID;
      const parsed = readTolerant(z.array(resultSchemaOf(op)), res.body);
      return parsed.success ? { ok: true, results: parsed.data as never } : RESPONSE_INVALID;
    },
  };
}

// POST <baseUrl>/v1/... に Authorization: Bearer と JSON の本文で送る。fetch は呼び手が渡す
export function httpTransport(opts: { baseUrl: string; fetch: typeof fetch; token: () => Promise<string | null> }): Transport {
  return async (op, items) => {
    const token = await opts.token();
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const res = await opts.fetch(`${opts.baseUrl}${op.route}`, { method: "POST", headers, body: JSON.stringify(items) });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // JSON でない本文は null として渡し、呼び出しの口が response_invalid にする
    }
    return { status: res.status, body };
  };
}

// 状態と理由のコードの組は理由の表（reasons.ts）から組む
const UNAVAILABLE = requestProblem("unavailable");
const NOT_FOUND = itemFailureOf("not_found");
const KEY_REUSED = itemFailureOf("idempotency_key_reused");
const NOT_APPLIED = itemFailureOf("not_applied");
// 結果の照会（resultOnlyField）だけが返す理由。保存済みの結果が無く、実行したかを答えられない（操作の定義の reasons が正本）
const RESULT_UNKNOWN = { ok: false, status: 409, reason: "result_unknown" } as const;

type Reply = { status: number; body: unknown };
type Row = Record<string, unknown>;
type DummyTable = Readonly<Record<string, DummyDoc | null | undefined>>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResultOnly(op: OperationDef, item: unknown): boolean {
  const field = op.resultOnlyField;
  return field !== null && isRow(item) && item[field] === true;
}

function keyOf(item: unknown): string | null {
  return isRow(item) && typeof item["idempotency_key"] === "string" ? item["idempotency_key"] : null;
}

function isOk(body: unknown): boolean {
  return isRow(body) && body["ok"] === true;
}

// 冪等の鍵の照らし。API と同じく、同じ操作の同じ鍵で前の要求が確定したアイテムと、キーの順によらず同じ中身（指紋が同じ）のときだけ再送（replay）とし、
// 中身が違えば idempotency_key_reused（reused）にする。その操作で確定した結果が無ければ null（別の操作の同じ鍵は新しい要求として扱う）
// fingerprint は今のアイテムの指紋（replayFingerprintOf）で、Web Crypto の digest が非同期のため呼び手が先に求めて渡す
// resultOnly はアイテムの resultOnlyField の項目が真か。記録が無く真なら、実行せずに unknown（結果を答えられない）を返す
type ReplayCheck = { kind: "replay"; result: unknown } | { kind: "reused" } | { kind: "unknown" } | null;

function replayCheckOf(pick: DummyPick, op: OperationDef, key: string | null, fingerprint: string | undefined, resultOnly: boolean): ReplayCheck {
  if (key === null) return null;
  const saved = pick.replay(op.name, key);
  if (saved === null) return resultOnly ? { kind: "unknown" } : null;
  if (fingerprint === undefined) throw new TypeError("再送の記録を照らすには、アイテムの指紋（replayFingerprintOf）を渡す");
  return saved.fingerprint === fingerprint ? { kind: "replay", result: saved.result } : { kind: "reused" };
}

// 書き込みの見本を選ぶときの材料。ops は操作の表、docs は反映先の読み出しのダミー（反映先の種類を見本の形で決める）
export type DummyContext = { ops: readonly OperationDef[]; docs: DummyTable };

const NO_CONTEXT: DummyContext = { ops: OPERATIONS, docs: {} };

// 読み出しが一覧か。操作の表に無ければ名前で決める
function isListRead(ops: readonly OperationDef[], read: string): boolean {
  const found = ops.find((o) => o.name === read);
  return found === undefined ? read.endsWith(".list") : found.verb === "list";
}

// 一覧の読み出しの、行自身の ID の項目（listRowIdFieldOf）。操作の表に無いか決まらなければ null
function rowFieldOf(ops: readonly OperationDef[], read: string): string | null {
  const found = ops.find((o) => o.name === read);
  return found === undefined ? null : listRowIdFieldOf(found);
}

// 変えた後の見本の 1 件が { row, appended? } の形か（生成の照らしを通らない値でも、プロパティを読む前に確かめる）
function isChange(value: unknown): value is AfterChange {
  return isRow(value) && "row" in value;
}

// 反映先の読み出しの材料（after-pool.ts の AfterReadOf）。一覧かは操作の表で、表に無ければ名前で決める。
// 読み出しのダミーが無ければ見本を持たないものとみなす。
// プロジェクト別の見本（byProject）を持つ一覧は、作った行と変えた行のプロジェクトを行自身の ID で照らすため、行自身の ID の項目が決まる
// 一覧の操作の定義を ops に含めることを呼び出しの契約とし、決まらなければ投げる（requireRowFields）
function readOfContext(ctx: DummyContext): AfterReadOf {
  return (read) => {
    const doc = ctx.docs[read];
    const byProject = doc?.byProject ?? null;
    const rowField = rowFieldOf(ctx.ops, read);
    if (byProject !== null && rowField === null) throw lacksRowField(read);
    return { list: isListRead(ctx.ops, read), rowField, after: doc?.after ?? {}, byProject };
  };
}

function lacksRowField(read: string): TypeError {
  return new TypeError(`プロジェクト別の見本を持つ一覧 ${read} の、行自身の ID の項目が決まる操作の定義を ops に渡す（作った行と変えた行のプロジェクトを照らせない）`);
}

// 操作の表の書き込みの反映先のうち、プロジェクト別の見本を持つ一覧が、どれも行自身の ID の項目が決まる操作の定義を ops に持つか。
// 持たなければ、利用者の書き込みを 503 にする前に、送り手を組んだ時点で投げる。
// 投げる条件は readOfContext の 1 か所に置き、ここは反映先ごとにそれを呼ぶ（初期化と個別の呼び出しで受け付ける定義を食い違わせない）
function requireRowFields(ctx: DummyContext): void {
  const readOf = readOfContext(ctx);
  for (const op of ctx.ops) {
    for (const t of op.after) readOf(t.read);
  }
}

// 同じ要求の前のアイテムが、読み出しの名前と対象の ID の組ごとに作った結果の ID（行を作る反映先の、成功の結果が作る ID。after-pool.ts の madeIdOf）
export type CreatedInRequest = (read: string, id: string) => ReadonlySet<string>;

const NO_IDS: ReadonlySet<string> = new Set();
const NONE_CREATED: CreatedInRequest = () => NO_IDS;

// 行を作る書き込みの成功の結果（候補の position 件目）が、もう使われているか。行を作る反映先（種類が create）ごとに、その結果が作る ID が、
// 反映先の組（読み出しの名前と、アイテムか結果から取った対象の ID）の作った記録（同じ書き込みの create の resultId）か、
// 同じ要求の前のアイテムがその組に作った結果の ID にあれば、使われている。どれかの反映先で使われていれば真。
// 読み出しの定義が操作の表に無い（ops を省いた呼び出しなど）ため一覧の行自身の ID の項目が決まらず、作る ID を取れない反映先は、
// 組の作った件数（記録の数と、同じ要求の前のアイテムがその組に作った数の和）で選ぶ位置を決める。
// 候補のうち同じ組の対象の ID を持つもの（対象の ID をアイテムから取る組は候補の全体、成功の結果から取る組は結果の対象の ID が同じもの）を
// 候補の順に並べ、その並びの先頭からその件数までを使ったものとみなす（同じ対象に作った後も、その対象の 2 件目以降の候補を選べる）
function usedResult(
  op: OperationDef,
  item: unknown,
  targets: readonly ResolvedTarget[],
  pick: DummyPick,
  created: CreatedInRequest,
  pool: readonly unknown[],
  position: number,
): boolean {
  const result = pool[position];
  return targets.some((t) => {
    if (t.kind !== "create") return false;
    const id = afterTargetIdOf(t.path, item, result);
    if (id === null) return false;
    const recorded = pick.after(t.read, id).filter((e) => e.kind === "create" && e.write === op.name);
    const made = madeIdOf(t, result);
    if (made !== null) return created(t.read, id).has(made) || recorded.some((e) => e.kind === "create" && e.resultId === made);
    const count = recorded.length + created(t.read, id).size;
    const rank = pool.slice(0, position).filter((r) => afterTargetIdOf(t.path, item, r) === id).length;
    return rank < count;
  });
}

// 既にある対象を変える 1 件の読み出しの、並びの見本のうち、反映先の項目の item の値が対象の ID（targetId）と同じもの。無ければ null。
// 読み出し（applyAfter）と書き込みの成功の検査（lacksChangedRow）が同じ条件で引く
function targetedSampleOf(sample: readonly unknown[], path: AfterPath, targetId: string): unknown | null {
  return sample.find((s) => resultItemFieldOf(s, path.field) === targetId) ?? null;
}

// 既にある対象を変える書き込みが、反映先の読み出しの変えた後の見本に無い対象を指すか。見本の上限で処理できない書き込みで、成功を返さない。
// 行の ID を鍵にした表は鍵で、1 件の読み出しの並びの見本（afterKindOf が modify）は読み出しと同じ targetedSampleOf で照らす。
// プロジェクト別の一覧へプロジェクトの ID を反映先にして行を作る書き込みは、作った行の見本がそのプロジェクトの行かで照らす（createdInProject）。
// 同じ反映先で既にある行を変える書き込みは、変えた後の行がそのプロジェクトの行かも照らす（changedInProject）。
// result は書き込みの成功の結果（反映先が result.item.<項目> のときの行の ID の取り元）
// 反映先はアイテムの判別値で解いたもの（after-pool.ts の resolvedTargetsOf）で、プロジェクト別の一覧かは候補の選び方と同じ ResolvedTarget.byProject で決める
function lacksChangedRow(ctx: DummyContext, op: OperationDef, item: unknown, result: unknown): boolean {
  return resolvedTargetsOf(op, item, readOfContext(ctx)).some((t) => {
    const sample = t.sample;
    if (ctx.docs[t.read] == null || sample === undefined) return false;
    if (Array.isArray(sample)) {
      const id = afterTargetIdOf(t.path, item, result);
      if (t.kind === "create") return t.byProject && !createdInProject(sample, t.rowField, result, id);
      return id === null || targetedSampleOf(sample, t.path, id) === null;
    }
    const id = changedRowIdOf(t, item, result);
    if (id === null || !Object.hasOwn(sample, id)) return true;
    const change = sample[id];
    return !isChange(change) || !changedInProject(t, item, result, change);
  });
}

// プロジェクト別の一覧へプロジェクトの ID を反映先にして既にある行を変える書き込みの、変えた後の行が、反映先のプロジェクト
// （アイテムか成功の結果の project_id。書いた後の記録はこのプロジェクトにひも付く）の行か。
// 違えば、読み直した一覧（applyAfter は別のプロジェクトの行を混ぜない）に変更が出ないため、成功を返さない。
// 反映先のプロジェクトの照らしはここだけで行う。成功の結果の行の ID と project_id は、選び方（after-pool.ts の successCandidatesOf）と同じ resultMatchesRow で照らす
// （別の行を指す成功を返さない）。ほかの反映先は照らさない
function changedInProject(t: ResolvedTarget, item: unknown, result: unknown, change: AfterChange): boolean {
  if (!t.byProject) return true;
  const project = afterTargetIdOf(t.path, item, result);
  if (project === null || projectOf(change.row) !== project) return false;
  return resultMatchesRow(result, change.row, t.rowField);
}

function sampleKey(entry: AfterEntry): string {
  return afterSampleKey(entry.write, entry.discriminator);
}

// 書き込みの定義の、この読み出しへの反映先の項目。書き込みが操作の表に無いか、この読み出しへの反映先が無ければ null
function writePathOf(ops: readonly OperationDef[], write: string, read: string): AfterPath | null {
  const target = ops.find((o) => o.name === write)?.after.find((a) => a.read === read);
  return target === undefined ? null : afterPathOf(target.target);
}

// 書いた後の記録の並びを、読み出しの見本へ先頭から当てはめる。一覧は normal の行に作った行を足し、変えた行を替えて足す行を足す。
// 1 件の読み出しは、見本のある最後の書き込みの見本を返す。見本が並びのとき、反映先の種類（afterKindOf）が create なら成功の結果の ID で引き、
// modify なら、反映先の項目の item の値が読み出しの対象の ID（targetId）と同じ見本を引く（入力で ID を指定した作成で、別の ID の見本を返さない）。
// 書き込みが操作の表に無ければ先頭を返す。当てはまる見本が 1 つも無ければ null。
// project はプロジェクト別の見本（byProject）から元の一覧を選んだときのプロジェクトの ID で、そのときは project_id が同じ行だけを足し、替える
// （別のプロジェクトに作った行や、別のプロジェクトの行へ替える見本を、このプロジェクトの一覧に混ぜない）
function applyAfter(
  doc: DummyDoc,
  op: OperationDef,
  base: unknown,
  entries: readonly AfterEntry[],
  ops: readonly OperationDef[],
  targetId: string,
  project: string | null,
): unknown | null {
  const found = entries.flatMap((e) => {
    const sample = doc.after[sampleKey(e)];
    return sample === undefined ? [] : [{ e, sample }];
  });
  if (found.length === 0) return null;
  if (op.verb !== "list") return afterItemOf(found.at(-1), ops, op.name, targetId);
  return afterListOf(base, found, op, project);
}

type FoundAfter = { e: AfterEntry; sample: DummyDoc["after"][string] };

// 1 件の読み出しに、見本のある最後の書き込みの見本を当てはめる
function afterItemOf(last: FoundAfter | undefined, ops: readonly OperationDef[], read: string, targetId: string): unknown | null {
  if (last === undefined) return null;
  const { e, sample } = last;
  if (!Array.isArray(sample)) {
    const change = e.kind === "modify" ? sample[e.rowId] : undefined;
    return isChange(change) ? change.row : null;
  }
  const path = writePathOf(ops, e.write, read);
  if (path === null) return sample[0] ?? null;
  if (afterKindOf(false, path, sample) === "modify") return targetedSampleOf(sample, path, targetId);
  return e.kind === "create" ? createdSampleOf(sample, e.resultId, createdIdsOf(false, null, path).seen) : null;
}

// 一覧の normal の行に、作った行を足し、変えた行を替えて足す行を足す。project があれば、そのプロジェクトの行だけを足し、替える
function afterListOf(base: unknown, found: readonly FoundAfter[], op: OperationDef, project: string | null): unknown | null {
  if (!isRow(base) || !Array.isArray(base["items"])) return null;
  const rowField = listRowIdFieldOf(op);
  const belongs = (row: unknown) => project === null || projectOf(row) === project;
  let rows: unknown[] = [...base["items"]];
  for (const { e, sample } of found) {
    if (e.kind === "create" && Array.isArray(sample)) {
      const row = createdSampleOf(sample, e.resultId, (s) => rowIdOf(s, rowField));
      if (row !== null && belongs(row)) rows.push(row);
    } else if (e.kind === "modify" && !Array.isArray(sample)) {
      const change = sample[e.rowId];
      if (!isChange(change) || !belongs(change.row)) continue;
      rows = rows.map((r) => (rowIdOf(r, rowField) === e.rowId ? change.row : r));
      if ("appended" in change && belongs(change.appended)) rows.push(change.appended);
    }
  }
  return { ...base, items: rows };
}

// 読み出しの見本の選び方（設計の「ダミーのクエリパラメータ」の選択順の表の 5・6 行）
function pickRead(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, index: number, ops: readonly OperationDef[]): Reply {
  let base: unknown;
  let project: string | null = null;
  const projects = isRow(item) ? item["project_ids"] : undefined;
  if (doc.byProject !== null && Array.isArray(projects) && projects.length === 1) {
    project = String(projects[0]);
    const sample = doc.byProject[project];
    if (sample === undefined || sample.length === 0) return { status: 200, body: NOT_FOUND };
    base = sample[index % sample.length];
  } else {
    const from = doc.byRole === null ? doc.normal : doc.byRole[pick.role];
    if (from.length === 0) return UNAVAILABLE;
    base = from[index % from.length];
  }
  // 対象の ID は、プロジェクト別の見本を選んだならそのプロジェクトの ID を先に、続けてアイテムの文字列の項目のどれか。記録のある最初の組を使う
  const strings = isRow(item) ? Object.values(item).filter((v): v is string => typeof v === "string") : [];
  const ids = project === null ? strings : [project, ...strings];
  // アイテムに対象の ID が無い一覧（本人の所属を返す teams.list など）は、その読み出しのすべての組の記録を当てる。
  // 行を作った組（作ったチームの ID など）をアイテムで指せないため、組で引くと書いた後の行が出ない
  if (ids.length === 0 && op.verb === "list") {
    const applied = applyAfter(doc, op, base, pick.afterAll(op.name), ops, "", null);
    return { status: 200, body: applied ?? base };
  }
  for (const id of ids) {
    const entries = pick.after(op.name, id);
    if (entries.length === 0) continue;
    const applied = applyAfter(doc, op, base, entries, ops, id, project);
    if (applied !== null) return { status: 200, body: applied };
  }
  return { status: 200, body: base };
}

// 書き込みの見本の選び方。冪等の鍵の成功済み・failure・拒む見本（refusals）・empty・成功の順に当てはめる。
// 成功の結果は、アイテムの判別値で決めた候補（after-pool.ts の successCandidatesOf。生成の照らしと同じ規則）から選ぶ。
// 行を作る反映先を持つアイテムは、候補の先頭から、使われていない（usedResult。反映先の組の作った記録と、同じ要求の前のアイテムが作った結果に無い）最初の結果を返し、
// 無ければ要求全体の 503（候補は見本の上限 AFTER_ROWS 件まで。生成の照らしが照らす件数）。冪等の再送と失敗したアイテムは使ったものに数えない。
// 既にある対象を変えるだけのアイテムは、候補から要求の中の位置で選ぶ
function pickWrite(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, at: WriteAt, ctx: DummyContext): Reply {
  const { index, created, fingerprint } = at;
  const key = keyOf(item);
  const check = replayCheckOf(pick, op, key, fingerprint, isResultOnly(op, item));
  if (check?.kind === "replay") return { status: 200, body: withoutOnceOnly(check.result, op.onceOnly) };
  if (check?.kind === "reused") return { status: 200, body: KEY_REUSED };
  if (check?.kind === "unknown") return { status: 200, body: RESULT_UNKNOWN };
  if (pick.failure !== null) {
    const code = pick.failure === "in_progress_stuck" ? "in_progress" : pick.failure;
    const failure = doc.failures.find((f) => f.reason === code);
    const settles = pick.failure === "in_progress" && key !== null && pick.attempt(key) > 1;
    if (failure !== undefined && !settles) return { status: 200, body: failure };
  }
  // 今の状態が照合の値と食い違う見本の対象は、その理由の失敗を返す
  const refusal = refusalOf(op, doc.refusals, item);
  const refused = refusal === null ? undefined : doc.failures.find((f) => f.reason === refusal);
  if (refused !== undefined) return { status: 200, body: refused };
  if (pick.scenario === "empty" && doc.empty !== null) return { status: 200, body: doc.empty };
  if (doc.normal.length === 0) return UNAVAILABLE;
  const { creates, targets, pool } = successCandidatesOf(op, item, doc.normal, readOfContext(ctx));
  if (!creates) return pool.length === 0 ? UNAVAILABLE : { status: 200, body: pool[index % pool.length] };
  const position = pool.findIndex((_, p) => !usedResult(op, item, targets, pick, created, pool, p));
  return position < 0 ? UNAVAILABLE : { status: 200, body: pool[position] };
}

// pickDummy の、要求の中の位置と前のアイテムの結果。index は要求の中の位置、created は同じ要求の前のアイテムが組ごとに新しく作った結果の ID、
// ops は操作の表（既定は OPERATIONS）、docs は反映先の読み出しのダミー（既定は空で、反映先の見本を並びとみなす）、
// fingerprint はアイテムの指紋（replayFingerprintOf。冪等の鍵の再送の記録があるときに照らす）
export type PickAt = { index?: number; created?: CreatedInRequest; ops?: readonly OperationDef[]; docs?: DummyTable; fingerprint?: string };

type WriteAt = { index: number; created: CreatedInRequest; fingerprint: string | undefined };

// 要素 1 件に返すものを、生成したダミーの見本から選ぶ（設計の「ダミーのクエリパラメータ」の選択順）。
// 要求全体の誤りは status が 200 でない値で返す。値を作らず、行を絞らず、見本の値を書き換えない（1 回だけ返す値の null を除く）。
// つながっていないとき（選択順の 1 行目）は送り手が扱う
export function pickDummy(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, at: PickAt = {}): Reply {
  const index = at.index ?? 0;
  const ctx: DummyContext = { ops: at.ops ?? NO_CONTEXT.ops, docs: at.docs ?? NO_CONTEXT.docs };
  if (pick.scenario === "error") return UNAVAILABLE;
  if (pick.scenario === "notFound") return { status: 200, body: NOT_FOUND };
  if (op.access === "write") return pickWrite(doc, op, item, pick, { index, created: at.created ?? NONE_CREATED, fingerprint: at.fingerprint }, ctx);
  if (pick.scenario === "empty") {
    if (doc.empty !== null) return { status: 200, body: doc.empty };
    return doc.normal.length === 0 ? UNAVAILABLE : { status: 200, body: doc.normal[index % doc.normal.length] };
  }
  return pickRead(doc, op, item, pick, index, ctx.ops);
}

// 生成したダミーから、要求の各要素に結果を 1 件ずつ組んで返す。選び方は要求ごとに読む。
// つながっていなければ fetch と同じく TypeError で送らず、要素の 1 つでも要求全体の誤りならその誤りを返す。
// ops は操作の表で、テストは同じ defineOperation で組んだ操作の表を渡せる
export function createDummyTransport<N extends string>(
  dummies: Readonly<Record<N, DummyDoc | null>>,
  pick: () => DummyPick,
  ops: readonly OperationDef[] = OPERATIONS,
): Transport {
  const table = dummies as DummyTable;
  requireRowFields({ ops, docs: table });
  return async (op, items) => {
    const now = pick();
    if (now.offline) throw new TypeError("ダミーのつながりが無い");
    // 本文の誤り（同じ対象の重なり・数の上限）は、API と同じ検査で要求全体の 400 にする。冪等の鍵の照らしより先に効く
    const fault = bodyFaultOf(items, op);
    if (fault !== null) return requestProblem(fault.reason, fault.capacity);
    const doc = table[op.name] ?? null;
    if (doc === null) return UNAVAILABLE;
    const ctx: DummyContext = { ops, docs: table };
    // 作った結果の ID は、成功して新しく作ったアイテム（冪等の再送でも失敗でもないもの）の、行を作る反映先（afterKindOf が create）の組
    // （読み出しの名前・対象の ID）ごとに足す。既にある対象を変える反映先は足さない
    const createdIds = new Map<string, Set<string>>();
    const pairKey = (read: string, id: string) => JSON.stringify([read, id]);
    const created: CreatedInRequest = (read, id) => createdIds.get(pairKey(read, id)) ?? NO_IDS;
    // 同じ要求の前のアイテムが成功した冪等の鍵。同じ鍵と同じ中身のアイテムは本文の重なり（bodyFaultOf）で先に断つため、
    // 同じ鍵の後のアイテムは中身が違うものだけで、422 を返す
    const settled = new Set<string>();
    // 前の要求で確定した結果（冪等の鍵の再送）を返したアイテムの位置。同じ鍵で中身の違うアイテムは再送に数えず、422 の失敗として全部か無かに効く
    const replayedAt = new Set<number>();
    // 冪等の鍵の再送を照らす指紋。API と同じ規則（replayFingerprintOf）で、digest が非同期のため選ぶ前にまとめて求める
    const fingerprints = op.access === "write" ? await Promise.all(items.map((item) => replayFingerprintOf(op, item))) : [];
    const replies = items.map((item, i): Reply => {
      const key = op.idempotencyKey ? keyOf(item) : null;
      if (key !== null && settled.has(key)) return { status: 200, body: KEY_REUSED };
      const fingerprint = fingerprints[i];
      const replayed = replayCheckOf(now, op, key, fingerprint, isResultOnly(op, item))?.kind === "replay";
      if (replayed) replayedAt.add(i);
      const reply = pickDummy(doc, op, item, now, { index: i, created, ops, docs: table, fingerprint });
      // 成功を返す書き込みが、変えた後の見本の無い行を指すなら、成功を返さずに要求全体の 503 にする（再読み込みで反映されない成功を返さない）
      const succeeded = op.access === "write" && reply.status === 200 && isOk(reply.body);
      if (succeeded && lacksChangedRow(ctx, op, item, reply.body)) return UNAVAILABLE;
      if (succeeded && key !== null) settled.add(key);
      if (succeeded && !replayed) {
        for (const t of resolvedTargetsOf(op, item, readOfContext(ctx))) {
          if (t.kind !== "create") continue;
          const id = afterTargetIdOf(t.path, item, reply.body);
          if (id === null) continue;
          // 作る ID を取れない反映先（usedResult が件数で位置を決めるもの）は、要求の中の位置を印にして件数だけを数える
          const made = madeIdOf(t, reply.body) ?? `\u0000${i}`;
          createdIds.set(pairKey(t.read, id), new Set([...created(t.read, id), made]));
        }
      }
      return reply;
    });
    const failed = replies.find((r) => r.status !== 200);
    if (failed !== undefined) return failed;
    const bodies = replies.map((r) => r.body);
    // 全部か無かの操作は、今回のアイテムが 1 つでも失敗すれば今回の書き込みをすべて確定せず、成功したはずのアイテムに 409 not_applied を返す。
    // 前の要求で確定した結果（冪等の鍵の再送）は、ほかのアイテムの失敗によらずそのまま返す（API の allOrNothing と同じ unappliedOnFailure で組む）
    if (op.allOrNothing === null) return { status: 200, body: bodies };
    return { status: 200, body: unappliedOnFailure<unknown>(bodies, isOk, (i) => replayedAt.has(i), NOT_APPLIED) ?? bodies };
  };
}
