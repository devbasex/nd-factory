import { type PurgeMarkRow, purgeMarkCodec, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { readEveryMachine, readOwnerMachines } from "../machines/rows.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { load, loadAll, repositoriesOf, workProjectOf } from "../projects/rows.ts";
import { currentRepository } from "../projects/work-repository.ts";
import { isSolo } from "../teams/teams.ts";
import { isMovedAway } from "./rows.ts";

// 仕事のリポジトリの相談のセッション（docs/nd-factory/mission-work.md の「相談のコンテナ」）が、ふつうのセッションと違う所。
// 会話を残す長さ・本人のほかに見せないこと（I36）。設定の控えを渡す前に GitHub で private と確かめること（I38）も持つ

/** マシンのセッションのコンテナの行。consistent を偽にするのは、短い間隔で読み直す表示だけ */
export const readContainers = async (db: Db, machineId: string, consistent = true): Promise<SessionContainerRow[]> =>
  (await loadAll<SessionContainerRow>(db, sessionContainerCodec, `MACHINE#${machineId}`, "CONTAINER#", "local", consistent)).map((l) => l.row);

/** 本人のセッション 1 つを、本人のどの PC にあるかによらずに引く。別の PC へ移した後の古い行は見ない */
export async function ownSessionOf(db: Db, userId: Id<"usr">, sessionId: string): Promise<SessionContainerRow | undefined> {
  const machines = await readOwnerMachines(db, userId);
  const rows = (await Promise.all(machines.map(({ machine_id }) => readContainers(db, machine_id)))).flat();
  return rows.find((row) => row.session_id === sessionId && !isMovedAway(row));
}

/** 会話を残す長さ（秒） */
const RETENTION_SECONDS = 30 * 86_400;
const CONSULTATION_RETENTION_SECONDS = 7 * 86_400;

/** コンテナごとの、会話を残す長さ（秒） */
export type Retention = (containerId: string) => number;

/** このマシンの会話を残す長さ。相談は 7 日、ほかは 30 日 */
export async function retentionOf(db: Db, machineId: string): Promise<Retention> {
  const consultations = new Set((await readContainers(db, machineId)).filter((row) => row.consultation !== undefined).map((row) => row.session_id as string));
  return (containerId) => (consultations.has(containerId) ? CONSULTATION_RETENTION_SECONDS : RETENTION_SECONDS);
}

/** 仕事のリポジトリのセッションか。登録を解除した後も同じ答えになるよう、今の登録でなく、始めたときのチーム（1 人だけのチーム）で見分ける */
export const isWorkSession = async (db: Db, row: Pick<SessionContainerRow, "consultation" | "team_id">): Promise<boolean> => row.consultation !== undefined || (await isSolo(db, row.team_id as Id<"team">));

/**
 * この主体に見せないセッション。仕事のリポジトリのセッションは、そのプロジェクトを名指しで選んでいない委任には、無いときと同じに扱う（I36）。
 * 別の PC へ移したセッションは、元の PC の行を消した後も会話が残るので、持ち主の全部の PC の行で決める。登録を解除した PC も、行が消えるまでは見る
 */
export async function hiddenContainers(ctx: HandlerContext): Promise<ReadonlySet<string>> {
  return ctx.principal.kind === "delegation" ? (await delegatedContainers(ctx.db, ctx.principal)).hidden : new Set();
}

/** 委任から見た、持ち主の全部の PC のセッション。known は行のあるもの、hidden はそのうち委任に見せないもの */
async function delegatedContainers(db: Db, principal: Extract<Principal, { kind: "delegation" }>): Promise<{ readonly known: ReadonlySet<string>; readonly hidden: ReadonlySet<string> }> {
  const machines = await readEveryMachine(db, principal.userId);
  const rows = (await Promise.all(machines.map((m) => readContainers(db, m.machine_id)))).flat();
  const others = rows.filter((row) => !principal.scope.projectIds.some((id) => id === row.project_id));
  const work = await Promise.all(others.map((row) => isWorkSession(db, row)));
  return { known: new Set(rows.map((row) => row.session_id)), hidden: new Set(others.filter((_row, k) => work[k]).map((row) => row.session_id)) };
}

/** nd ランタイムが報告したセッションを、この主体に見せるか。委任には、行が無く、どのプロジェクトのものか見分けられないもの（unknown）も見せない */
export type ContainerVisibility = { readonly unknown: boolean; readonly shows: (sessionId: string) => boolean };

export async function containerVisibility({ principal, db }: HandlerContext): Promise<ContainerVisibility> {
  if (principal.kind !== "delegation") return { unknown: true, shows: () => true };
  const { known, hidden } = await delegatedContainers(db, principal);
  return { unknown: false, shows: (sessionId) => known.has(sessionId) && !hidden.has(sessionId) };
}

/** 本人の仕事のリポジトリが、今も GitHub で private か。確かめられなければ偽（I38） */
export async function isWorkRepositoryPrivate(github: Pick<GithubApp, "contents" | "installation"> | null | undefined, db: Db, userId: string, projectId: string): Promise<boolean> {
  if (github == null || (await workProjectOf(db, userId))?.row.project_id !== projectId) return false;
  const stored = (await repositoriesOf(db, projectId)).find((r) => r.row.primary)?.row;
  if (stored === undefined) return false;
  const primary = await currentRepository(github, stored);
  try {
    const { visibility } = await (await github.contents(primary.installation_id, primary.github_repo, "contents")).query("visibility");
    return visibility === "PRIVATE";
  } catch {
    return false;
  }
}

/** 1 回に消す行の数 */
const PURGE_BATCH = 25;
const ALWAYS = cond.or(cond.exists("pk"), cond.notExists("pk"));

/** 相談 1 つの会話・末尾・状態・入力と、GitHub への書き込みの依頼と許可の行を、期限を待たずに消す。途中で止まっても、もう一度呼べば続きから消す */
export async function purgeConversation(db: Db, machineId: string, containerId: string): Promise<void> {
  const pk = `MACHINE#${machineId}`;
  for (const prefix of [`SESSION#${containerId}#`, `FILES#${containerId}#`, `TAIL#${containerId}#`, `STATUS#${containerId}#`, `COMMANDS#${containerId}#`, `GITHUB#${containerId}#`, `MARK#${containerId}`, "INPUT#"]) {
    let startKey: StoredRow | null = null;
    do {
      const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: prefix } }, { limit: PURGE_BATCH, consistent: true, startKey });
      const rows = page.items.filter((row) => (row["container_id"] ?? row["session_id"]) === containerId);
      // 消した相談の印の行を作り直さないよう、変化の印を進めない
      const writes = rows.map((row): TransactItem => ({ table: "local", op: "delete", key: { pk, sk: String(row["sk"]) }, condition: ALWAYS, onConflict: "fail", marks: [] }));
      if (writes.length > 0 && !(await writeAtomically(db, writes)).ok) throw new Error("相談の会話の削除が外れた");
      startKey = page.lastKey;
    } while (startKey !== null);
  }
}

