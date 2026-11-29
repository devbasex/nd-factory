import {
  AFTER_ROWS,
  type AfterChange,
  type AfterKind,
  afterKindOf,
  type AfterPath,
  afterPathOf,
  afterSampleKey,
  type AfterTarget,
  afterTargetIdOf,
  createdIdsOf,
  type DiscriminatorValue,
  type OperationDef,
  PROJECT_FIELD,
  projectOf,
  resultItemFieldOf,
  resultMatchesRow,
  rowIdOf,
} from "./operation.ts";

// 書き込みのアイテムごとに、反映先の種類（行を作るか、既にある行を変えるか）と、ダミーが返せる成功の結果の候補を決める規則。
// ダミーの選び方（client.ts の pickWrite）と生成の照らし（scripts/artifacts.ts の checkAfter）が、この 1 か所の規則を使う。
// 反映先の種類は、アイテムの判別値の見本で決める（操作全体ではなく、判別値ごとに作るか変えるかが変わる）

// 反映先の読み出しの側の材料。ダミーは生成したダミーから、生成の照らしは操作の定義の見本から組む
type AfterRead = {
  list: boolean;
  rowField: string | null;
  after: Readonly<Record<string, unknown[] | Record<string, AfterChange>>>;
  byProject: Readonly<Record<string, unknown[]>> | null;
};

export type AfterReadOf = (read: string) => AfterRead | undefined;

// 反映先 1 つを、アイテムの判別値で解いたもの。sample はその判別値の書いた後の見本（無ければ undefined）。
// kind は見本の形で決め、見本が無ければ空の並びとみなす（afterKindOf）
export type ResolvedTarget = {
  target: AfterTarget;
  read: string;
  path: AfterPath;
  kind: AfterKind;
  list: boolean;
  rowField: string | null;
  sample: unknown[] | Record<string, AfterChange> | undefined;
  byProject: boolean;
};

function isRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isChange(value: unknown): value is AfterChange {
  return isRow(value) && "row" in value;
}

// 書き込みのアイテムの判別値（反映先が判別の鍵を持たなければ undefined）
// 値の型は変えない（数の 1 と文字列の "1" は別の見本を引く）。オブジェクトなど判別の鍵が取りえない値は文字列にする（どの見本の名前にも当たらない）
function discriminatorOf(item: unknown, key: string | undefined): DiscriminatorValue | undefined {
  if (key === undefined || !isRow(item)) return undefined;
  const value = item[key];
  if (value === undefined) return undefined;
  return value === null || ["string", "number", "bigint", "boolean"].includes(typeof value) ? (value as DiscriminatorValue) : String(value);
}

// 書き込みの反映先を、アイテムの判別値で解く。読み出しの材料が無い反映先は、一覧かを名前で決め、見本を持たないものとみなす
export function resolvedTargetsOf(write: OperationDef, item: unknown, readOf: AfterReadOf): ResolvedTarget[] {
  return write.after.flatMap((target): ResolvedTarget[] => {
    const path = afterPathOf(target.target);
    if (path === null) return [];
    const read = readOf(target.read);
    const list = read?.list ?? target.read.endsWith(".list");
    const sample = read?.after[afterSampleKey(write.name, discriminatorOf(item, target.discriminator))];
    return [
      {
        target,
        read: target.read,
        path,
        kind: afterKindOf(list, path, sample ?? []),
        list,
        rowField: read?.rowField ?? null,
        sample,
        byProject: list && path.field === PROJECT_FIELD && (read?.byProject ?? null) !== null,
      },
    ];
  });
}

