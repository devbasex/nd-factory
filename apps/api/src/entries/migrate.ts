import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import { readRow, RowCodecError, rowReplaceOf, sameValue, type AnyRowCodec, type RowCodecErrorCode } from "@nd-factory/contracts/row-codec";
import { TABLE_PURPOSES, type RowSpec, type TablePurpose, type TableSpec } from "@nd-factory/contracts/tables";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, replaceIfUnchanged, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, Row, RowKey, StoredRow } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { assignmentCodec } from "@nd-factory/contracts/rows/projects";
import { archivedProjectsMarkCodec, archivedProjectsMarkKey } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Id } from "@nd-factory/core/ids";
import type { Context } from "aws-lambda";
import { projectPurgeMark } from "../modules/projects/purge-mark.ts";
import { assignFirstSaasOwnerByMigration, readMark } from "../modules/saas/owners.ts";

// 表の移し（docs/nd-factory/detail/database.md の「行の版を上げる」、受け入れ条件 9）。保存の形が読み手の見る形と違う行を、書き手の版の行全体へ書き直す。
// 書き手の決まりは docs/nd-factory/detail/core.md の行の書き手の決定 1〜9。Lambda の起点は migrate-fn.ts

// 行に取りかかる前に、残り時間がこれ以下なら止めて続きの位置を返す
export const MIGRATE_RESERVE_MS = 10_000;
export const MIGRATE_PAGE_SIZE = 100;
// 1 行の書き込みが外れて読み直す回数の上限。外れは並んだ書き手の確定だけで起き、続けば書き手が書き続けている行として次の全走査に回す
const MIGRATE_ROW_ATTEMPTS = 3;

// 移しの拒みの理由の符号（閉じた語）
type MigrateRefusal = "version_unsupported" | "shape_invalid" | RowCodecErrorCode | "contended" | "row_kind_unknown" | "append_only";

// 拒んだ行の数を理由の符号ごとに持つ。欄の和は refused
export type RefusedByReason = Partial<Record<MigrateRefusal, number>>;

// 鍵ごとの数へ n を足す（無い鍵は 0 から足す）。counts を書き換える
export function addToCount<K extends string>(counts: Partial<Record<K, number>>, key: K, n: number): void {
  counts[key] = (counts[key] ?? 0) + n;
}

export type MigrateDeps = {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  // 関数の残り時間（ミリ秒）
  readonly remainingMs: () => number;
  readonly tables: Readonly<Record<TablePurpose, TableSpec>>;
};

export type MigrateResult = {
  readonly done: boolean;
  readonly cursor: RowKey | null;
  readonly rewritten: number;
  readonly skipped: number;
  readonly refused: number;
  readonly refusedByReason: RefusedByReason;
};

type RowOutcome = { readonly kind: "rewritten" | "unchanged" | "skipped" } | { readonly kind: "refused"; readonly reason: MigrateRefusal; readonly rowKind: string };

function keyOfRow(raw: StoredRow): RowKey {
  const sk = raw["sk"];
  return { pk: String(raw["pk"]), sk: typeof sk === "string" ? sk : null };
}

// 並びの鍵で行の種類を決める（上から当てて最初に当たったもの）。区切りの鍵だけの表は行の種類が 1 つ
export function rowKindOf(spec: TableSpec, raw: StoredRow): RowSpec | null {
  const sk = raw["sk"];
  if (spec.sortKey === null) return spec.rows[0] ?? null;
  if (typeof sk !== "string") return null;
  return spec.rows.find((row) => row.skPattern?.test(sk) === true) ?? null;
}

// 読み手の見る形を書き手の版で保存した行（書く行）。rowReplaceOf の戻り値に、行の種類が持てば読み手の見る形の version と incarnation を足す
function rowToStore(codec: AnyRowCodec, raw: StoredRow, row: Record<string, unknown>): Record<string, unknown> {
  const replaced = rowReplaceOf(codec, raw, row);
  return {
    ...replaced,
    ...(row["version"] === undefined ? {} : { version: row["version"] }),
    ...(row["incarnation"] === undefined ? {} : { incarnation: row["incarnation"] }),
  };
}

async function migrateRow(purpose: TablePurpose, spec: TableSpec, first: StoredRow, deps: MigrateDeps): Promise<RowOutcome> {
  const kind = rowKindOf(spec, first);
  // 数えずに飛ばすと、実データを飛ばした走査が refused 0 になる
  if (kind === null) return { kind: "refused", reason: "row_kind_unknown", rowKind: purpose };
  const codec = kind.codec;
  // 1 段目か、書き手を戻した状態の行の種類は書かない
  if (codec.writeVersion !== codec.latest.version) return { kind: "unchanged" };
  if (kind.isMovedByWriter === true && first["schema_version"] === codec.previous?.version) return { kind: "unchanged" };
  return rewriteRow(purpose, kind, first, deps, (raw, row) => {
    const item = rowToStore(codec, raw, row);
    return sameValue(item, raw) ? null : item;
  });
}

