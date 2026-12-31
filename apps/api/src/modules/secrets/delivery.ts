import { secretCodec, secretKey, type SecretRow, secretShareCodec, secretShareKey, type SecretShareRow } from "@nd-factory/contracts/rows/secrets";
import type { SessionAccountGroup } from "@nd-factory/contracts/rows/account-groups";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import type { Db } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import type { GithubApp } from "../projects/github-app.ts";
import { loadAll, loadProject, repositoriesOf } from "../projects/rows.ts";
import { usableInGroup } from "./account-groups.ts";

// 1 つのセッションに渡せるシークレットの決め方（docs/nd-factory/detail/secrets.md の「渡し方の決まり」）。値は読まない

type Holder = "user" | "project" | "team";
export type SessionSecret = { readonly holder: Holder; readonly row: SecretRow };
// 渡す相手。userId は席を照らし終えた人（利用者の置き場を含めないなら null）、teamId は今の割り当てのチーム、accountGroup はセッションの行のアカウントグループ
export type SessionOwner = { readonly userId: string | null; readonly projectId: string; readonly teamId: string; readonly accountGroup: SessionAccountGroup | undefined };

// リポジトリが非公開と確かめられたときだけ真。分からなければ公開とみなす
export type PrivateRepositoryCheck = (repository: RepositoryRow) => Promise<boolean>;

