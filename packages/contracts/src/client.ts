import { z } from "zod";
import { unappliedOnFailure } from "./all-or-nothing.ts";
import {
  type AfterChange,
  type AfterKind,
  afterKindOf,
  type AfterPath,
  afterPathOf,
  afterSampleKey,
  type AfterTarget,
  afterTargetIdOf,
  createdIdsOf,
  AFTER_ROWS,
  isPending,
  type ItemOf,
  listRowIdFieldOf,
  type OperationDef,
  type ResultOf,
  resultItemFieldOf,
  resultSchemaOf,
  rowIdOf,
  withoutOnceOnly,
} from "./operation.ts";
import { OPERATIONS } from "./operations/index.ts";
import { itemFailureOf, requestProblem, requestProblemOf } from "./reasons.ts";
import { bodyFaultOf, canonicalJson } from "./request-body.ts";

// 画面とテストが操作を呼ぶ口と、生成したダミーを返す送り手（設計の決定 16）。
// 画面の外のコードのため、zod と操作の表だけを読み、React・DOM・node: の組み込みを import しない

export type Transport = (op: OperationDef, items: readonly unknown[]) => Promise<{ status: number; body: unknown }>;

export type DummyScenario = "normal" | "empty" | "error" | "slow" | "notFound";

export type DummyFailure = { ok: false; status: number; reason: string };

// generated/dummy/<操作>.json の形。normal と failures は送り手が要素ごとに 1 件を選ぶ元の並び。
// byRole は席の役割ごとの normal、byProject はプロジェクトの ID ごとの一覧、after は書いた後の読み出しの見本（鍵は操作の定義の examples.after と同じ）
export type DummyDoc = {
  operation: string;
  normal: unknown[];
  empty: unknown;
  edge: unknown[];
  failures: DummyFailure[];
  byRole: { owner: unknown[]; member: unknown[] } | null;
  after: Record<string, unknown[] | Record<string, AfterChange>>;
  byProject: Record<string, unknown[]> | null;
};

export type DummyRole = "owner" | "member";

// 書いた後の記録の 1 件。行を作る書き込みは組の中での何件目か（1 から）と成功の結果の ID、既にある行を変える書き込みは変える行の ID を持つ。
// 読み出しの側は、作った行の見本を成功の結果の ID で引く（結果の ID ごとに記録する組では、組の中の何件目かはいつも 1 のため）
export type AfterEntry = { write: string; discriminator?: string } & ({ kind: "create"; nth: number; resultId: string } | { kind: "modify"; rowId: string });

// 要求ごとの見本の選び方。after は読み出しの名前と対象の ID の組の記録の並び（成功した順）、attempt は冪等の鍵ごとの今の送信が何回目か（1 から）、
// replay は操作の名前と冪等の鍵の組で前の要求が確定したときの再送の記録（dummyReplayOf が作るもの。無ければ null）を返す。API と同じく操作ごとに照らすため、
// 別の操作が同じ鍵で確定した結果は返さない。記録と数えは呼び手（ダミーのクライアント）が持つ
export type DummyPick = {
  scenario: DummyScenario;
  role: DummyRole;
  failure: string | null;
  offline: boolean;
  after: (op: string, targetId: string) => readonly AfterEntry[];
  attempt: (key: string) => number;
  replay: (op: string, key: string) => DummyReplay | null;
};

// 操作の名前と冪等の鍵の組で前の要求が確定したときの再送の記録。アイテムそのものは持たず、照合に使う指紋（fingerprint）と、
// 1 回だけ返す値（onceOnly）の場所を null にした成功の結果（result）だけを持つ。呼び手はこれを端末に残してよい
export type DummyReplay = { fingerprint: string; result: unknown };

