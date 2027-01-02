import { readRow } from "@nd-factory/contracts/row-codec";
import { idOf, type IdKind } from "@nd-factory/contracts/ids";
import { connectionCodec, PROJECT_RETENTION_DAYS, projectPurgeMarkCodec, purgeMarkCodec, teamPurgeMarkCodec, userPurgeMarkCodec } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { cond, writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow, TableName } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { withStateChangeLog } from "@nd-factory/core/state-changes";
import type { Context } from "aws-lambda";
import { assembleMachines, type Machine } from "../modules/machines/machine-form.ts";

// 定期ジョブ（docs/nd-factory/detail/data-retention.md）。登録を解除したマシンの会話の行（パーティション MACHINE#<マシン>）と、
// 退会（users.delete）が削除待ちの行を書いた利用者のマシンの会話・利用者の区切りの行（表 local・users・notices の USER#<利用者>）と、
// チームの削除（teams.delete）が削除待ちの行を書いたチームの区切りの残りの行（表 teams の TEAM#<チーム>）を消す
// （docs/nd-factory/detail/users-and-teams.md の「退会とチームの削除」）。
// マシンの行（USER#<持ち主> / MACHINE#<マシン>）は、登録を解除した後も残す。消すのは利用者を消したときの purgeUser だけである。
// 永久にアーカイブしてから 1 年たったプロジェクトの承認とプロジェクトの行も消す（docs/nd-factory/detail/data-retention.md の「永久にアーカイブしたプロジェクトの片付け」）。
// 割り当てを移すプロジェクトの続き（docs/nd-factory/detail/projects.md）と、移したかアーカイブしたプロジェクトのシークレットの削除
// （docs/nd-factory/detail/secrets.md）も同じ回に行う。
// 期限の過ぎた再開用のコピー（docs/nd-factory/session-move.md の「置き場と消える時」）も、同じ回に消す。
// ストレージの空きが注意以上のまま連絡の途絶えたマシンの知らせ（docs/nd-factory/disk-space.md の「連絡が途絶えたとき」）も、同じ回に作る。
// 待っている依頼か食い違いを持ったまま連絡の途絶えた PC の知らせ（docs/nd-factory/detail/decisions.md の「持ち主への知らせ」）も、同じ回に作る。
// 消す処理は何度行っても同じ結果になり、フラグは残りが無いときだけ消すので、途中で止まっても次の回が続きを消す

const TABLE = "local";
// 1 回の書き込みで消す行の数（TransactWriteItems の上限 100 より小さく取る）
const PURGE_BATCH = 25;
// 行に取りかかる前に、残り時間がこれより短ければ止めて次の回に回す
const RESERVE_MS = 30_000;
// 消すのを止めた後も、削除待ちの行を 1 件ずつ読んで 24 時間を超えたかを確かめる。残り時間がこれより短ければ確かめるのも止める
const CHECK_RESERVE_MS = 5_000;
// 消してよくなってから、これを超えて残る分を error に出す
const OVERDUE_MS = 24 * 60 * 60 * 1000;
// 永久にアーカイブしたプロジェクトを消すまでの長さ
const PROJECT_RETENTION_MS = PROJECT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
// スパースインデックス purge-pending の 1 頁の件数
const PENDING_PAGE = 50;
// 行の有無に依らず通る条件。消す行を別の回が先に消していても、書き込み全体を取り消させない
const ALWAYS = cond.or(cond.exists("pk"), cond.notExists("pk"));

export type PurgeOutcome = "done" | "partial";