export function createPrivateRepositoryCheck(github: Pick<GithubApp, "installation"> | null, log: Logger): PrivateRepositoryCheck {
  return async ({ installation_id, github_repo }) => {
    if (github === null) return false;
    try {
      const found = await github.installation(installation_id);
      return found?.repositories.find((r) => r.name.toLowerCase() === github_repo.toLowerCase())?.private === true;
    } catch (error) {
      log.warn("リポジトリが公開かどうかを確かめられない", { error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  };
}

/** 多くのリポジトリを一度に確かめる間だけ、導入 1 つを 1 回だけ読む判定を作る */
export function createPrivateRepositoriesCheck(github: Pick<GithubApp, "installation"> | null, log: Logger): () => PrivateRepositoryCheck {
  return () => {
    const read = new Map<number, ReturnType<GithubApp["installation"]>>();
    const installation: GithubApp["installation"] = (id) => {
      const found = read.get(id) ?? github!.installation(id);
      read.set(id, found);
      return found;
    };
    return createPrivateRepositoryCheck(github === null ? null : { installation }, log);
  };
}

/** 公開のリポジトリを含むか、含まないと確かめられないプロジェクトか */
export async function isOpenProject(db: Db, isPrivate: PrivateRepositoryCheck, projectId: string): Promise<boolean> {
  const repositories = await repositoriesOf(db, projectId);
  return !(await Promise.all(repositories.map(({ row }) => isPrivate(row)))).every(Boolean);
}

/** 置き場 1 つのシークレットの行。値は読まない */
export const secretRowsOf = async (db: Db, holderId: string): Promise<SecretRow[]> => (await loadAll(db, secretCodec, secretKey({ holder_id: holderId, secret_id: "" }).pk, "SECRET#", "secrets")).map((r) => r.row);

/** 本人の置き場のうち、セッションのアカウントグループで使える行。同じグループのものを「どのグループでも使う」ものより先に並べる */
export async function ownSecretRows(db: Db, userId: string, accountGroup: SessionAccountGroup | undefined): Promise<SecretRow[]> {
  const [usable, rows] = await Promise.all([usableInGroup(db, userId, accountGroup), secretRowsOf(db, userId)]);
  const { own, shared } = usable(rows);
  return [...own, ...shared];
}

/** ミッションのセッションに渡す、本人のアカウントの値のある行のうち、そのアカウントグループで使えるもののすべて（ID の順）。同じ名前は 1 つだけにする。渡し方と渡すプロジェクトは見ない（docs/nd-factory/mission-freedom.md の「アカウントのシークレットをすべて渡す」） */
export const accountSecretRows = async (db: Db, userId: string, accountGroup: SessionAccountGroup | undefined): Promise<SecretRow[]> =>
  winningSecrets((await ownSecretRows(db, userId, accountGroup)).map((row) => ({ holder: "user", row })))
    .flatMap(({ row }) => (row.has_value ? [row] : []))
    .sort((a, b) => (a.secret_id < b.secret_id ? -1 : 1));

/**
 * 渡しの行が今も使えるなら、元のシークレットの行。使えなければ null（docs/nd-factory/detail/secrets.md の「別のプロジェクトへの渡し」）。使える条件はここだけに置く。
 * toTeamId は渡し先の今の割り当てのチーム。返す行の置き場は元のプロジェクトなので、渡し先の人への応答に holder_id・team_id・updated_by を出さない。
 * 元の行は Query で読む。定期ジョブの関数は、表 secrets の GetItem を許されていない
 */
export async function sharedSecretRow(db: Db, share: SecretShareRow, toTeamId: string | undefined): Promise<SecretRow | null> {
  if (share.team_id !== toTeamId) return null;
  const { pk, sk } = secretKey({ holder_id: share.from_project_id, secret_id: share.secret_id });
  const [project, [secret]] = await Promise.all([loadProject(db, share.from_project_id), loadAll(db, secretCodec, pk, sk ?? "", "secrets")]);
  if (secret === undefined || project?.row.current_team_id !== share.from_team_id || secret.row.team_id !== share.from_team_id) return null;
  return secret.row;
}

/** ほかのプロジェクトから渡され、今も使えるシークレット。row は元の行 */
export async function receivedSecrets(db: Db, projectId: string, teamId: string): Promise<{ readonly share: SecretShareRow; readonly row: SecretRow }[]> {
  const shares = await loadAll(db, secretShareCodec, secretShareKey({ holder_id: projectId, secret_id: "" }).pk, "SHARED#", "secrets");
  const read = await Promise.all(shares.map(async ({ row: share }) => ({ share, row: await sharedSecretRow(db, share, teamId) })));
  return read.flatMap(({ share, row }) => (row === null ? [] : [{ share, row }]));
}

/** ほかのプロジェクトから渡され、今も使えるシークレットの、元の行 */
export const receivedSecretRows = async (db: Db, projectId: string, teamId: string): Promise<SecretRow[]> => (await receivedSecrets(db, projectId, teamId)).map(({ row }) => row);

/** このセッションに渡してよい行を、優先する置き場（利用者・プロジェクト・チーム）の順に返す。選んでいないプロジェクトの行・別のアカウントグループの行・前のチームが登録した行は含めない。ほかのプロジェクトから渡されたものは、プロジェクトのものとして扱う */
export async function readSessionSecrets(db: Db, { userId, projectId, teamId, accountGroup }: SessionOwner): Promise<SessionSecret[]> {
  const [user, project, received, team] = await Promise.all([userId === null ? [] : ownSecretRows(db, userId, accountGroup), secretRowsOf(db, projectId), receivedSecretRows(db, projectId, teamId), secretRowsOf(db, teamId)]);
  const selected = (row: SecretRow) => row.project_ids?.includes(projectId) === true;
  return [
    ...user.filter(selected).map((row) => ({ holder: "user" as const, row })),
    ...[...project.filter((row) => row.team_id === teamId), ...received].map((row) => ({ holder: "project" as const, row })),
    ...team.filter(selected).map((row) => ({ holder: "team" as const, row })),
  ];
}

/** 同じ名前ごとに勝つ 1 つ。値のある行を先にし、その中では優先する置き場の順にする */
export function winningSecrets(candidates: readonly SessionSecret[]): SessionSecret[] {
  const byName = new Map<string, SessionSecret>();
  for (const candidate of candidates) {
    const held = byName.get(candidate.row.name);
    if (held === undefined || (!held.row.has_value && candidate.row.has_value)) byName.set(candidate.row.name, candidate);
  }
  return [...byName.values()].sort((a, b) => (a.row.name < b.row.name ? -1 : 1));
}

/** このリポジトリでの渡し方。公開リポジトリでは「いつも渡す」も、始めるときに選んだ回だけにする */
export async function deliveryOf(secrets: readonly SessionSecret[], isPrivate: () => Promise<boolean>): Promise<(secret: SessionSecret) => "always" | "ask"> {
  const always = secrets.some(({ row }) => row.delivery === "always" && row.has_value) && (await isPrivate());
  return ({ row }) => (always ? row.delivery : "ask");
}
