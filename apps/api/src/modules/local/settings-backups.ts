import type { SettingsBackupHanded, SettingsBackupUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { settingsBackupCodec, settingsBackupKey, type SettingsBackupRow } from "@nd-factory/contracts/rows/local/settings-backups";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newBackupServerId } from "@nd-factory/core/ids";
import { sha256Hex, teamEnabled } from "../machines/rows.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { load, type Loaded, repositoriesOf, workProjectOf } from "../projects/rows.ts";
import { type BackupFileText, buildSettingsBackup, type SkippedSetting } from "../projects/settings-backup.ts";
import { currentRepository } from "../projects/work-repository.ts";
import { isWorkRepositoryPrivate } from "./consultations.ts";
import { ownerAsks } from "./owner-asks.ts";

// 設定の控えを書く指示と、中身の受け渡し（docs/nd-factory/detail/settings-backup.md の「控えの状態」）。
// 書くのは持ち主の PC の nd ランタイムで、ここは状態の行だけを書く（止めた控えを本人が選ぶ操作は ../projects/settings-backup-choose.ts）。トグル settings_backup を見るのは呼び手

/** 書いた控えを、今の設定と比べ直す間隔。比べるたびに設定の行をすべて読むので、ハートビートごとには比べない */
const CHECK_MS = 10 * 60_000;
/** 中身を渡したマシンの結果を待つ長さ。過ぎたら、書けなかったものとして、どのマシンにも渡し直す */
const HANDED_MS = 10 * 60_000;

type Owned = Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">;

const loadState = (db: Db, userId: string): Promise<Loaded<SettingsBackupRow> | null> => load(db, settingsBackupCodec, settingsBackupKey({ user_id: userId }), "local");

// 読んだ行を書き換える。並んだ書き込みに負けたら偽
async function save(db: Db, read: Loaded<SettingsBackupRow>, patch: Partial<SettingsBackupRow>, nowMs: number): Promise<boolean> {
  const next = { ...read.row, ...patch, updated_at: new Date(nowMs).toISOString() };
  // まだどの PC にも渡していない控えになる書き込みだけが、PC の受け取るものを増やす
  const marks = next.state === "pending" && next.handed === null ? await ownerAsks(db, next.user_id as Id<"usr">) : [];
  return (await writeAtomically(db, [{ ...replaceRead({ table: "local", codec: settingsBackupCodec, read, next, onConflict: "fail" }), marks }])).ok;
}

/**
 * 止めた控えを、nd ランタイムが書ける状態へ戻す書き込み。止めた控えでなければ null。
 * commit は本人が見た控えのコミットで、nd ランタイムは、控えがそこから変わっていないときだけ書く
 */
export async function rewriteStoppedBackup(db: Db, { userId, projectId, commit }: { readonly userId: Id<"usr">; readonly projectId: string; readonly commit: string }, now: string): Promise<TransactItem | null> {
  const read = await loadState(db, userId);
  if (read === null || read.row.project_id !== projectId || read.row.state !== "stopped") return null;
  return { ...replaceRead({ table: "local", codec: settingsBackupCodec, read, next: { ...read.row, state: "pending", commit, updated_at: now }, onConflict: "state_mismatch" }), marks: await ownerAsks(db, userId) };
}

// 控えを書く ndf-home のプロジェクト。登録していないか、移す途中か、このマシンで使用しないチームのものなら null
async function homeOf(db: Db, machine: Owned): Promise<string | null> {
  const project = (await workProjectOf(db, machine.user_id))?.row;
  if (project?.current_team_id === undefined || project.transfer_in_progress !== undefined) return null;
  return teamEnabled(machine, project.current_team_id) ? project.project_id : null;
}

const isWaiting = ({ handed }: SettingsBackupRow, nowMs: number): boolean => handed !== null && nowMs - Date.parse(handed.handed_at) < HANDED_MS;

// 書いた時刻とサーバーの ID を除いた、項目だけの要約値
const digestOf = (files: readonly BackupFileText[]): string => sha256Hex(JSON.stringify(files.map(({ path, text }) => [path, (JSON.parse(text) as { readonly items: unknown }).items])));

async function contentOf(db: Db, row: SettingsBackupRow, nowMs: number) {
  const built = await buildSettingsBackup(db, row.user_id as Id<"usr">, { server_id: row.server_id, written_at: new Date(nowMs).toISOString() });
  return { ...built, digest: digestOf(built.files) };
}