// 読んだ行から itemOf が作った行全体を、読んだ時のままであることを条件に書く。外れたら読み直して作り直す。itemOf が null を返せば書かない
export async function rewriteRow(
  purpose: TablePurpose,
  kind: RowSpec,
  first: StoredRow,
  deps: Pick<MigrateDeps, "db">,
  itemOf: (raw: StoredRow, row: Record<string, unknown>) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
): Promise<RowOutcome> {
  let raw = first;
  for (let attempt = 1; ; attempt += 1) {
    const read = readRow(kind.codec, raw);
    if (!read.ok) return { kind: "refused", reason: read.reason, rowKind: kind.name };
    let item: Record<string, unknown> | null;
    try {
      item = await itemOf(raw, read.row);
    } catch (error) {
      if (error instanceof RowCodecError) return { kind: "refused", reason: error.code, rowKind: kind.name };
      throw error;
    }
    if (item === null) return { kind: "unchanged" };
    // 記録の表は追記だけで、置き換えを writeAtomically が拒む（決定 9）
    if (purpose === "audit") return { kind: "refused", reason: "append_only", rowKind: kind.name };
    // 条件は読んだ行に保存してあった値そのもの（repair で直した値を使うと、保存の値と合わずに外れ続ける）
    const outcome = await writeAtomically(deps.db, [replaceIfUnchanged({ table: purpose, item: item as Row, expect: read.stored, onConflict: "fail" })]);
    if (outcome.ok) return { kind: "rewritten" };
    if (attempt >= MIGRATE_ROW_ATTEMPTS) return { kind: "refused", reason: "contended", rowKind: kind.name };
    const again = await deps.db.get(purpose, keyOfRow(raw), true);
    if (again === null) return { kind: "skipped" };
    raw = again;
  }
}

// 表の全走査（強整合の Scan）。行ごとに、取りかかる前に残り時間を確かめ、足りなければ止めて続きの位置を返す。
// 続きの位置は処理を終えた行の鍵で、ページを終えたらその LastEvaluatedKey。事後条件: 返した cursor より前の行は visit を終えてあり、後の行は 1 行も飛ばしていない
export async function scanTable(
  input: { purpose: TablePurpose; cursor: RowKey | null },
  deps: Pick<MigrateDeps, "db" | "remainingMs">,
  visit: (raw: StoredRow) => Promise<void> | void,
): Promise<{ readonly done: boolean; readonly cursor: RowKey | null }> {
  let position = input.cursor;
  for (;;) {
    const page = await deps.db.scan(input.purpose, { limit: MIGRATE_PAGE_SIZE, startKey: position, consistent: true });
    for (const raw of page.items) {
      if (deps.remainingMs() <= MIGRATE_RESERVE_MS) return { done: false, cursor: position };
      await visit(raw);
      position = keyOfRow(raw);
    }
    if (page.lastKey === null) return { done: true, cursor: null };
    position = page.lastKey;
  }
}

// 事後条件: 返した cursor より前（走査の順）の行は、処理を終えた時点で読み手の見る形を書き手の版で保存しているか、消えたか、拒んだ行（refused に数えた行）。
// refused はこの呼び出しで拒んだ行の数。返した cursor より後の行は 1 行も飛ばしていない
export async function migrateTable(input: { purpose: TablePurpose; cursor: RowKey | null }, deps: MigrateDeps): Promise<MigrateResult> {
  const { purpose } = input;
  const spec = deps.tables[purpose];
  let rewritten = 0;
  let skipped = 0;
  let refused = 0;
  const refusedByReason: Record<string, number> = {};
  const scanned = await scanTable(input, deps, async (raw) => {
    const outcome = await migrateRow(purpose, spec, raw, deps);
    if (outcome.kind === "rewritten") rewritten += 1;
    else if (outcome.kind === "skipped") skipped += 1;
    else if (outcome.kind === "refused") {
      refused += 1;
      addToCount(refusedByReason, outcome.reason, 1);
      // 鍵の値と例外の文（Zod の issue.path・IdP の主体や利用者の ID を含みうる）は載せない
      deps.log.error("migrate_refused", { purpose, row_kind: outcome.rowKind, reason: outcome.reason });
    }
  });
  return { done: scanned.done, cursor: scanned.cursor, rewritten, skipped, refused, refusedByReason: refusedByReason as RefusedByReason };
}

export type MigrateEvent = {
  readonly purpose: TablePurpose;
  readonly migrate_id: string;
  readonly cursor: RowKey | null;
  readonly refused: number;
  readonly refusedByReason: RefusedByReason;
};

