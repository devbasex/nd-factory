import { z } from "zod";
import {
  type AfterChange,
  type AfterTarget,
  afterSampleKey,
  isPending,
  type ItemOf,
  type OperationDef,
  type ResultOf,
  resultSchemaOf,
  rowIdKeyOf,
  rowIdOf,
  withoutOnceOnly,
} from "./operation.ts";
import { OPERATIONS } from "./operations/index.ts";
import { requestProblemOf } from "./reasons.ts";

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
// replay は冪等の鍵の成功の結果（無ければ null）を返す。記録と数えは呼び手（ダミーのクライアント）が持つ
export type DummyPick = {
  scenario: DummyScenario;
  role: DummyRole;
  failure: string | null;
  offline: boolean;
  after: (op: string, targetId: string) => readonly AfterEntry[];
  attempt: (key: string) => number;
  replay: (key: string) => unknown | null;
};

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

const UNAVAILABLE = { status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } } as const;
const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;

type Reply = { status: number; body: unknown };
type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyOf(item: unknown): string | null {
  return isRow(item) && typeof item["idempotency_key"] === "string" ? item["idempotency_key"] : null;
}

// 書き込みの反映先の、アイテムから取れる対象の ID の組（読み出しの名前・対象の ID）
function itemTargetsOf(op: OperationDef, item: unknown): Array<[string, string]> {
  return op.after.flatMap((a): Array<[string, string]> => {
    const field = a.target.startsWith("item.") ? a.target.slice("item.".length) : null;
    const id = field !== null && isRow(item) ? item[field] : undefined;
    return typeof id === "string" ? [[a.read, id]] : [];
  });
}

// 反映先の対象の ID を成功の結果（result.item.<項目>）から取る組の、読み出しの名前と項目
function resultTargetsOf(op: OperationDef): Array<[string, string]> {
  return op.after.flatMap((a): Array<[string, string]> => (a.target.startsWith("result.item.") ? [[a.read, a.target.slice("result.item.".length)]] : []));
}

// 成功の結果の item の、その項目の文字列の値
function resultFieldOf(result: unknown, field: string): string | null {
  const item = isRow(result) ? result["item"] : undefined;
  const id = isRow(item) ? item[field] : undefined;
  return typeof id === "string" ? id : null;
}

// その書き込みが既に作った件数。アイテムから取れる組は組ごとの作った記録の数、成功の結果から取れる組は、
// 成功の結果の見本のうち、その結果の ID の組に作った記録があるものの数を数え、多いほうを返す
function createdCountOf(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick): number {
  const createdBy = (read: string, id: string) => pick.after(read, id).some((e) => e.kind === "create" && e.write === op.name);
  const counts = itemTargetsOf(op, item).map(([read, id]) => pick.after(read, id).filter((e) => e.kind === "create" && e.write === op.name).length);
  for (const [read, field] of resultTargetsOf(op)) {
    counts.push(
      doc.normal.filter((result) => {
        const id = resultFieldOf(result, field);
        return id !== null && createdBy(read, id);
      }).length,
    );
  }
  return counts.length === 0 ? -1 : Math.max(...counts);
}

// 一覧の行の ID の項目の名前（rowIdOf が値を取る項目）。一覧の normal の行か、変えた後の見本の行から取る
function listRowIdKeyOf(read: DummyDoc, table: Record<string, AfterChange>): string | null {
  const rows = [...read.normal.flatMap((r) => (isRow(r) && Array.isArray(r["items"]) ? r["items"] : [])), ...Object.values(table).map((c) => c.row)];
  for (const row of rows) {
    const key = rowIdKeyOf(row);
    if (key !== null) return key;
  }
  return null;
}

// 既にある行を変える書き込みの、変える行の ID。操作の定義が示す項目だけから取り、アイテムのほかの ID の項目は見ない。
// 1 件の読み出しは反映先の項目（item.<項目>）の値、一覧は一覧の行の ID の項目と同じ名前のアイテムの項目の値（取り下げならアイテムの message_id）。
// 取れなければ null
export function changedRowIdOf(read: DummyDoc, target: AfterTarget, table: Record<string, AfterChange>, item: unknown): string | null {
  if (!isRow(item)) return null;
  const field = read.operation.endsWith(".list") ? listRowIdKeyOf(read, table) : target.target.startsWith("item.") ? target.target.slice("item.".length) : null;
  const id = field === null ? undefined : item[field];
  return typeof id === "string" ? id : null;
}