// アイテムの指紋。キーの順によらない JSON（canonicalJson）の、64 ビットの FNV-1a を 16 進で書いたもの。
// ダミーの再送の照合だけに使い、元の値を取り出せない形で記録に残すための値で、改ざんへの強さは求めない
export function replayFingerprintOf(item: unknown): string {
  const text = canonicalJson(item);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

// 確定した書き込みの、端末に残す再送の記録。アイテムに秘密の値を含む操作（secretInput）は記録に残さず null を返す
// （呼び手は記録しない。同じ冪等の鍵の送り直しは新しい要求として扱われる）
export function dummyReplayOf(op: OperationDef, item: unknown, result: unknown): DummyReplay | null {
  if (op.secretInput) return null;
  return { fingerprint: replayFingerprintOf(item), result: withoutOnceOnly(result, op.onceOnly) };
}

export type RequestFailure = { ok: false; status: number; reason: string };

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
        return problem === null ? RESPONSE_INVALID : { ok: false, status: res.status, reason: problem.reason };
      }
      if (isPending(op.result) || !Array.isArray(res.body) || res.body.length !== items.length) return RESPONSE_INVALID;
      const parsed = z.array(resultSchemaOf(op)).safeParse(res.body);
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

type Reply = { status: number; body: unknown };
type Row = Record<string, unknown>;
type DummyTable = Readonly<Record<string, DummyDoc | null | undefined>>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyOf(item: unknown): string | null {
  return isRow(item) && typeof item["idempotency_key"] === "string" ? item["idempotency_key"] : null;
}

function isOk(body: unknown): boolean {
  return isRow(body) && body["ok"] === true;
}

// 冪等の鍵の照らし。API と同じく、同じ操作の同じ鍵で前の要求が確定したアイテムと、キーの順によらず同じ中身（指紋が同じ）のときだけ再送（replay）とし、
// 中身が違えば idempotency_key_reused（reused）にする。その操作で確定した結果が無ければ null（別の操作の同じ鍵は新しい要求として扱う）
type ReplayCheck = { kind: "replay"; result: unknown } | { kind: "reused" } | null;