export type ScheduledDeps = {
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  // 関数の残り時間（ミリ秒）
  readonly remainingMs: () => number;
  // 手元のマシンのモジュールの buildRetire（マシンを登録解除にし、削除待ちのフラグを作り、接続の行を消し、持ち主のマシンの数を引く書き込み。
  // マシンの行の版を条件にする）。起点がモジュールの入口から渡す。この部品は modules/machines を import しない
  readonly buildRetire: (row: Machine, kind: "owner_deleted", nowMs: number) => readonly TransactItem[];
  // 承認のモジュールの closeMachineApprovals。登録を解除したマシンの、待っている承認の依頼を取り消す
  readonly closeApprovals: (machineId: string) => Promise<void>;
  // 手元の会話のモジュールの closeLinks。登録を解除したマシンのセッションのエディターと手元の Chrome への接続を切る
  readonly closeEditors: (machineId: string) => Promise<void>;
  // 手元の会話のモジュールの removeMachineCarries。登録を解除したマシンが作った再開用のコピーを、置き場から消す
  readonly removeCarries: (machineId: string) => Promise<void>;
  // 手元の会話のモジュールの purgeLeftConsultations。登録を解除したマシンで続いていた相談の、元の PC に残した会話を消す
  readonly purgeLeftConsultations: (machineId: string) => Promise<void>;
  // 手元の会話のモジュールの purgeExpiredCarries。期限の過ぎた再開用のコピーの、置き場の中身と行を消す
  readonly purgeExpiredCarries: (pending: readonly StoredRow[], outOfTime: () => boolean) => Promise<void>;
  // 手元のマシンのモジュールの noticeSilentMachines と noticeSilentFronts。連絡の途絶えた PC を持ち主へ知らせる
  readonly noticeSilentMachines: (watched: readonly StoredRow[], outOfTime: () => boolean) => Promise<void>;
  readonly noticeSilentFronts: (watched: readonly StoredRow[], outOfTime: () => boolean) => Promise<void>;
  // プロジェクトのモジュールの settleTransfers。割り当てを移すプロジェクトのセッションを止め、取り下げた移しを片づける
  readonly settleTransfers: (outOfTime: () => boolean) => Promise<void>;
  // シークレットのモジュールの purgeMovedProjectSecrets。移したかアーカイブしたプロジェクトのシークレットの行を消す
  readonly purgeMovedSecrets: (outOfTime: () => boolean) => Promise<void>;
  // 接続の行を消した後に、その WebSocket の接続を切る
  readonly closeConnection: (connectionId: string) => Promise<void>;
};

export type PurgeReport = {
  readonly pulled: number;
  readonly done: number;
  readonly left: number;
  // 削除待ちを立ててから 24 時間を超えて残る数
  readonly overdue: number;
};

export type UserPurgeReport = PurgeReport & {
  // この回で登録解除したマシンの数
  readonly retired: number;
};

// 途中の失敗の名前（値を載せない）
type Step = { readonly result: PurgeOutcome; readonly error: string | null };

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

async function guarded(run: () => Promise<PurgeOutcome>): Promise<Step> {
  try {
    return { result: await run(), error: null };
  } catch (error) {
    // 止める（フラグを残して partial）。名前は呼び手が数えてログに出す
    return { result: "partial", error: errorName(error) };
  }
}

// 次の行・頁・対象に取りかかる前に確かめる。足りなければ止めて次の回に回す
const outOfTime = (remainingMs: () => number): boolean => remainingMs() < RESERVE_MS;

const isOverdue = (nowMs: number, sinceIso: string | null): boolean => sinceIso !== null && nowMs - Date.parse(sinceIso) > OVERDUE_MS;

// 表 table のパーティションの行を、keepSk の行を除いて 25 件ずつ消す。残りが無くなれば done、残り時間が足りなければ partial
async function purgePartition(deps: ScheduledDeps, pk: string, keepSk: string | null, remainingMs: () => number, table: TableName = TABLE): Promise<PurgeOutcome> {
  for (;;) {
    if (outOfTime(remainingMs)) return "partial";
    // keepSk の行が頁に混ざっても 25 件を消せるよう、1 件多く読む
    const page = await deps.db.query(table, { partition: { column: "pk", value: pk } }, { limit: PURGE_BATCH + 1, consistent: true });
    const rows = page.items.filter((row) => row["sk"] !== keepSk).slice(0, PURGE_BATCH);
    if (rows.length === 0) return "done";
    const outcome = await writeAtomically(
      deps.db,
      // 消した PC の印の行を作り直さないよう、変化の印を進めない
      rows.map((row): TransactItem => ({ table, op: "delete", key: keyOf(row), condition: ALWAYS, onConflict: "fail", marks: [] })),
    );
    if (!outcome.ok) return "partial";
  }
}