// 書き込みのアイテムの判別値（反映先が判別の鍵を持たなければ undefined）
function discriminatorOf(item: unknown, key: string | undefined): string | undefined {
  if (key === undefined || !isRow(item)) return undefined;
  const value = item[key];
  return value === undefined ? undefined : String(value);
}

// 既にある行を変える書き込みが、反映先の読み出しの変えた後の見本に無い行を指すか。見本の上限で処理できない書き込みで、成功を返さない
function lacksChangedRow(table: Readonly<Record<string, DummyDoc | null | undefined>>, op: OperationDef, item: unknown): boolean {
  return op.after.some((a) => {
    const read = table[a.read];
    const sample = read?.after[afterSampleKey(op.name, discriminatorOf(item, a.discriminator))];
    if (read == null || sample === undefined || Array.isArray(sample)) return false;
    const id = changedRowIdOf(read, a, sample, item);
    return id === null || !Object.hasOwn(sample, id);
  });
}

function sampleKey(entry: AfterEntry): string {
  return afterSampleKey(entry.write, entry.discriminator);
}

// 作った行の見本のうち、成功の結果の ID を項目の値に持つもの（一覧は行、1 件の読み出しは結果の item の項目）。
// 生成の照らし（checkAfter）が、k 件目の見本が k 件目の成功の結果と同じ ID を持ち、結果の ID が重ならないことを保つ
function createdSampleOf(sample: readonly unknown[], resultId: string, list: boolean): unknown | null {
  const found = sample.find((s) => {
    const row = list ? s : isRow(s) ? s["item"] : undefined;
    return isRow(row) && Object.values(row).includes(resultId);
  });
  return found ?? null;
}

// 書いた後の記録の並びを、読み出しの見本へ先頭から当てはめる。一覧は normal の行に作った行を足し、変えた行を替えて足す行を足す。
// 1 件の読み出しは、見本のある最後の書き込みの見本を返す。作った行の見本は成功の結果の ID で引く。当てはまる見本が 1 つも無ければ null
function applyAfter(doc: DummyDoc, op: OperationDef, base: unknown, entries: readonly AfterEntry[]): unknown | null {
  const found = entries.flatMap((e) => {
    const sample = doc.after[sampleKey(e)];
    return sample === undefined ? [] : [{ e, sample }];
  });
  if (found.length === 0) return null;
  if (op.verb !== "list") {
    const last = found.at(-1);
    if (last === undefined) return null;
    const { e, sample } = last;
    if (Array.isArray(sample)) return e.kind === "create" ? createdSampleOf(sample, e.resultId, false) : (sample[0] ?? null);
    return e.kind === "modify" ? (sample[e.rowId]?.row ?? null) : null;
  }
  if (!isRow(base) || !Array.isArray(base["items"])) return null;
  let rows: unknown[] = [...base["items"]];
  for (const { e, sample } of found) {
    if (e.kind === "create" && Array.isArray(sample)) {
      const row = createdSampleOf(sample, e.resultId, true);
      if (row !== null) rows.push(row);
    } else if (e.kind === "modify" && !Array.isArray(sample)) {
      const change = sample[e.rowId];
      if (change === undefined) continue;
      rows = rows.map((r) => (rowIdOf(r) === e.rowId ? change.row : r));
      if ("appended" in change) rows.push(change.appended);
    }
  }
  return { ...base, items: rows };
}

// 読み出しの見本の選び方（設計の「ダミーのクエリパラメータ」の選択順の表の 5・6 行）
function pickRead(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, index: number): Reply {
  let base: unknown;
  const projects = isRow(item) ? item["project_ids"] : undefined;
  if (doc.byProject !== null && Array.isArray(projects) && projects.length === 1) {
    const sample = doc.byProject[String(projects[0])];
    if (sample === undefined || sample.length === 0) return { status: 200, body: NOT_FOUND };
    base = sample[index % sample.length];
  } else {
    const from = doc.byRole === null ? doc.normal : doc.byRole[pick.role];
    if (from.length === 0) return UNAVAILABLE;
    base = from[index % from.length];
  }
  // 対象の ID はアイテムの文字列の項目のどれか。記録のある最初の組を使う
  const ids = isRow(item) ? Object.values(item).filter((v): v is string => typeof v === "string") : [];
  for (const id of ids) {
    const entries = pick.after(op.name, id);
    if (entries.length === 0) continue;
    const applied = applyAfter(doc, op, base, entries);
    if (applied !== null) return { status: 200, body: applied };
  }
  return { status: 200, body: base };
}

