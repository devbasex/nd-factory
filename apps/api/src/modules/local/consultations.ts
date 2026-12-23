import { sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { GithubApp } from "../projects/github-app.ts";
import { loadAll, repositoriesOf, workProjectOf } from "../projects/rows.ts";
import { currentRepository } from "../projects/work-repository.ts";
import { isSolo } from "../teams/teams.ts";

// 仕事のリポジトリの相談のセッション（docs/nd-factory/mission-work.md の「相談のコンテナ」）が、ふつうのセッションと違う所。
// 会話を残す長さ・本人のほかに見せないこと（I36）・GitHub で private と確かめること（I38）

export const readContainers = async (db: Db, machineId: string): Promise<SessionContainerRow[]> => (await loadAll<SessionContainerRow>(db, sessionContainerCodec, `MACHINE#${machineId}`, "CONTAINER#", "local")).map((l) => l.row);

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

/** この主体に見せないセッションか。仕事のリポジトリのセッションは、そのプロジェクトを名指しで選んでいない委任には、無いときと同じに扱う（I36） */
export async function hiddenContainers(ctx: HandlerContext, machineIds: readonly string[]): Promise<ReadonlySet<string>> {
  const { principal } = ctx;
  if (principal.kind !== "delegation") return new Set();
  const rows = (await Promise.all(machineIds.map((id) => readContainers(ctx.db, id)))).flat();
  const others = rows.filter((row) => !principal.scope.projectIds.some((id) => id === row.project_id));
  const work = await Promise.all(others.map((row) => isWorkSession(ctx.db, row)));
  return new Set(others.filter((_row, k) => work[k]).map((row) => row.session_id));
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
  for (const prefix of [`SESSION#${containerId}#`, `TAIL#${containerId}#`, `STATUS#${containerId}#`, `GITHUB#${containerId}#`, "INPUT#"]) {
    let startKey: StoredRow | null = null;
    do {
      const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: prefix } }, { limit: PURGE_BATCH, consistent: true, startKey });
      const rows = page.items.filter((row) => (row["container_id"] ?? row["session_id"]) === containerId);
      const writes = rows.map((row): TransactItem => ({ table: "local", op: "delete", key: { pk, sk: String(row["sk"]) }, condition: ALWAYS, onConflict: "fail" }));
      if (writes.length > 0 && !(await writeAtomically(db, writes)).ok) throw new Error("相談の会話の削除が外れた");
      startKey = page.lastKey;
    } while (startKey !== null);
  }
}