function replayCheckOf(pick: DummyPick, op: OperationDef, key: string | null, item: unknown): ReplayCheck {
  if (key === null) return null;
  const saved = pick.replay(op.name, key);
  if (saved === null) return null;
  return saved.fingerprint === replayFingerprintOf(item) ? { kind: "replay", result: saved.result } : { kind: "reused" };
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

// 書き込みのアイテムの判別値（反映先が判別の鍵を持たなければ undefined）
function discriminatorOf(item: unknown, key: string | undefined): string | undefined {
  if (key === undefined || !isRow(item)) return undefined;
  const value = item[key];
  return value === undefined ? undefined : String(value);
}

type ResolvedTarget = { read: string; path: AfterPath; kind: AfterKind };

// 書き込みの反映先ごとの、解いた項目と種類（afterKindOf）。種類は、そのアイテムの判別値の、読み出しの側の書いた後の見本の形で決める。
// 読み出しのダミーか見本が無ければ、見本を並びとみなす
function targetsOf(op: OperationDef, item: unknown, ctx: DummyContext): ResolvedTarget[] {
  return op.after.flatMap((a): ResolvedTarget[] => {
    const path = afterPathOf(a.target);
    if (path === null) return [];
    const list = isListRead(ctx.ops, a.read);
    const sample = ctx.docs[a.read]?.after[afterSampleKey(op.name, discriminatorOf(item, a.discriminator))] ?? [];
    return [{ read: a.read, path, kind: afterKindOf(list, path, sample) }];
  });
}

// 同じ要求の前のアイテムが、読み出しの名前と対象の ID の組ごとに新しく作った件数
export type CreatedInRequest = (read: string, id: string) => number;

const NONE_CREATED: CreatedInRequest = () => 0;

// その書き込みが既に作った件数。行を作る反映先（種類が create）だけを数え、既にある対象を変える反映先は数えない。
// アイテムから取れる組は、組ごとの作った記録の数と、同じ要求の前のアイテムがその組に作った件数の和。
// 成功の結果から取れる組は、成功の結果の見本のうち、その結果の ID の組に作った記録があるか同じ要求の前のアイテムが作ったものの数。
// 多いほうを返し、行を作る反映先が無ければ -1
function createdCountOf(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, created: CreatedInRequest, ctx: DummyContext): number {
  const createsOf = (read: string, id: string) => pick.after(read, id).filter((e) => e.kind === "create" && e.write === op.name).length;
  const counts = targetsOf(op, item, ctx)
    .filter((t) => t.kind === "create")
    .map(({ read, path }) => {
      if (path.side === "item") {
        const id = afterTargetIdOf(path, item, null);
        return id === null ? 0 : createsOf(read, id) + created(read, id);
      }
      return doc.normal.filter((result) => {
        const id = afterTargetIdOf(path, item, result);
        return id !== null && (created(read, id) > 0 || createsOf(read, id) > 0);
      }).length;
    });
  return counts.length === 0 ? -1 : Math.max(...counts);
}

// 既にある行を変える書き込みの、変える行の ID。操作の定義が示す項目だけから取り、アイテムのほかの ID の項目は見ない。
// 1 件の読み出しは反映先の項目の値（item.<項目> はアイテムの、result.item.<項目> は成功の結果の item の値）、
// 一覧は一覧の操作の定義の行自身の ID の項目（listRowIdFieldOf）と同じ名前のアイテムの項目の値（取り下げならアイテムの message_id）。取れなければ null
export function changedRowIdOf(ops: readonly OperationDef[], target: AfterTarget, item: unknown, result: unknown = null): string | null {
  if (!isRow(item)) return null;
  const path = afterPathOf(target.target);
  if (!isListRead(ops, target.read)) return path === null ? null : afterTargetIdOf(path, item, result);
  return rowIdOf(item, rowFieldOf(ops, target.read));
}

// 既にある対象を変える 1 件の読み出しの、並びの見本のうち、反映先の項目の item の値が対象の ID（targetId）と同じもの。無ければ null。
// 読み出し（applyAfter）と書き込みの成功の検査（lacksChangedRow）が同じ条件で引く
function targetedSampleOf(sample: readonly unknown[], path: AfterPath, targetId: string): unknown | null {
  return sample.find((s) => resultItemFieldOf(s, path.field) === targetId) ?? null;
}

// 既にある対象を変える書き込みが、反映先の読み出しの変えた後の見本に無い対象を指すか。見本の上限で処理できない書き込みで、成功を返さない。
// 行の ID を鍵にした表は鍵で、1 件の読み出しの並びの見本（afterKindOf が modify）は読み出しと同じ targetedSampleOf で照らす。
// result は書き込みの成功の結果（反映先が result.item.<項目> のときの行の ID の取り元）
function lacksChangedRow(ctx: DummyContext, op: OperationDef, item: unknown, result: unknown): boolean {
  return op.after.some((a) => {
    const read = ctx.docs[a.read];
    const sample = read?.after[afterSampleKey(op.name, discriminatorOf(item, a.discriminator))];
    if (read == null || sample === undefined) return false;
    if (Array.isArray(sample)) {
      const path = afterPathOf(a.target);
      if (path === null || afterKindOf(isListRead(ctx.ops, a.read), path, sample) !== "modify") return false;
      const id = afterTargetIdOf(path, item, result);
      return id === null || targetedSampleOf(sample, path, id) === null;
    }
    const id = changedRowIdOf(ctx.ops, a, item, result);
    return id === null || !Object.hasOwn(sample, id) || !isChange(sample[id]);
  });
}

function sampleKey(entry: AfterEntry): string {
  return afterSampleKey(entry.write, entry.discriminator);
}

// 作った行の見本のうち、生成の照らし（checkAfter）が照らす ID の項目（createdIdsOf の seen）の値が成功の結果の ID と同じもの。
// 見本の本文や参照先の ID など、ほかの項目の値は見ない。checkAfter が、k 件目の見本が k 件目の成功の結果と同じ ID を持ち、結果の ID が重ならないことを保つ
function createdSampleOf(sample: readonly unknown[], resultId: string, idOf: (s: unknown) => string | null): unknown | null {
  return sample.find((s) => idOf(s) === resultId) ?? null;
}

// 書き込みの定義の、この読み出しへの反映先の項目。書き込みが操作の表に無いか、この読み出しへの反映先が無ければ null
function writePathOf(ops: readonly OperationDef[], write: string, read: string): AfterPath | null {
  const target = ops.find((o) => o.name === write)?.after.find((a) => a.read === read);
  return target === undefined ? null : afterPathOf(target.target);
}

// 書いた後の記録の並びを、読み出しの見本へ先頭から当てはめる。一覧は normal の行に作った行を足し、変えた行を替えて足す行を足す。
// 1 件の読み出しは、見本のある最後の書き込みの見本を返す。見本が並びのとき、反映先の種類（afterKindOf）が create なら成功の結果の ID で引き、
// modify なら、反映先の項目の item の値が読み出しの対象の ID（targetId）と同じ見本を引く（入力で ID を指定した作成で、別の ID の見本を返さない）。
// 書き込みが操作の表に無ければ先頭を返す。当てはまる見本が 1 つも無ければ null
function applyAfter(doc: DummyDoc, op: OperationDef, base: unknown, entries: readonly AfterEntry[], ops: readonly OperationDef[], targetId: string): unknown | null {
  const found = entries.flatMap((e) => {
    const sample = doc.after[sampleKey(e)];
    return sample === undefined ? [] : [{ e, sample }];
  });
  if (found.length === 0) return null;
  const list = op.verb === "list";
  if (!list) {
    const last = found.at(-1);
    if (last === undefined) return null;
    const { e, sample } = last;
    if (!Array.isArray(sample)) {
      const change = e.kind === "modify" ? sample[e.rowId] : undefined;
      return isChange(change) ? change.row : null;
    }
    const path = writePathOf(ops, e.write, op.name);
    if (path === null) return sample[0] ?? null;
    if (afterKindOf(false, path, sample) === "modify") return targetedSampleOf(sample, path, targetId);
    return e.kind === "create" ? createdSampleOf(sample, e.resultId, createdIdsOf(false, null, path).seen) : null;
  }
  if (!isRow(base) || !Array.isArray(base["items"])) return null;
  const rowField = listRowIdFieldOf(op);
  let rows: unknown[] = [...base["items"]];
  for (const { e, sample } of found) {
    if (e.kind === "create" && Array.isArray(sample)) {
      const row = createdSampleOf(sample, e.resultId, (s) => rowIdOf(s, rowField));
      if (row !== null) rows.push(row);
    } else if (e.kind === "modify" && !Array.isArray(sample)) {
      const change = sample[e.rowId];
      if (!isChange(change)) continue;
      rows = rows.map((r) => (rowIdOf(r, rowField) === e.rowId ? change.row : r));
      if ("appended" in change) rows.push(change.appended);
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
  for (const id of ids) {
    const entries = pick.after(op.name, id);
    if (entries.length === 0) continue;
    const applied = applyAfter(doc, op, base, entries, ops, id);
    if (applied !== null) return { status: 200, body: applied };
  }
  return { status: 200, body: base };
}

// 書き込みの見本の選び方。冪等の鍵の成功済み・failure・empty・成功の順に当てはめる。
// 行を作る反映先を持つ書き込みは、反映先の組の作った件数 k（同じ要求の前のアイテムがその組に新しく作った件数 created を含む）の次の成功の結果を返し、
// 見本の上限（AFTER_ROWS。生成の照らしが照らす件数）を超えれば要求全体の 503。冪等の再送と失敗したアイテムは created に数えない。既にある対象を変えるだけの書き込みは要求の中の位置で選ぶ
function pickWrite(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, index: number, created: CreatedInRequest, ctx: DummyContext): Reply {
  const key = keyOf(item);
  const check = replayCheckOf(pick, op, key, item);
  if (check?.kind === "replay") return { status: 200, body: withoutOnceOnly(check.result, op.onceOnly) };
  if (check?.kind === "reused") return { status: 200, body: KEY_REUSED };
  if (pick.failure !== null) {
    const code = pick.failure === "in_progress_stuck" ? "in_progress" : pick.failure;
    const failure = doc.failures.find((f) => f.reason === code);
    const settles = pick.failure === "in_progress" && key !== null && pick.attempt(key) > 1;
    if (failure !== undefined && !settles) return { status: 200, body: failure };
  }
  if (pick.scenario === "empty" && doc.empty !== null) return { status: 200, body: doc.empty };
  if (doc.normal.length === 0) return UNAVAILABLE;
  const made = createdCountOf(doc, op, item, pick, created, ctx);
  if (made < 0) return { status: 200, body: doc.normal[index % doc.normal.length] };
  const result = made < AFTER_ROWS ? doc.normal[made] : undefined;
  return result === undefined ? UNAVAILABLE : { status: 200, body: result };
}

// pickDummy の、要求の中の位置と前のアイテムの結果。index は要求の中の位置、created は同じ要求の前のアイテムが組ごとに新しく作った件数、
// ops は操作の表（既定は OPERATIONS）、docs は反映先の読み出しのダミー（既定は空で、反映先の見本を並びとみなす）
export type PickAt = { index?: number; created?: CreatedInRequest; ops?: readonly OperationDef[]; docs?: DummyTable };

// 要素 1 件に返すものを、生成したダミーの見本から選ぶ（設計の「ダミーのクエリパラメータ」の選択順）。
// 要求全体の誤りは status が 200 でない値で返す。値を作らず、行を絞らず、見本の値を書き換えない（1 回だけ返す値の null を除く）。
// つながっていないとき（選択順の 1 行目）は送り手が扱う
export function pickDummy(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, at: PickAt = {}): Reply {
  const index = at.index ?? 0;
  const ctx: DummyContext = { ops: at.ops ?? NO_CONTEXT.ops, docs: at.docs ?? NO_CONTEXT.docs };
  if (pick.scenario === "error") return UNAVAILABLE;
  if (pick.scenario === "notFound") return { status: 200, body: NOT_FOUND };
  if (op.access === "write") return pickWrite(doc, op, item, pick, index, at.created ?? NONE_CREATED, ctx);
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
  return async (op, items) => {
    const now = pick();
    if (now.offline) throw new TypeError("ダミーのつながりが無い");
    // 本文の誤り（同じ対象の重なり・数の上限）は、API と同じ検査で要求全体の 400 にする。冪等の鍵の照らしより先に効く
    const fault = bodyFaultOf(items, op);
    if (fault !== null) return requestProblem(fault);
    const doc = table[op.name] ?? null;
    if (doc === null) return UNAVAILABLE;
    const ctx: DummyContext = { ops, docs: table };
    // 新しく作った件数は、成功して新しく作ったアイテム（冪等の再送でも失敗でもないもの）の、行を作る反映先（afterKindOf が create）の組
    // （読み出しの名前・対象の ID）ごとに進める。既にある対象を変える反映先は進めない
    const createdCounts = new Map<string, number>();
    const pairKey = (read: string, id: string) => JSON.stringify([read, id]);
    const created: CreatedInRequest = (read, id) => createdCounts.get(pairKey(read, id)) ?? 0;
    // 同じ要求の前のアイテムが成功した冪等の鍵。同じ鍵と同じ中身のアイテムは本文の重なり（bodyFaultOf）で先に断つため、
    // 同じ鍵の後のアイテムは中身が違うものだけで、422 を返す
    const settled = new Set<string>();
    // 前の要求で確定した結果（冪等の鍵の再送）を返したアイテムの位置。同じ鍵で中身の違うアイテムは再送に数えず、422 の失敗として全部か無かに効く
    const replayedAt = new Set<number>();
    const replies = items.map((item, i): Reply => {
      const key = op.idempotencyKey ? keyOf(item) : null;
      if (key !== null && settled.has(key)) return { status: 200, body: KEY_REUSED };
      const replayed = replayCheckOf(now, op, key, item)?.kind === "replay";
      if (replayed) replayedAt.add(i);
      const reply = pickDummy(doc, op, item, now, { index: i, created, ops, docs: table });
      // 成功を返す書き込みが、変えた後の見本の無い行を指すなら、成功を返さずに要求全体の 503 にする（再読み込みで反映されない成功を返さない）
      const succeeded = op.access === "write" && reply.status === 200 && isOk(reply.body);
      if (succeeded && lacksChangedRow(ctx, op, item, reply.body)) return UNAVAILABLE;
      if (succeeded && key !== null) settled.add(key);
      if (succeeded && !replayed) {
        for (const t of targetsOf(op, item, ctx)) {
          if (t.kind !== "create") continue;
          const id = afterTargetIdOf(t.path, item, reply.body);
          if (id !== null) createdCounts.set(pairKey(t.read, id), created(t.read, id) + 1);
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