/** このマシンに控えを書かせるか。初めてか、書いた後に設定が変わっていれば、まだ書いていないことを行に残す。止めた控えは、人が選ぶまで書かせない */
export async function settingsBackupWanted(db: Db, machine: Owned, nowMs: number): Promise<boolean> {
  const projectId = await homeOf(db, machine);
  if (projectId === null) return false;
  const read = await loadState(db, machine.user_id);
  const now = new Date(nowMs).toISOString();
  const fresh = { project_id: projectId, state: "pending" as const, digest: null, commit: null, pull_number: null, written_at: null, checked_at: now, handed: null };
  if (read === null) {
    const item = rowToCreate(settingsBackupCodec, { version: 1, user_id: machine.user_id, server_id: newBackupServerId(), ...fresh, updated_at: now });
    return (await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), marks: await ownerAsks(db, machine.user_id as Id<"usr">) }])).ok;
  }
  const { row } = read;
  if (row.project_id !== projectId) return save(db, read, fresh, nowMs);
  switch (row.state) {
    case "stopped":
      return false;
    case "pending":
      return !isWaiting(row, nowMs);
    case "written": {
      if (nowMs - Date.parse(row.checked_at) < CHECK_MS) return false;
      const isChanged = (await contentOf(db, row, nowMs)).digest !== row.digest;
      const isSaved = await save(db, read, { checked_at: now, ...(isChanged ? { state: "pending" as const } : {}) }, nowMs);
      return isChanged && isSaved;
    }
  }
}

/** フロントに出す控えの状態。PC がつながっていない間の変更も出せるよう、書いた控えは今の設定とその場で比べる。行は書き換えない */
export async function settingsBackupStatus(db: Db, { userId, projectId }: { readonly userId: Id<"usr">; readonly projectId: string }, nowMs: number): Promise<{ readonly state: SettingsBackupRow["state"]; readonly written_at: string | null }> {
  const row = (await loadState(db, userId))?.row;
  if (row === undefined || row.project_id !== projectId) return { state: "pending", written_at: null };
  const isChanged = row.state === "written" && (await contentOf(db, row, nowMs)).digest !== row.digest;
  return { state: isChanged ? "pending" : row.state, written_at: row.written_at ?? null };
}

export type SettingsBackupGiven = { readonly backup: SettingsBackupHanded; readonly skipped: readonly SkippedSetting[] } | { readonly backup: null; readonly reason: "not_wanted" | "repository_not_private" };

/** 控えの中身を、書かせるマシンへ渡す。渡したことを行に残し、結果を待つ間はほかのマシンへ渡さない */
export async function settingsBackupGet(github: Pick<GithubApp, "contents" | "installation"> | null | undefined, db: Db, machine: Owned, nowMs: number): Promise<SettingsBackupGiven> {
  const notWanted = { backup: null, reason: "not_wanted" } as const;
  const projectId = await homeOf(db, machine);
  const read = await loadState(db, machine.user_id);
  if (projectId === null || read === null || read.row.project_id !== projectId || read.row.state !== "pending") return notWanted;
  // 同じマシンへは、応答が届かなかったときのために渡し直す
  if (isWaiting(read.row, nowMs) && read.row.handed?.machine_id !== machine.machine_id) return notWanted;
  if (!(await isWorkRepositoryPrivate(github, db, machine.user_id, projectId))) return { backup: null, reason: "repository_not_private" };
  const primary = (await repositoriesOf(db, projectId)).find(({ row }) => row.primary)?.row;
  if (primary === undefined) return notWanted;
  const { github_repo } = await currentRepository(github, primary);
  const { files, skipped, digest } = await contentOf(db, read.row, nowMs);
  if (!(await save(db, read, { handed: { machine_id: machine.machine_id, digest, handed_at: new Date(nowMs).toISOString() } }, nowMs))) return notWanted;
  return { backup: { digest, repository: github_repo, commit: read.row.commit, files: [...files] }, skipped };
}

/** 書いたか止めた結果を行に残す。最後に渡したマシンと中身の結果でなければ closed */
export async function settingsBackupUpdate(db: Db, machine: Pick<Owned, "machine_id" | "user_id">, { digest, outcome }: SettingsBackupUpdateRequest, nowMs: number): Promise<"recorded" | "closed"> {
  const read = await loadState(db, machine.user_id);
  const handed = read?.row.handed ?? null;
  if (read === null || handed === null || handed.machine_id !== machine.machine_id || handed.digest !== digest) return "closed";
  // 渡した後に変わった設定は、渡した時刻から数えて比べ直す
  const written = outcome.state === "written" ? { digest, commit: outcome.commit, written_at: handed.handed_at, checked_at: handed.handed_at } : {};
  return (await save(db, read, { state: outcome.state, pull_number: outcome.pull_number, handed: null, ...written }, nowMs)) ? "recorded" : "closed";
}