// 書き込みの見本の選び方。冪等の鍵の成功済み・failure・empty・成功の順に当てはめる。
// 行を作る書き込みは、反映先の組の作った件数 k と、同じ要求の前のアイテムが新しく作った件数 created の和の次の成功の結果を返し、
// 見本の上限を超えれば要求全体の 503。冪等の再送と失敗したアイテムは created に数えない
function pickWrite(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, index: number, created: number): Reply {
  const key = keyOf(item);
  if (key !== null) {
    const replayed = pick.replay(key);
    if (replayed !== null) return { status: 200, body: withoutOnceOnly(replayed, op.onceOnly) };
  }
  if (pick.failure !== null) {
    const code = pick.failure === "in_progress_stuck" ? "in_progress" : pick.failure;
    const failure = doc.failures.find((f) => f.reason === code);
    const settles = pick.failure === "in_progress" && key !== null && pick.attempt(key) > 1;
    if (failure !== undefined && !settles) return { status: 200, body: failure };
  }
  if (pick.scenario === "empty" && doc.empty !== null) return { status: 200, body: doc.empty };
  if (doc.normal.length === 0) return UNAVAILABLE;
  const made = createdCountOf(doc, op, item, pick);
  if (made < 0) return { status: 200, body: doc.normal[index % doc.normal.length] };
  const result = doc.normal[made + created];
  return result === undefined ? UNAVAILABLE : { status: 200, body: result };
}

// 要素 1 件に返すものを、生成したダミーの見本から選ぶ（設計の「ダミーのクエリパラメータ」の選択順）。
// 要求全体の誤りは status が 200 でない値で返す。値を作らず、行を絞らず、見本の値を書き換えない（1 回だけ返す値の null を除く）。
// つながっていないとき（選択順の 1 行目）は送り手が扱う。index は要求の中の位置、created は同じ要求の前のアイテムが新しく作った件数
export function pickDummy(doc: DummyDoc, op: OperationDef, item: unknown, pick: DummyPick, index = 0, created = 0): Reply {
  if (pick.scenario === "error") return UNAVAILABLE;
  if (pick.scenario === "notFound") return { status: 200, body: NOT_FOUND };
  if (op.access === "write") return pickWrite(doc, op, item, pick, index, created);
  if (pick.scenario === "empty") {
    if (doc.empty !== null) return { status: 200, body: doc.empty };
    return doc.normal.length === 0 ? UNAVAILABLE : { status: 200, body: doc.normal[index % doc.normal.length] };
  }
  return pickRead(doc, op, item, pick, index);
}

// 生成したダミーから、要求の各要素に結果を 1 件ずつ組んで返す。選び方は要求ごとに読む。
// つながっていなければ fetch と同じく TypeError で送らず、要素の 1 つでも要求全体の誤りならその誤りを返す
export function createDummyTransport<N extends string>(dummies: Readonly<Record<N, DummyDoc | null>>, pick: () => DummyPick): Transport {
  const table = dummies as Readonly<Record<string, DummyDoc | null | undefined>>;
  return async (op, items) => {
    const now = pick();
    if (now.offline) throw new TypeError("ダミーのつながりが無い");
    const doc = table[op.name] ?? null;
    if (doc === null) return UNAVAILABLE;
    // 新しく作った件数は、成功して新しく作ったアイテム（冪等の再送でも失敗でもないもの）だけで進める
    let created = 0;
    const replies = items.map((item, i) => {
      const key = keyOf(item);
      const replayed = key !== null && now.replay(key) !== null;
      const reply = pickDummy(doc, op, item, now, i, created);
      // 成功を返す書き込みが、変えた後の見本の無い行を指すなら、成功を返さずに要求全体の 503 にする（再読み込みで反映されない成功を返さない）
      const succeeded = op.access === "write" && reply.status === 200 && isRow(reply.body) && reply.body["ok"] === true;
      if (succeeded && lacksChangedRow(table, op, item)) return UNAVAILABLE;
      if (succeeded && !replayed) created += 1;
      return reply;
    });
    const failed = replies.find((r) => r.status !== 200);
    return failed ?? { status: 200, body: replies.map((r) => r.body) };
  };
}
