import { type RepositoryFacts, SESSION_BRANCHES_FORM, SESSION_BRANCHES_PREFIX, sessionBranchesCodec, sessionBranchesKey, type SessionBranchesRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { type FormDeps, mayWriteOwnForm } from "@nd-factory/core/data-form-writes";
import type { Db } from "@nd-factory/core/db";
import { type Reading, readingOf } from "@nd-factory/core/reading";
import { load, loadAll } from "../projects/rows.ts";
import { ANY } from "./rows.ts";

// リポジトリのブランチの一覧の 2 つの形（docs/nd-factory/detail/database.md の「手元の会話のテーブル」）。前の形はセッションのコンテナの行に、新しい形は別の行に置く。
// 書いてよければ新しい形で書き、前の形の行は、マシンの知らせを受けたときに移す。もう分けた行は、前の形へ戻さない

type Facts = SessionContainerRow["repository_facts"];
type Session = Pick<SessionContainerRow, "machine_id" | "session_id">;

/** ブランチの一覧を別の行に分けた、新しい形か。リポジトリの値をまだ知らせていない行は、前の形とみなす */
const isApart = (facts: Facts): boolean => facts !== undefined && facts.branches === undefined;

const branchesPut = ({ machine_id, session_id }: Session, branches: readonly string[]): TransactItem => ({
  ...putIfAbsent({ table: "local", item: rowToCreate(sessionBranchesCodec, { version: 1, machine_id, session_id, branches: [...branches] }), onConflict: "fail" }),
  condition: ANY,
});

/** コンテナの行に置くリポジトリの値（変えなければ空）と、分けた行の書き込み */
export type BranchesWrite = { readonly patch: { readonly repository_facts?: NonNullable<Facts> }; readonly writes: readonly TransactItem[] };
const UNCHANGED: BranchesWrite = { patch: {}, writes: [] };

/** ブランチの一覧を分けた形で書いてよいかを選ぶ関数。選べないこと（unreadable）を、書けないことと分けて返す。利用者の行を読むので、前の形の行を書くときだけ呼ぶ */
type MaySplit = () => Promise<Reading<boolean>>;

/** 持ち主の行を分けた形で書いてよいか。選べなければ記録に残す */
export const maySplitBranches =
  (deps: FormDeps, userId: string): MaySplit =>
  async () => {
    const chosen = await readingOf(() => mayWriteOwnForm(deps, userId, SESSION_BRANCHES_FORM));
    if (chosen.kind === "unreadable") deps.log?.warn("ブランチの一覧を書く形を選べない。前の形のまま書く", { error: chosen.error instanceof Error ? chosen.error.name : "unknown" });
    return chosen;
  };

/** 分けた形で書くか。書いてよいと確かめたときだけ真。選べなければ、どの版も読める前の形のまま書き、次に書くときにまた選ぶ */
const splits = (chosen: Reading<boolean>): boolean => chosen.kind === "found" && chosen.value;

function splitFacts(session: Session, { branches, ...rest }: RepositoryFacts): BranchesWrite {
  return { patch: { repository_facts: rest }, writes: [branchesPut(session, branches)] };
}

/** 前の形の行が持つ値。ブランチの一覧をもう分けたか、値をまだ知らせていなければ null */
const wholeFacts = (facts: Facts): RepositoryFacts | null => (facts?.branches === undefined ? null : { ...facts, branches: facts.branches });

/** マシンの知らせを受けたセッションの、リポジトリの値の書き込み。知らせに値が無くても、前の形の行は分けた形へ移す */
export async function reportedBranches(row: SessionContainerRow, reported: RepositoryFacts | undefined, maySplit: MaySplit): Promise<BranchesWrite> {
  const facts = reported ?? wholeFacts(row.repository_facts);
  if (facts === null) return UNCHANGED;
  if (isApart(row.repository_facts) || splits(await maySplit())) return splitFacts(row, facts);
  return reported === undefined ? UNCHANGED : { patch: { repository_facts: reported }, writes: [] };
}

/** 別の PC へ移すセッションの、移す先のリポジトリの値の書き込み。前の形のままなら、コンテナの行と一緒に写るので空 */
export async function movedBranches(db: Db, source: SessionContainerRow, target: Session, maySplit: MaySplit): Promise<BranchesWrite> {
  if (isApart(source.repository_facts)) {
    const loaded = await load<SessionBranchesRow>(db, sessionBranchesCodec, sessionBranchesKey(source), "local");
    return loaded === null ? UNCHANGED : { patch: {}, writes: [branchesPut(target, loaded.row.branches)] };
  }
  const facts = wholeFacts(source.repository_facts);
  return facts !== null && splits(await maySplit()) ? splitFacts(target, facts) : UNCHANGED;
}

/** 1 台のマシンのセッションの、一覧に出すリポジトリの値を返す関数。分けた行は、頼まれていて、分けたセッションがあるときだけ読む。読まなかったときと、行が無いときは、ブランチの一覧を空にし、残りの数も付けない */
export async function repositoryFactsReader(db: Db, machineId: string, rows: readonly SessionContainerRow[], isAsked: boolean): Promise<(row: SessionContainerRow) => RepositoryFacts | null> {
  const isNeeded = isAsked && rows.some((row) => isApart(row.repository_facts));
  const apart = isNeeded ? await loadAll<SessionBranchesRow>(db, sessionBranchesCodec, `MACHINE#${machineId}`, SESSION_BRANCHES_PREFIX, "local", false) : [];
  const branchesOf = new Map(apart.map(({ row }) => [row.session_id, row.branches]));
  return ({ session_id, repository_facts: facts }) => {
    if (facts === undefined) return null;
    const branches = facts.branches ?? branchesOf.get(session_id);
    if (branches !== undefined) return { ...facts, branches };
    const { branches_remaining: _remaining, ...rest } = facts;
    return { ...rest, branches: [] };
  };
}