function keyOf(row: StoredRow): RowKey {
  return { pk: String(row["pk"]), sk: typeof row["sk"] === "string" ? row["sk"] : null };
}

async function deleteRow(deps: ScheduledDeps, key: RowKey): Promise<void> {
  await writeAtomically(deps.db, [{ table: TABLE, op: "delete", key, condition: ALWAYS, onConflict: "fail", marks: [] }]);
}

// スパースインデックス purge-pending から、ソートキーが sk の行（射影の列だけ）を全部引く。CARRY# だけは、セッションごとの行を頭の一致で引く
async function listPending(deps: ScheduledDeps, sk: "PURGE" | "PURGE_USER" | "PURGE_TEAM" | "PURGE_PROJECT" | "STORAGE_WATCH" | "FRONTCHECK" | "CARRY#"): Promise<StoredRow[]> {
  const out: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await deps.db.queryIndex(
      TABLE,
      "purge-pending",
      { partition: { column: "purge_pending", value: "1" }, sort: { column: "sk", op: sk === "CARRY#" ? "begins_with" : "=", value: sk } },
      { limit: PENDING_PAGE, startKey },
    );
    out.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

// 索引の行から ID を読む。形の違う値は null
function idIn<K extends IdKind>(row: StoredRow, column: string, kind: K): `${K}_${string}` | null {
  const parsed = idOf(kind).safeParse(row[column]);
  return parsed.success ? (parsed.data as `${K}_${string}`) : null;
}

type MarkTime = { readonly found: boolean; readonly since: string | null };

// 削除待ちの行を強い整合で読み、消してよくなった時刻（索引の射影に載らない。プロジェクトのほかは、立てた時刻）を返す。形を読めない行は null。行が無ければ消し終えてある
async function markTime(deps: ScheduledDeps, key: RowKey, read: (raw: StoredRow) => string | null): Promise<MarkTime> {
  const raw = await deps.db.get(TABLE, key, true);
  return raw === null ? { found: false, since: null } : { found: true, since: read(raw) };
}

const machineMarkTime = (raw: StoredRow): string | null => {
  const read = readRow(purgeMarkCodec, raw);
  return read.ok ? read.row.deleted_at : null;
};

const userMarkTime = (raw: StoredRow): string | null => {
  const read = readRow(userPurgeMarkCodec, raw);
  return read.ok ? read.row.requested_at : null;
};

const teamMarkTime = (raw: StoredRow): string | null => {
  const read = readRow(teamPurgeMarkCodec, raw);
  return read.ok ? read.row.requested_at : null;
};

// アーカイブから 1 年の後の時刻
const projectMarkTime = (raw: StoredRow): string | null => {
  const read = readRow(projectPurgeMarkCodec, raw);
  return read.ok ? new Date(Date.parse(read.row.archived_at) + PROJECT_RETENTION_MS).toISOString() : null;
};

type OverdueCheck = { readonly overdue: number; readonly unchecked: number };

// 残り時間が足りず消さずに次の回へ回した対象についても、削除待ちを立てた時刻を読み、24 時間を超えた数を数える（消すのを止めても警報を欠かさない）。
// 読むのは 1 件ずつの強い整合の get だけで、残り時間が CHECK_RESERVE_MS を切ったら止め、確かめられなかった数を返す
async function checkSkipped(
  deps: ScheduledDeps,
  entries: readonly StoredRow[],
  keyFor: (entry: StoredRow) => RowKey | null,
  read: (raw: StoredRow) => string | null,
  nowMs: number,
): Promise<OverdueCheck> {
  let overdue = 0;
  for (const [index, entry] of entries.entries()) {
    if (deps.remainingMs() < CHECK_RESERVE_MS) return { overdue, unchecked: entries.length - index };
    const key = keyFor(entry);
    if (key === null) continue;
    const mark = await markTime(deps, key, read);
    if (mark.found && isOverdue(nowMs, mark.since)) overdue += 1;
  }
  return { overdue, unchecked: 0 };
}

// 削除待ちの対象の種類（登録を解除したマシン・消した利用者など）ごとの違い。順に消す手順は drainPending が持つ
type PendingKind<Id extends string> = {
  // 索引の行から対象の ID を読む。形の違う値は null
  readonly idOf: (entry: StoredRow) => Id | null;
  readonly markKey: (id: Id) => RowKey;
  readonly markTime: (raw: StoredRow) => string | null;
  // since は markTime が返した時刻
  readonly purge: (id: Id, since: string | null) => Promise<Step>;
};

// waiting は、まだ消してよい時刻になっていない数
type DrainCounts = { readonly done: number; readonly left: number; readonly overdue: number; readonly unchecked: number; readonly waiting: number };

// 削除待ちの対象を 1 件ずつ消し、数を返す。途中の失敗の名前は errors に足す
async function drainPending<Id extends string>(deps: ScheduledDeps, pending: readonly StoredRow[], kind: PendingKind<Id>, errors: Set<string>): Promise<DrainCounts> {
  const nowMs = deps.clock.epochMs();
  let done = 0;
  let left = 0;
  let overdue = 0;
  let waiting = 0;
  // 残り時間が足りず、24 時間を超えたかを確かめられなかった数
  let unchecked = 0;
  for (const [index, entry] of pending.entries()) {
    // 残り時間が足りなければ、残りの対象を読まずに次の回へ回し、件数のログまで進む
    if (outOfTime(deps.remainingMs)) {
      const skipped = pending.slice(index);
      left += skipped.length;
      const keyFor = (row: StoredRow): RowKey | null => {
        const id = kind.idOf(row);
        return id === null ? null : kind.markKey(id);
      };
      const check = await checkSkipped(deps, skipped, keyFor, kind.markTime, nowMs);
      overdue += check.overdue;
      unchecked = check.unchecked;
      break;
    }
    const id = kind.idOf(entry);
    if (id === null) {
      left += 1;
      continue;
    }
    const mark = await markTime(deps, kind.markKey(id), kind.markTime);
    if (!mark.found) {
      done += 1;
      continue;
    }
    if (mark.since !== null && Date.parse(mark.since) > nowMs) {
      waiting += 1;
      continue;
    }
    const step = await kind.purge(id, mark.since);
    if (step.error !== null) errors.add(step.error);
    if (step.result === "done") {
      done += 1;
    } else {
      left += 1;
      if (isOverdue(nowMs, mark.since)) overdue += 1;
    }
  }
  return { done, left, overdue, unchecked, waiting };
}

// 失敗の名前を、ログに出す先頭の数件へ集める
function sampleOf(errors: ReadonlySet<string>): string[] {
  return [...errors].slice(0, 5);
}

async function purgeMachineStep(deps: ScheduledDeps, machineId: string, remainingMs: () => number): Promise<Step> {
  return guarded(async () => {
    const pk = `MACHINE#${machineId}`;
    // 会話より先に承認の依頼を閉じる。途中で投げたらフラグが残り、次の回が続ける
    await deps.closeApprovals(machineId);
    // 表 local の行を消す前に、エディターを閉じる（行が消えると、チケットの表のエディターを引けない）
    await deps.closeEditors(machineId);
    // 再開用のコピーも、行から置き場のキーを引くので先に消す
    await deps.removeCarries(machineId);
    // 相談だと示す行が消えると、元の PC に残した会話を引けない
    await deps.purgeLeftConsultations(machineId);
    const outcome = await purgePartition(deps, pk, "PURGE", remainingMs);
    if (outcome === "partial") return "partial";
    // 残りが無いときだけフラグを消す
    await deleteRow(deps, { pk, sk: "PURGE" });
    return "done";
  });
}

// 事後条件: "done" のとき、パーティション MACHINE#<マシン> に行が無い。マシンの行（USER#<持ち主>）は消さない
export async function purgeMachine(deps: ScheduledDeps, machineId: `mch_${string}`, remainingMs: () => number): Promise<PurgeOutcome> {
  const step = await purgeMachineStep(deps, machineId, remainingMs);
  if (step.error !== null) deps.log.warn("マシンの会話の削除が途中で止まった", { error: step.error });
  return step.result;
}

export async function purgeRetiredMachines(deps: ScheduledDeps): Promise<PurgeReport> {
  const pending = await listPending(deps, "PURGE");
  const errors = new Set<string>();
  const { done, left, overdue, unchecked } = await drainPending(
    deps,
    pending,
    {
      idOf: (entry) => idIn(entry, "machine_id", "mch"),
      markKey: (machineId) => ({ pk: `MACHINE#${machineId}`, sk: "PURGE" }),
      markTime: machineMarkTime,
      purge: (machineId) => purgeMachineStep(deps, machineId, deps.remainingMs),
    },
    errors,
  );
  const report: PurgeReport = { pulled: pending.length, done, left, overdue };
  deps.log.info("登録を解除したマシンの会話を消した", { ...report, unchecked, failures: sampleOf(errors) });
  if (unchecked > 0) deps.log.warn("残り時間が足りず、24 時間を超えたかを確かめられなかったマシンがある", { unchecked });
  if (overdue > 0) deps.log.error("登録を解除して 24 時間を超えても会話が残るマシンがある", { ...report, failures: sampleOf(errors) });
  return report;
}

type UserStats = { retired: number; readonly errors: Set<string> };

// 消した利用者かチームの区切りを持つ表と、区切りの鍵の接頭辞。シークレットは置き場（HOLDER#<利用者かチーム>）で区切る
type OwnedPartition = { readonly table: TableName; readonly prefix: string };

// 退会の後に、表 local のほかで利用者の区切りを消す表
const USER_TABLES: readonly OwnedPartition[] = [
  { table: "users", prefix: "USER#" },
  { table: "notices", prefix: "USER#" },
  { table: "secrets", prefix: "HOLDER#" },
];

// チームを消した後に、チームの区切りを消す表
const TEAM_TABLES: readonly OwnedPartition[] = [
  { table: "teams", prefix: "TEAM#" },
  { table: "secrets", prefix: "HOLDER#" },
];

// 持ち主（利用者かチーム）の区切りを、表の並びの順に消す。残り時間が足りなければ partial
async function purgeOwned(deps: ScheduledDeps, ownerId: string, partitions: readonly OwnedPartition[], remainingMs: () => number): Promise<PurgeOutcome> {
  for (const { table, prefix } of partitions) {
    if ((await purgePartition(deps, `${prefix}${ownerId}`, null, remainingMs, table)) === "partial") return "partial";
  }
  return "done";
}

// 持ち主のパーティションの行を全部読む。読み終える前に残り時間が足りなくなれば null
async function readOwnerRows(deps: ScheduledDeps, userId: string, remainingMs: () => number): Promise<StoredRow[] | null> {
  const out: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    if (outOfTime(remainingMs)) return null;
    const page = await deps.db.query(TABLE, { partition: { column: "pk", value: `USER#${userId}` } }, { limit: 100, startKey, consistent: true });
    out.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

// 登録を解除していないマシンを 1 台ずつ登録解除し、接続を切る。条件に外れたマシンがあるか、残り時間が足りず止めたら true（次の回に回す）
async function retireMachines(
  deps: ScheduledDeps,
  machines: readonly Machine[],
  rows: readonly StoredRow[],
  stats: UserStats,
  remainingMs: () => number,
): Promise<boolean> {
  let deferred = false;
  for (const machine of machines) {
    if (machine.state === "deleted") continue;
    if (outOfTime(remainingMs)) return true;
    const outcome = await writeAtomically(deps.db, deps.buildRetire(machine, "owner_deleted", deps.clock.epochMs()));
    if (!outcome.ok) {
      // 同じ回にそのマシンの要求が先に書いた。次の回が読み直して登録解除する
      deferred = true;
      continue;
    }
    stats.retired += 1;
    const connection = rows.find((row) => row["sk"] === `CONNECTION#${machine.machine_id}`);
    const read = connection === undefined ? null : readRow(connectionCodec, connection);
    if (read?.ok !== true) continue;
    try {
      await deps.closeConnection(read.row.connection_id);
    } catch (error) {
      // 接続の行は消えて、マシンは登録解除の状態にある（以後の要求は 401）。切れなかった名前だけ数える
      stats.errors.add(errorName(error));
    }
  }
  return deferred;
}

async function purgeUserStep(deps: ScheduledDeps, userId: string, remainingMs: () => number, stats: UserStats): Promise<Step> {
  return guarded(async () => {
    const rows = await readOwnerRows(deps, userId, remainingMs);
    if (rows === null) return "partial";
    const { machines, unreadable } = assembleMachines(rows);
    // 形を読めないマシンの行は、登録解除できないので消さない
    let pending = unreadable > 0;
    if (await retireMachines(deps, machines, rows, stats, remainingMs)) return "partial";
    if (pending) return "partial";
    // どのマシンにも削除待ちのフラグが残っていなければ、マシンの会話は消え終えている。残る間は purgeRetiredMachines が消すので次の回に回す
    for (const machine of machines) {
      if (outOfTime(remainingMs)) return "partial";
      if ((await deps.db.get(TABLE, { pk: `MACHINE#${machine.machine_id}`, sk: "PURGE" }, true)) !== null) pending = true;
    }
    if (pending) return "partial";
    const pk = `USER#${userId}`;
    // 表 users（委任・許可されたドメイン・手元の Chrome・つなぐ流れ）・notices（通知と通知先）・secrets（利用者のシークレット）の利用者の区切りを消してから、表 local の区切りを消す
    if ((await purgeOwned(deps, userId, USER_TABLES, remainingMs)) === "partial") return "partial";
    if ((await purgePartition(deps, pk, "PURGE_USER", remainingMs)) === "partial") return "partial";
    // 最後に利用者の削除待ちの行を消す
    await deleteRow(deps, { pk, sk: "PURGE_USER" });
    return "done";
  });
}

// 事後条件: "done" のとき、表 local・users・notices のパーティション USER#<利用者> と表 secrets の HOLDER#<利用者> に行が無い
export async function purgeUser(deps: ScheduledDeps, userId: `usr_${string}`, remainingMs: () => number): Promise<PurgeOutcome> {
  const stats: UserStats = { retired: 0, errors: new Set() };
  const step = await purgeUserStep(deps, userId, remainingMs, stats);
  const failures = sampleOf(step.error === null ? stats.errors : new Set([...stats.errors, step.error]));
  if (failures.length > 0) deps.log.warn("利用者の削除が途中で止まった", { failures });
  return step.result;
}

export async function purgeDeletedUsers(deps: ScheduledDeps): Promise<UserPurgeReport> {
  const pending = await listPending(deps, "PURGE_USER");
  const stats: UserStats = { retired: 0, errors: new Set() };
  const { done, left, overdue, unchecked } = await drainPending(
    deps,
    pending,
    {
      idOf: (entry) => idIn(entry, "user_id", "usr"),
      markKey: (userId) => ({ pk: `USER#${userId}`, sk: "PURGE_USER" }),
      markTime: userMarkTime,
      purge: (userId) => purgeUserStep(deps, userId, deps.remainingMs, stats),
    },
    stats.errors,
  );
  const report: UserPurgeReport = { pulled: pending.length, retired: stats.retired, done, left, overdue };
  deps.log.info("消した利用者のマシンと行を消した", { ...report, unchecked, failures: sampleOf(stats.errors) });
  if (unchecked > 0) deps.log.warn("残り時間が足りず、24 時間を超えたかを確かめられなかった利用者がいる", { unchecked });
  if (overdue > 0) deps.log.error("依頼から 24 時間を超えても削除が終わらない利用者がいる", { ...report, failures: sampleOf(stats.errors) });
  return report;
}

async function purgeTeamStep(deps: ScheduledDeps, teamId: string, remainingMs: () => number): Promise<Step> {
  return guarded(async () => {
    const pk = `TEAM#${teamId}`;
    if ((await purgeOwned(deps, teamId, TEAM_TABLES, remainingMs)) === "partial") return "partial";
    // 残りが無いときだけ削除待ちの行を消す
    await deleteRow(deps, { pk, sk: "PURGE_TEAM" });
    return "done";
  });
}

// 事後条件: "done" のとき、表 teams のパーティション TEAM#<チーム> と表 secrets の HOLDER#<チーム> に行が無く、削除待ちの行も無い
export async function purgeTeam(deps: ScheduledDeps, teamId: `team_${string}`, remainingMs: () => number): Promise<PurgeOutcome> {
  const step = await purgeTeamStep(deps, teamId, remainingMs);
  if (step.error !== null) deps.log.warn("チームの削除が途中で止まった", { error: step.error });
  return step.result;
}

// 索引の行の区切りの鍵（TEAM#<チーム>・PROJECT#<プロジェクト>）から ID を読む。形の違う値は null
function idInKey<K extends IdKind>(row: StoredRow, prefix: string, kind: K): `${K}_${string}` | null {
  const pk = row["pk"];
  return typeof pk === "string" && pk.startsWith(prefix) ? idIn({ id: pk.slice(prefix.length) }, "id", kind) : null;
}

export async function purgeDeletedTeams(deps: ScheduledDeps): Promise<PurgeReport> {
  const pending = await listPending(deps, "PURGE_TEAM");
  const errors = new Set<string>();
  const { done, left, overdue, unchecked } = await drainPending(
    deps,
    pending,
    {
      idOf: (entry) => idInKey(entry, "TEAM#", "team"),
      markKey: (teamId) => ({ pk: `TEAM#${teamId}`, sk: "PURGE_TEAM" }),
      markTime: teamMarkTime,
      purge: (teamId) => purgeTeamStep(deps, teamId, deps.remainingMs),
    },
    errors,
  );
  const report: PurgeReport = { pulled: pending.length, done, left, overdue };
  deps.log.info("消したチームの残りの行を消した", { ...report, unchecked, failures: sampleOf(errors) });
  if (unchecked > 0) deps.log.warn("残り時間が足りず、24 時間を超えたかを確かめられなかったチームがある", { unchecked });
  if (overdue > 0) deps.log.error("依頼から 24 時間を超えても削除が終わらないチームがある", { ...report, failures: sampleOf(errors) });
  return report;
}

// 並びの鍵 APPROVAL#<依頼>（依頼の行）か APPROVAL#<依頼>#ANSWER#<答え>（答えの行）の、依頼の区切りの鍵
const approvalPkOf = (row: StoredRow): string | null => /^APPROVAL#[^#]+/.exec(String(row["sk"]))?.[0] ?? null;

// 表 decisions の、プロジェクトの承認を頁ごとに消す。依頼の行から依頼ごとの区切り（承認資料・引き当て）の鍵を引くので、依頼ごとの区切りを先に消す
async function purgeApprovals(deps: ScheduledDeps, pk: string): Promise<PurgeOutcome> {
  for (;;) {
    if (outOfTime(deps.remainingMs)) return "partial";
    const { items } = await deps.db.query("decisions", { partition: { column: "pk", value: pk } }, { limit: PURGE_BATCH, consistent: true });
    if (items.length === 0) return "done";
    for (const approvalPk of new Set(items.map(approvalPkOf))) {
      if (approvalPk !== null && (await purgePartition(deps, approvalPk, null, deps.remainingMs, "decisions")) === "partial") return "partial";
    }
    const outcome = await writeAtomically(
      deps.db,
      items.map((row): TransactItem => ({ table: "decisions", op: "delete", key: keyOf(row), condition: ALWAYS, onConflict: "fail" })),
    );
    if (!outcome.ok) return "partial";
  }
}

const stop = (name: string): Error => Object.assign(new Error(name), { name });

async function purgeProjectStep(deps: ScheduledDeps, projectId: string, since: string | null): Promise<Step> {
  return guarded(async () => {
    // 戻せないので、1 年たったと確かめられないものと、割り当てのあるものは消さない
    if (since === null) throw stop("ProjectPurgeMarkUnreadable");
    const pk = `PROJECT#${projectId}`;
    const project = await deps.db.get("projects", { pk, sk: "PROJECT" }, true);
    if (project?.["current_team_id"] !== undefined) throw stop("ProjectStillAssigned");
    if ((await purgeApprovals(deps, pk)) === "partial") return "partial";
    if ((await purgePartition(deps, pk, null, deps.remainingMs, "projects")) === "partial") return "partial";
    // 残りが無いときだけ削除待ちの行を消す
    await deleteRow(deps, { pk, sk: "PURGE_PROJECT" });
    return "done";
  });
}

// 永久にアーカイブしてから 1 年たったプロジェクトの、承認（表 decisions）・プロジェクトの行と割り当ての履歴（表 projects）・削除待ちの行を、この順に消す
export async function purgeArchivedProjects(deps: ScheduledDeps): Promise<PurgeReport> {
  const pending = await listPending(deps, "PURGE_PROJECT");
  const errors = new Set<string>();
  const { done, left, overdue, unchecked, waiting } = await drainPending(
    deps,
    pending,
    {
      idOf: (entry) => idInKey(entry, "PROJECT#", "prj"),
      markKey: (projectId) => ({ pk: `PROJECT#${projectId}`, sk: "PURGE_PROJECT" }),
      markTime: projectMarkTime,
      purge: (projectId, since) => purgeProjectStep(deps, projectId, since),
    },
    errors,
  );
  const report: PurgeReport = { pulled: pending.length, done, left, overdue };
  deps.log.info("アーカイブから 1 年たったプロジェクトを消した", { ...report, waiting, unchecked });
  if (errors.size > 0) deps.log.warn("アーカイブしたプロジェクトの削除が途中で止まった", { failures: sampleOf(errors) });
  if (unchecked > 0) deps.log.warn("残り時間が足りず、24 時間を超えたかを確かめられなかったプロジェクトがある", { unchecked });
  if (overdue > 0) deps.log.error("消す時から 24 時間を超えても削除が終わらないプロジェクトがある", { ...report, failures: sampleOf(errors) });
  return report;
}

// 仕事の並び。量の少ない割り当ての移しを先にする。利用者の分をマシンの分より先にするのは、同じ回のうちに登録解除したマシンの会話を消し始めるため。後の課題は 1 行を足す
const JOBS: readonly { readonly name: string; readonly run: (deps: ScheduledDeps) => Promise<unknown> }[] = [
  // 時間に縛られる知らせなので、消す仕事より先にする
  { name: "notice_silent_machines", run: async (deps) => deps.noticeSilentMachines(await listPending(deps, "STORAGE_WATCH"), () => outOfTime(deps.remainingMs)) },
  { name: "notice_silent_fronts", run: async (deps) => deps.noticeSilentFronts(await listPending(deps, "FRONTCHECK"), () => outOfTime(deps.remainingMs)) },
  { name: "settle_transfers", run: (deps) => deps.settleTransfers(() => outOfTime(deps.remainingMs)) },
  { name: "purge_expired_carries", run: async (deps) => deps.purgeExpiredCarries(await listPending(deps, "CARRY#"), () => outOfTime(deps.remainingMs)) },
  { name: "purge_deleted_users", run: purgeDeletedUsers },
  { name: "purge_deleted_teams", run: purgeDeletedTeams },
  { name: "purge_retired_machines", run: purgeRetiredMachines },
  { name: "purge_moved_secrets", run: (deps) => deps.purgeMovedSecrets(() => outOfTime(deps.remainingMs)) },
  { name: "purge_archived_projects", run: purgeArchivedProjects },
];

// 1 つの仕事の失敗でほかの仕事を止めず、関数は正常に終わる（次の回が続ける）
export function createScheduledHandler(deps: Omit<ScheduledDeps, "remainingMs">): (event: unknown, context: Context) => Promise<void> {
  return async (_event, context) => {
    const work: ScheduledDeps = { ...deps, remainingMs: () => context.getRemainingTimeInMillis() };
    for (const job of JOBS) {
      try {
        await withStateChangeLog(deps.log.child({ job: job.name }), () => job.run(work));
      } catch (error) {
        deps.log.error("定期ジョブの仕事が失敗した", { job: job.name, error: errorName(error) });
      }
    }
  };
}
