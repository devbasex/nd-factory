import { type Consultation, isPausedContainer, type MachineRow, SESSION_SECRETS_MAX, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { SessionAccountGroup } from "@nd-factory/contracts/rows/account-groups";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { accountSecretRows } from "../../secrets/delivery.ts";
import { failedAtLimit } from "../../teams/rules.ts";
import type { LocalDeps } from "../deps.ts";
import { readContainers } from "../consultations.ts";
import { stillSeated } from "../session-givable.ts";
import { accountDigest, chooseSecrets, secretsAfterChange, takesAccountSecrets, takesLiveSecrets, wantsSecrets } from "../session-secrets.ts";
import { type Change, changeHandler } from "./changes.ts";
import { NOT_FOUND, type Patch, STATE_MISMATCH, accepted, patched, refuse } from "./rows.ts";
import { allowedRepository } from "./starts.ts";

// シークレットを渡す操作と、nd ランタイムへ渡すシークレットの選び

// ミッションのセッションを始める・再開するときに行に残す、アカウントのシークレットの一覧の要約値。動いた後のハートビートが、ここからの変更を見つける
export const accountSeen = async (db: Db, userId: string, { consultation, account_group }: { readonly consultation?: Consultation | undefined; readonly account_group?: SessionAccountGroup | undefined }): Promise<Pick<Patch, "account_secrets_seen">> =>
  consultation?.mission === true ? { account_secrets_seen: accountDigest(await accountSecretRows(db, userId, account_group)) } : {};

// 渡す組（選んだ ID か、アカウントの一覧の要約値）を替えて版を上げる。次のハートビートで、今の組のすべてを届け直す
const revisedSecrets = (row: SessionContainerRow, given: Pick<Patch, "secret_ids" | "account_secrets_seen">, now: string): TransactItem => patched(row, { ...given, secrets_revision: (row.secrets_revision ?? 0) + 1, secrets_revised_at: now }, now);

// 動いているセッションへシークレットを後から足す（docs/nd-factory/detail/secrets.md の「渡す操作」）。判定は始めるときの chooseSecrets をそのまま通す。
// 始めた後にほかのチームへ移したプロジェクトは、あることを見せないよう、無いときと同じに断る。もう渡している ID だけなら何も書かない
const give = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  // 一時停止の間に渡したものは、再開した後に届く
  if ((row.state !== "running" && !isPausedContainer(row)) || row.consultation !== undefined) return STATE_MISMATCH;
  const allowed = await allowedRepository(ctx.db, machine, row.project_id, row.repository);
  if ("reason" in allowed) return refuse(allowed.status, allowed.reason);
  if (allowed.teamId !== row.team_id) return NOT_FOUND;
  const given = row.secret_ids ?? [];
  const asked = (item.secret_ids ?? []).filter((id) => !given.includes(id));
  if (asked.length === 0) return accepted(row);
  const chosen = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: row.project_id, teamId: allowed.teamId, accountGroup: row.account_group }, allowed.repository, asked, deps.isPrivateRepository);
  if (!chosen.ok) return { result: chosen, writes: [] };
  const ids = [...given, ...chosen.ids];
  if (ids.length > SESSION_SECRETS_MAX) return { result: failedAtLimit(409, "too_many_secrets", ids.length, SESSION_SECRETS_MAX), writes: [] };
  return accepted(row, [revisedSecrets(row, { secret_ids: ids }, ctx.clock.iso())]);
};

// 今の組をまだ置いていない動いているセッション（secrets.md の「届ける道」）。ミッションのセッションでは、アカウントのシークレットの登録・変更・削除があれば版を上げる。渡した値が変わったか消えていれば、先に消えたものを組から外して版を上げる（「値の変更と削除」）。
// 席か割り当ての変わったセッションは返さず、版も上げない（受け取りの要求も断る）。並んだ書き込みに外れたら、次のハートビートで見直す
export async function sessionSecretsWanted(db: Db, { row: machine }: { readonly row: MachineRow }, nowMs: number): Promise<{ session_id: string; generation: number; revision: number }[]> {
  const now = new Date(nowMs).toISOString();
  const rows = (await readContainers(db, machine.machine_id as Id<"mch">)).filter((row) => takesLiveSecrets(row) && (row.consultation === undefined ? wantsSecrets(row) || (row.secret_ids?.length ?? 0) > 0 : takesAccountSecrets(row, machine)));
  // アカウントグループごとに 1 回だけ読む
  const groups = [...new Set(rows.flatMap((row) => (row.consultation === undefined ? [] : [row.account_group])))];
  const digests = new Map(await Promise.all(groups.map(async (group) => [group, accountDigest(await accountSecretRows(db, machine.user_id, group))] as const)));
  const changeOf = async (row: SessionContainerRow): Promise<Pick<Patch, "secret_ids" | "account_secrets_seen"> | null> => {
    if (row.consultation !== undefined) {
      const seen = digests.get(row.account_group);
      return seen === undefined || row.account_secrets_seen === seen ? null : { account_secrets_seen: seen };
    }
    const left = await secretsAfterChange(db, machine.user_id, row);
    return left === null ? null : { secret_ids: left };
  };
  const wanted = await Promise.all(
    rows.map(async (row) => {
      if (!(await stillSeated(db, machine, row)).ok) return [];
      const change = await changeOf(row);
      if (change !== null && !(await writeAtomically(db, [revisedSecrets(row, change, now)])).ok) return [];
      if (change === null && !wantsSecrets(row)) return [];
      return [{ session_id: row.session_id, generation: row.generation, revision: (row.secrets_revision ?? 0) + (change === null ? 0 : 1) }];
    }),
  );
  return wanted.flat();
}

export const secretHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_secrets.give": changeHandler(give(deps)),
});