// スケジュールの起動（infra/lib/app-stack.ts の SaasMigrateSchedule）。スケジュールは UUID を作れないので、migrate_id は起点が作る
export type ScheduledMigrateEvent = { readonly scheduled: "saas" };

// スケジュールの起動を、運用者の起動と同じ形にする。ほかの起動はそのまま返す（形は createMigrateHandler が確かめる）
export function startEventOf(event: MigrateEvent | ScheduledMigrateEvent, newId: () => string): MigrateEvent {
  // 空の起動（null）でも投げずに渡し、起動イベントの確かめがログに残す
  if (event === null || !("scheduled" in event)) return event;
  return { purpose: event.scheduled, migrate_id: newId(), cursor: null, refused: 0, refusedByReason: {} };
}

// stableReads は、今の stable が読めるデータの形の番号の上限（stableReadsTo(process.env)。stable がまだ無い間は制限なし）
export type StableReads = { readonly stableReads: number };

// 移しは今のコードが書く形へ行をそろえるので、その番号を今の stable が読めなければ、1 行も書かせずに理由を残す
// （docs/nd-factory/release-channels.md の「1 組だけの仕事が書く形」）。続きの起動も、起こされるたびに確かめる
export function waitsForStable({ stableReads, log }: StableReads & { readonly log: Logger }, heading: string, purpose: TablePurpose): boolean {
  if (DATA_FORMS.writes <= stableReads) return false;
  log.warn(`${heading}_waits_for_stable`, { purpose, data_form: DATA_FORMS.writes, stable_reads_to: stableReads });
  return true;
}

export type MigrateHandlerDeps = Omit<MigrateDeps, "remainingMs"> & StableReads & {
  // 続きの起動を非同期で起こす（自分の関数を Event の呼び出しで起こす）
  readonly reinvoke: (event: MigrateEvent) => Promise<void>;
};

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// 起動ごとの識別子（migrate_id・census_id）は UUID v4
function isUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

function isPurpose(value: unknown): value is TablePurpose {
  return typeof value === "string" && (TABLE_PURPOSES as readonly string[]).includes(value);
}

// 起動イベントの確かめ。識別子（idField の欄）が UUID v4 で purpose が表の用途なら、識別子と、識別子を文脈に持つ子のログの書き手を返す。
// 外れれば `${heading}_invalid_event` を error で書いて null を返す（reason は識別子が外れれば idField、そうでなければ "purpose"）
export function checkStartEvent(
  event: { readonly purpose: TablePurpose } | null | undefined,
  idField: string,
  heading: string,
  log: Logger,
): { readonly id: string; readonly purpose: TablePurpose; readonly log: Logger } | null {
  const id: unknown = (event as Record<string, unknown> | null | undefined)?.[idField];
  // 識別子が UUID v4 なら event は物なので、purpose は event?.purpose で読んでも event.purpose と同じ
  if (!isUuidV4(id) || !isPurpose(event?.purpose)) {
    log.error(`${heading}_invalid_event`, { reason: isUuidV4(id) ? "purpose" : idField });
    return null;
  }
  return { id, purpose: event.purpose, log: log.child({ [idField]: id }) };
}

export function addReasons(a: RefusedByReason, b: RefusedByReason): RefusedByReason {
  const out: Record<string, number> = { ...a };
  for (const [reason, n] of Object.entries(b)) addToCount(out, reason, n ?? 0);
  return out as RefusedByReason;
}

// migrateTable を呼び、終わっていなければ続きの位置とここまでの refused の合計を、受け取った migrate_id と一緒に持って自分を起こし直す。
// 運用者は起こすごとに新しい UUID v4 の migrate_id で起こし、版を上げる子の手順はその migrate_id の migrate_done だけを採る
export function createMigrateHandler(deps: MigrateHandlerDeps): (event: MigrateEvent, context: Context) => Promise<void> {
  return async (event, context) => {
    const checked = checkStartEvent(event, "migrate_id", "migrate", deps.log);
    if (checked === null) return;
    const { id: migrateId, log } = checked;
    if (waitsForStable({ ...deps, log }, "migrate", checked.purpose)) return;
    const out = await migrateTable({ purpose: event.purpose, cursor: event.cursor ?? null }, { ...deps, log, remainingMs: () => context.getRemainingTimeInMillis() });
    log.info("migrate_page", { purpose: event.purpose, rewritten: out.rewritten, skipped: out.skipped, refused: out.refused });
    const refused = (event.refused ?? 0) + out.refused;
    const refusedByReason = addReasons(event.refusedByReason ?? {}, out.refusedByReason);
    if (!out.done) {
      await deps.reinvoke({ purpose: event.purpose, migrate_id: migrateId, cursor: out.cursor, refused, refusedByReason });
      // 起こせたときだけ出す。migrate_page の後に migrate_continued も migrate_done も無ければ、途中で止まっている。続きの位置（鍵の値）は載せない
      log.info("migrate_continued", { purpose: event.purpose, refused, refusedByReason });
      return;
    }
    // 拒んだ行が残れば error（読み手の見る形で保存できずに残った行があると運用者が気づく）
    const fields = { purpose: event.purpose, refused, refusedByReason };
    if (refused > 0) log.error("migrate_done", fields);
    else log.info("migrate_done", fields);
    // db-saas を移し終えたら、導入の時の移行（最初の SaaS オーナーと、前にアーカイブしたプロジェクトの削除待ちの行）を流す。何度流しても結果は変わらない
    if (event.purpose !== "saas") return;
    const work: MigrateDeps = { ...deps, log, remainingMs: () => context.getRemainingTimeInMillis() };
    await migrateSaas(work, migrateId);
    await markArchivedProjects(work);
  };
}

