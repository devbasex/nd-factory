import { readRow } from "@nd-factory/contracts/row-codec";
import { secretCodec, secretKey, secretNameKey, type SecretRow, secretShareCodec, secretShareKey, type SecretShareRow, secretShareTargetKey, secretValueKey } from "@nd-factory/contracts/rows/secrets";
import { cond, deleteIfVersion, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { type Loaded, loadProject, projectUnchanged } from "../projects/rows.ts";
import { sharedSecretRow } from "./delivery.ts";

// 移したかアーカイブしたプロジェクトのシークレットの行を消す定期の処理（docs/nd-factory/detail/secrets.md の「移したかアーカイブしたプロジェクトの行を消す」）。
// 一覧にも受け渡しにも出ない行（登録したときのチームが、今の割り当てと違う行）を、シークレット 1 件ずつ消す。
// ほかのプロジェクトへの渡し（#3674）のうち、使える条件（delivery.ts の sharedSecretRow）から外れたものも、1 件ずつ消す。
// 消した記録の行は書かない（前のチームはもうそのプロジェクトを見られないので、名前を引く人がいない）

export type PurgeSecretsDeps = { readonly db: Db; readonly log: Logger };

// 表 secrets を読む 1 頁の行の数
const SCAN_PAGE = 100;
// 置き場がプロジェクトの区切りの頭
const PROJECT_HOLDER = "HOLDER#prj_";
// 行の有無に依らず通る条件。暗号文の無い（値の無い）シークレットでも、書き込み全体を取り消させない
const ALWAYS = cond.or(cond.exists("pk"), cond.notExists("pk"));

type ProjectRows = { readonly byProject: ReadonlyMap<string, readonly SecretRow[]>; readonly shares: readonly Loaded<SecretShareRow>[] };

// 置き場がプロジェクトのシークレットの行をプロジェクトごとにまとめ、渡しの行を並べる。形を読めない行は消さない
async function projectRows(db: Db, outOfTime: () => boolean): Promise<ProjectRows | null> {
  const shares: Loaded<SecretShareRow>[] = [];
  const byProject = new Map<string, SecretRow[]>();
  let startKey: RowKey | null = null;
  do {
    if (outOfTime()) return null;
    const page: Awaited<ReturnType<Db["scan"]>> = await db.scan("secrets", { limit: SCAN_PAGE, startKey, consistent: true });
    for (const raw of page.items) {
      if (!String(raw["pk"]).startsWith(PROJECT_HOLDER)) continue;
      if (String(raw["sk"]).startsWith("SHARED#")) {
        const share = readRow(secretShareCodec, raw);
        if (share.ok) shares.push({ row: share.row, raw, stored: share.stored });
        continue;
      }
      if (!String(raw["sk"]).startsWith("SECRET#")) continue;
      const read = readRow(secretCodec, raw);
      if (!read.ok) continue;
      byProject.set(read.row.holder_id, [...(byProject.get(read.row.holder_id) ?? []), read.row]);
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return { byProject, shares };
}

// シークレット 1 件の行（シークレット・暗号文・名前）を消す書き込み
function removal(row: SecretRow): TransactItem[] {
  const named = { holder_id: row.holder_id, secret_id: row.secret_id, name: row.name, ...(row.team_id === undefined ? {} : { team_id: row.team_id }) };
  return [secretKey(named), secretValueKey(named), secretNameKey(named)].map((key): TransactItem => ({ table: "secrets", op: "delete", key, condition: ALWAYS, onConflict: "fail" }));
}

// 渡し 1 件の行（渡し・渡し先を探す行・渡し先の名前）を消す書き込み。3 つは同じトランザクションで作るので、渡しの行が読んだときのままなら、ほかの 2 つも同じ渡しのもの
function shareRemoval({ row, stored }: Loaded<SecretShareRow>): TransactItem[] {
  const { secret_id, holder_id, from_project_id } = row;
  const rest = [secretShareTargetKey({ holder_id: from_project_id, secret_id, to_project_id: holder_id }), secretNameKey(row)];
  return [
    deleteIfVersion({ table: "secrets", key: secretShareKey(row), expect: stored, onConflict: "fail" }),
    ...rest.map((key): TransactItem => ({ table: "secrets", op: "delete", key, condition: ALWAYS, onConflict: "fail" })),
  ];
}

// 渡し 1 件が使えなくなっていれば消す。どちらかのプロジェクトの行が無ければ、割り当てが分からないので消さない。
// プロジェクトの行は使えるかを見る前に読む。見る間に割り当てが変われば、書き込みの条件で外れて次の回に回る
async function purgeShare({ db, log }: PurgeSecretsDeps, share: Loaded<SecretShareRow>): Promise<"kept" | "deleted" | "left"> {
  const [from, to] = await Promise.all([loadProject(db, share.row.from_project_id), loadProject(db, share.row.holder_id)]);
  if (from === null || to === null || (await sharedSecretRow(db, share.row, to.row.current_team_id)) !== null) return "kept";
  const outcome = await writeAtomically(db, [...shareRemoval(share), projectUnchanged(from), projectUnchanged(to)], log);
  return outcome.ok ? "deleted" : "left";
}

// 事後条件: 残り時間が足りて失敗が無ければ、読んだ渡しのうち、使える条件から外れたものが無い。1 件の失敗で、ほかを止めない
async function purgeShares(deps: PurgeSecretsDeps, shares: readonly Loaded<SecretShareRow>[], outOfTime: () => boolean): Promise<void> {
  let [deleted, left] = [0, 0];
  const failures = new Set<string>();
  for (const [index, share] of shares.entries()) {
    if (outOfTime()) {
      left += shares.length - index;
      break;
    }
    try {
      const outcome = await purgeShare(deps, share);
      if (outcome === "deleted") deleted += 1;
      if (outcome === "left") left += 1;
    } catch (error) {
      failures.add(errorName(error));
    }
  }
  if (deleted > 0 || left > 0) deps.log.info("使えなくなったシークレットの渡しを消した", { deleted, left });
  if (failures.size > 0) deps.log.warn("使えなくなったシークレットの渡しの削除が途中で止まった", { failures: [...failures].slice(0, 5) });
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

// 事後条件: 残り時間が足りて失敗が無ければ、置き場がプロジェクトのシークレットのうち、登録したときのチームが今の割り当てと違う行が無い。
// プロジェクトの行が無ければ、割り当てが分からないので消さない。プロジェクトの行が読んだ後に変われば、そのシークレットは次の回に回す
export async function purgeMovedProjectSecrets(deps: PurgeSecretsDeps, outOfTime: () => boolean): Promise<void> {
  const found = await projectRows(deps.db, outOfTime);
  if (found === null) {
    deps.log.warn("残り時間が足りず、移したプロジェクトのシークレットを読み終えなかった");
    return;
  }
  // left は、残り時間が足りず、消すか確かめ終えずに次の回へ回したシークレットと、プロジェクトの行が読んだ後に変わって消さなかったシークレットの数
  let [deleted, left] = [0, 0];
  const failures = new Set<string>();
  for (const [projectId, rows] of found.byProject) {
    if (outOfTime()) {
      left += rows.length;
      continue;
    }
    try {
      const project = await loadProject(deps.db, projectId);
      if (project === null) continue;
      // 割り当ての無い（アーカイブした）プロジェクトは、どの行も今のチームのものでない
      const stale = rows.filter((row) => row.team_id !== project.row.current_team_id);
      for (const [index, row] of stale.entries()) {
        if (outOfTime()) {
          left += stale.length - index;
          break;
        }
        const outcome = await writeAtomically(deps.db, [...removal(row), projectUnchanged(project)], deps.log);
        if (outcome.ok) deleted += 1;
        else left += 1;
      }
    } catch (error) {
      failures.add(errorName(error));
    }
  }
  if (deleted > 0 || left > 0) deps.log.info("移したかアーカイブしたプロジェクトのシークレットを消した", { deleted, left });
  if (failures.size > 0) deps.log.warn("移したかアーカイブしたプロジェクトのシークレットの削除が途中で止まった", { failures: [...failures].slice(0, 5) });
  await purgeShares(deps, found.shares, outOfTime);
}
