import { type RepositoryFacts, SESSION_BRANCHES_PREFIX, sessionBranchesCodec, sessionBranchesKey, type SessionBranchesRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { load, loadAll } from "../projects/rows.ts";
import { ANY } from "./rows.ts";

// リポジトリのブランチの一覧の 2 つの形（docs/nd-factory/change-marks.md の「行を小さくする」）。前の形はセッションのコンテナの行に、新しい形は別の行に置く。
// 書き手は、読んだ行の形のまま書く。前の形の行を新しい形へは移さない

type Facts = SessionContainerRow["repository_facts"];
type Session = Pick<SessionContainerRow, "machine_id" | "session_id">;

/** ブランチの一覧を別の行に分けた、新しい形か。リポジトリの値をまだ知らせていない行は、前の形とみなす */
const isApart = (facts: Facts): boolean => facts !== undefined && facts.branches === undefined;

const branchesPut = ({ machine_id, session_id }: Session, branches: readonly string[]): TransactItem => ({
  ...putIfAbsent({ table: "local", item: rowToCreate(sessionBranchesCodec, { version: 1, machine_id, session_id, branches: [...branches] }), onConflict: "fail" }),
  condition: ANY,
});

/** 知らせを受けたリポジトリの値のうち、コンテナの行に置くもの */
export function storedFacts(row: SessionContainerRow, reported: RepositoryFacts): NonNullable<Facts> {
  const { branches: _apart, ...rest } = reported;
  return isApart(row.repository_facts) ? rest : reported;
}

/** 知らせを受けたリポジトリの値のうち、分けた行に置くものの書き込み。前の形なら空 */
export const apartBranches = (row: SessionContainerRow, { branches }: RepositoryFacts): readonly TransactItem[] => (isApart(row.repository_facts) ? [branchesPut(row, branches)] : []);

/** 別の PC へ移すセッションの、分けたブランチの一覧の写し。前の形なら、コンテナの行と一緒に写るので空 */
export async function movedBranches(db: Db, source: SessionContainerRow, target: Session): Promise<readonly TransactItem[]> {
  if (!isApart(source.repository_facts)) return [];
  const loaded = await load<SessionBranchesRow>(db, sessionBranchesCodec, sessionBranchesKey(source), "local");
  return loaded === null ? [] : [branchesPut(target, loaded.row.branches)];
}

/** 1 台のマシンのセッションの、一覧に出すリポジトリの値を返す関数。分けた行は、頼まれていて、分けたセッションがあるときだけ読む。読まなかったときと、行が無いときは、ブランチの一覧を空にする */
export async function repositoryFactsReader(db: Db, machineId: string, rows: readonly SessionContainerRow[], isAsked: boolean): Promise<(row: SessionContainerRow) => RepositoryFacts | null> {
  const isNeeded = isAsked && rows.some((row) => isApart(row.repository_facts));
  const apart = isNeeded ? await loadAll<SessionBranchesRow>(db, sessionBranchesCodec, `MACHINE#${machineId}`, SESSION_BRANCHES_PREFIX, "local", false) : [];
  const branchesOf = new Map(apart.map(({ row }) => [row.session_id, row.branches]));
  return ({ session_id, repository_facts: facts }) => (facts === undefined ? null : { ...facts, branches: facts.branches ?? branchesOf.get(session_id) ?? [] });
}
