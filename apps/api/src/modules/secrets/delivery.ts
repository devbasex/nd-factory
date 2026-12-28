import { secretCodec, secretKey, type SecretRow } from "@nd-factory/contracts/rows/secrets";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import type { Db } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import type { GithubApp } from "../projects/github-app.ts";
import { loadAll } from "../projects/rows.ts";

// 1 つのセッションに渡せるシークレットの決め方（docs/nd-factory/detail/secrets.md の「渡し方の決まり」）。値は読まない

type Holder = "user" | "project" | "team";
export type SessionSecret = { readonly holder: Holder; readonly row: SecretRow };
// 渡す相手。userId は席を照らし終えた人（利用者の置き場を含めないなら null）、teamId は今の割り当てのチーム
export type SessionOwner = { readonly userId: string | null; readonly projectId: string; readonly teamId: string };

// リポジトリが非公開と確かめられたときだけ真。分からなければ公開とみなす
export type PrivateRepositoryCheck = (repository: RepositoryRow) => Promise<boolean>;

export function createPrivateRepositoryCheck(github: GithubApp | null, log: Logger): PrivateRepositoryCheck {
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

/** 置き場 1 つのシークレットの行。値は読まない */
export const secretRowsOf = async (db: Db, holderId: string): Promise<SecretRow[]> => (await loadAll(db, secretCodec, secretKey({ holder_id: holderId, secret_id: "" }).pk, "SECRET#", "secrets")).map((r) => r.row);

/** ミッションのセッションに渡す、本人のアカウントの値のある行のすべて（ID の順）。渡し方と渡すプロジェクトは見ない（docs/nd-factory/mission-freedom.md の「アカウントのシークレットをすべて渡す」） */
export const accountSecretRows = async (db: Db, userId: string): Promise<SecretRow[]> => (await secretRowsOf(db, userId)).filter((row) => row.has_value).sort((a, b) => (a.secret_id < b.secret_id ? -1 : 1));

/** このセッションに渡してよい行を、優先する置き場（利用者・プロジェクト・チーム）の順に返す。選んでいないプロジェクトの行と、前のチームが登録した行は含めない */
export async function readSessionSecrets(db: Db, { userId, projectId, teamId }: SessionOwner): Promise<SessionSecret[]> {
  const [user, project, team] = await Promise.all([userId === null ? [] : secretRowsOf(db, userId), secretRowsOf(db, projectId), secretRowsOf(db, teamId)]);
  const selected = (row: SecretRow) => row.project_ids?.includes(projectId) === true;
  return [
    ...user.filter(selected).map((row) => ({ holder: "user" as const, row })),
    ...project.filter((row) => row.team_id === teamId).map((row) => ({ holder: "project" as const, row })),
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