// 既にある行を変える反映先の、変える行の ID。操作の定義が示す項目だけから取り、アイテムのほかの ID の項目は見ない。
// 一覧は、一覧の操作の定義の行自身の ID の項目（rowField。listRowIdFieldOf）と同じ名前のアイテムの項目の値（取り下げならアイテムの message_id）。
// 生成の照らしは、書き込みの入力の形がこの項目を必ずある文字列として持つかを照らす。
// 1 件の読み出しは反映先の項目の値（item.<項目> はアイテムの、result.item.<項目> は成功の結果の item の値）。取れなければ null。
// ダミーの候補の絞り込み（successCandidatesOf）・成功の検査（client.ts の lacksChangedRow）・生成の照らしが、この取り方を使う
export function changedRowIdOf(t: ResolvedTarget, item: unknown, result: unknown = null): string | null {
  if (!isRow(item)) return null;
  return t.list ? rowIdOf(item, t.rowField) : afterTargetIdOf(t.path, item, result);
}

// 作った行の見本のうち、生成の照らしが照らす ID の項目（idOf）の値が成功の結果の ID と同じもの
export function createdSampleOf(sample: readonly unknown[], resultId: string, idOf: (s: unknown) => string | null): unknown | null {
  return sample.find((s) => idOf(s) === resultId) ?? null;
}

// プロジェクト別の一覧へ、プロジェクトの ID を反映先にして行を作る書き込みの、作った行の見本（成功の結果の行の ID で引く）が、そのプロジェクトの行か。
// 違えば読み直しでその行を一覧に足せない（ダミーの読み出しは別のプロジェクトの行を混ぜない）ため、成功を返さない
export function createdInProject(sample: readonly unknown[], rowField: string | null, result: unknown, project: string | null): boolean {
  const resultId = rowField === null ? null : resultItemFieldOf(result, rowField);
  if (project === null || resultId === null) return false;
  const row = createdSampleOf(sample, resultId, (s) => rowIdOf(s, rowField));
  return row !== null && projectOf(row) === project;
}

// 行を作る反映先の、成功の結果が作る ID（一覧は行自身の ID、1 件の読み出しは反映先の項目の値）。取れなければ null
export function madeIdOf(t: ResolvedTarget, result: unknown): string | null {
  return createdIdsOf(t.list, t.rowField, t.path).made(result);
}

// アイテムについて、ダミーが返せる成功の結果の候補。creates は、このアイテムの判別値の反映先に行を作るもの（kind が create）があるか。
// - 行を作る反映先があれば、候補は results の先頭の AFTER_ROWS 件（生成の照らしが照らす件数）。プロジェクト別の一覧へ item.project_id で作る反映先があれば、
//   作った行の見本がそのプロジェクトの行である結果だけに絞る
// - 行を作る反映先が無ければ、候補は results の全体
// - どちらも続けて、プロジェクト別の一覧で既にある行を変える反映先があれば、変えた後の行と食い違わない結果（resultMatchesRow）だけに絞る
// ダミーは、行を作る候補からは使っていない最初の結果を、変えるだけの候補からは要求の中の位置で選ぶ。生成の照らしは、変えた後の行ごとに候補が空でないかを照らす
export function successCandidatesOf(
  write: OperationDef,
  item: unknown,
  results: readonly unknown[],
  readOf: AfterReadOf,
): { creates: boolean; targets: ResolvedTarget[]; pool: unknown[] } {
  const targets = resolvedTargetsOf(write, item, readOf);
  const creates = targets.some((t) => t.kind === "create");
  let pool = creates ? results.slice(0, AFTER_ROWS) : [...results];
  for (const t of targets) {
    if (t.kind !== "create" || t.path.side !== "item" || !t.byProject || !Array.isArray(t.sample)) continue;
    const project = afterTargetIdOf(t.path, item, null);
    const sample = t.sample;
    pool = pool.filter((result) => createdInProject(sample, t.rowField, result, project));
  }
  for (const t of targets) {
    if (!t.byProject || t.sample === undefined || Array.isArray(t.sample) || t.rowField === null) continue;
    const rowId = changedRowIdOf(t, item);
    if (rowId === null || !Object.hasOwn(t.sample, rowId)) continue;
    const change = t.sample[rowId];
    if (!isChange(change)) continue;
    const rowField = t.rowField;
    pool = pool.filter((result) => resultMatchesRow(result, change.row, rowField));
  }
  return { creates, targets, pool };
}