// 作った時刻の最も早い利用者（同じ時刻なら利用者の ID の小さい方）。表 users の全走査で探す。走査が時間内に終わらなければ undefined、利用者が居なければ null
async function earliestUser(deps: Pick<MigrateDeps, "db" | "remainingMs">): Promise<Id<"usr"> | null | undefined> {
  const found: { earliest: { readonly userId: string; readonly createdAt: string } | null } = { earliest: null };
  const scanned = await scanTable({ purpose: "users", cursor: null }, deps, (raw) => {
    if (raw["sk"] !== "USER") return;
    const read = readRow(userCodec, raw);
    if (!read.ok) return;
    const { user_id: userId, created_at: createdAt } = read.row;
    const { earliest } = found;
    if (earliest === null || createdAt < earliest.createdAt || (createdAt === earliest.createdAt && userId < earliest.userId)) found.earliest = { userId, createdAt };
  });
  if (!scanned.done) return undefined;
  return found.earliest === null ? null : (found.earliest.userId as Id<"usr">);
}

// 導入の時の移行。何度流しても結果は変わらない。結果の種類だけをログに出し、利用者の ID は出さない。
// すでに利用者のいる環境で、作った時刻の最も早い利用者を最初の SaaS オーナーにする（記録の主体は「移行」）。
// 利用者の居ない環境では、後の初めてのサインインが最初の SaaS オーナーになれるよう、印の行を owners が 0 で開ける
export async function migrateSaas(deps: MigrateDeps, migrateId: string): Promise<void> {
  if ((await readMark(deps.db)) !== null) {
    deps.log.info("saas_first_owner", { result: "already" });
    return;
  }
  const userId = await earliestUser(deps);
  if (userId === undefined) {
    deps.log.error("saas_first_owner", { result: "scan_incomplete" });
    return;
  }
  const result = await assignFirstSaasOwnerByMigration(deps.db, deps.clock, userId, migrateId);
  deps.log.info("saas_first_owner", { result });
}

// 前に永久にアーカイブしたプロジェクトへ、削除待ちの行を足す 1 回の移行（docs/nd-factory/detail/data-retention.md の「永久にアーカイブしたプロジェクトの片付け」）。
// 割り当ての履歴のアーカイブの行（team_id の無い行）を表 projects の全走査で探し、その確定の時刻をアーカイブの時刻にする。もう削除待ちの行があれば変えない。
// 最後まで走査して読めない行が無かったときだけ、終えた印を書く。印が無ければ、次の回が初めからやり直す
export async function markArchivedProjects(deps: MigrateDeps): Promise<void> {
  if ((await deps.db.get("saas", archivedProjectsMarkKey(), true)) !== null) return;
  let [marked, refused] = [0, 0];
  const scanned = await scanTable({ purpose: "projects", cursor: null }, deps, async (raw) => {
    if (!String(raw["sk"]).startsWith("ASSIGN#")) return;
    const read = readRow(assignmentCodec, raw);
    if (!read.ok) {
      refused += 1;
      return;
    }
    if (read.row.team_id !== undefined) return;
    if ((await writeAtomically(deps.db, [projectPurgeMark(read.row.project_id, read.row.confirmed_at, "return_existing")])).ok) marked += 1;
  });
  if (!scanned.done || refused > 0) {
    deps.log.error("archived_projects_mark", { result: scanned.done ? "row_unreadable" : "scan_incomplete", marked, refused });
    return;
  }
  await writeAtomically(deps.db, [putIfAbsent({ table: "saas", item: rowToCreate(archivedProjectsMarkCodec, { marked_at: deps.clock.iso() }), onConflict: "return_existing" })]);
  deps.log.info("archived_projects_mark", { result: "marked", marked });
}