// 持ち主のほかの PC と、そこにある同じセッションの行
async function elsewhere(db: Db, userId: string, row: SessionContainerRow): Promise<{ machineId: string; row: SessionContainerRow | undefined }[]> {
  const machines = (await readOwnerMachines(db, userId as Id<"usr">)).filter((m) => m.machine_id !== row.machine_id);
  return Promise.all(machines.map(async (m) => ({ machineId: m.machine_id, row: (await readContainers(db, m.machine_id)).find((r) => r.session_id === row.session_id) })));
}

const isLive = ({ row }: { readonly row: SessionContainerRow | undefined }): boolean => row !== undefined && row.moved_to === undefined;

/**
 * 相談のコンテナを消したときの、会話の片付け。別の PC で続いていれば、続いている会話の前の分として残す。続いていなければ、移してきたどの PC の分も消す。
 * コンテナの行より先に呼ぶ。行を先に消すと、途中で止まったときに続きから消せない
 */
export async function purgeConsultation(db: Db, userId: string | undefined, row: SessionContainerRow): Promise<void> {
  const others = userId === undefined ? [] : await elsewhere(db, userId, row);
  if (others.some(isLive)) return;
  for (const machineId of [...others.map((o) => o.machineId), row.machine_id]) await purgeConversation(db, machineId, row.session_id);
}

/**
 * 登録を解除した PC で続いていた相談の、元の PC に残した会話を消す（定期ジョブ）。元の PC の行を消した後は、この PC の行だけが相談だと示すので、行を消す前に呼ぶ。
 * 元の PC に行が残っていれば、その行を削除したときに消える
 */
export async function purgeLeftConsultations(db: Db, machineId: string): Promise<void> {
  const mark = await load<PurgeMarkRow>(db, purgeMarkCodec, { pk: `MACHINE#${machineId}`, sk: "PURGE" }, "local");
  if (mark === null) return;
  for (const row of (await readContainers(db, machineId)).filter((r) => r.consultation !== undefined && r.moved_from !== undefined && r.moved_to === undefined)) {
    const others = await elsewhere(db, mark.row.user_id, row);
    if (others.some(isLive)) continue;
    for (const other of others.filter((o) => o.row === undefined)) await purgeConversation(db, other.machineId, row.session_id);
  }
}
