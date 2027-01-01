import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import {
  SECRET_SHARES_MAX,
  secretCodec,
  secretKey,
  secretNameCodec,
  secretNameKey,
  type SecretNameRow,
  type SecretRow,
  secretShareCodec,
  secretShareKey,
  secretShareTargetCodec,
  type SecretShareTargetRow,
} from "@nd-factory/contracts/rows/secrets";
import { checkIfVersion, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { AuditCounterpart, Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { load, loadAll, type Loaded, loadProject, ownedProject, personOf, projectUnchanged } from "../projects/rows.ts";
import { type FeatureFlags, whenFlagOn } from "../saas/index.ts";
import { failed, failedAtLimit } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import { secretRowsOf, sharedSecretRow } from "./delivery.ts";
import { type Share, shareRemoval } from "./share-rows.ts";

// プロジェクトのシークレットを別のプロジェクトへ渡す・取りやめる（docs/nd-factory/detail/secrets.md の「別のプロジェクトへの渡し」）。
// 暗号文の行は読まない。値が応答・ログ・操作の記録に混ざる道を作らないため

type ShareOp<N extends string> = ItemOf<Extract<(typeof OPERATIONS)[number], { name: N }>>;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
const NOT_FOUND = refuse(404, "not_found");

/** 元のプロジェクトの渡し先を探す行。secretId を省けば、すべてのシークレットの分 */
const targetsOf = (db: Db, projectId: string, secretId?: string): Promise<Loaded<SecretShareTargetRow>[]> =>
  loadAll(db, secretShareTargetCodec, secretKey({ holder_id: projectId, secret_id: "" }).pk, secretId === undefined ? "SHARED_TO#" : `SHARED_TO#${secretId}#`, "secrets");

const removalOf = ({ secret_id, name, holder_id }: SecretRow, { row, stored }: Loaded<SecretShareTargetRow>): TransactItem[] =>
  shareRemoval({ secret_id, name, from_project_id: holder_id as Id<"prj">, holder_id: row.to_project_id, team_id: row.to_team_id }, "target", stored, "rebuild");

/** 元のシークレットの削除と同じトランザクションで、すべての渡しを消す書き込み */
export const allSharesRemoval = async (db: Db, secret: SecretRow): Promise<TransactItem[]> => (await targetsOf(db, secret.holder_id, secret.secret_id)).flatMap((target) => removalOf(secret, target));

/** プロジェクトのその名前が指すシークレットの ID。渡されたものなら、元のシークレットの ID。無ければ null */
export const secretIdNamed = async (db: Db, name: Pick<SecretNameRow, "holder_id" | "name" | "team_id">): Promise<SecretNameRow["secret_id"] | null> =>
  (await load(db, secretNameCodec, secretNameKey(name), "secrets"))?.row.secret_id ?? null;

/** 渡し先のプロジェクトが持つ名前の行が、ほかのプロジェクトから渡されたもののものか */
export async function isReceivedName(db: Db, name: Pick<SecretNameRow, "holder_id" | "name" | "team_id">): Promise<boolean> {
  const named = await load(db, secretNameCodec, secretNameKey(name), "secrets");
  return named !== null && (await db.get("secrets", secretShareKey({ holder_id: name.holder_id, secret_id: named.row.secret_id }), true)) !== null;
}

export type SharedView = { readonly project_ids: SecretShareTargetRow["to_project_id"][]; readonly has_unseen?: boolean };

/**
 * 一覧に出す、元のシークレットごとの渡し先。見えない渡し先は、showsUnseen（持ち主本人のログイン）のときだけ、あることだけを返す。
 * 返すことの無いシークレットは含めない。渡し先が移って使えなくなった渡しは数えない
 */
export async function sharedViews(db: Db, projectId: string, visible: ReadonlySet<string>, showsUnseen: boolean): Promise<ReadonlyMap<string, SharedView>> {
  const rows = (await targetsOf(db, projectId)).map(({ row }) => row);
  const ids = [...new Set(rows.map((row) => row.to_project_id))];
  const teams = new Map(await Promise.all(ids.map(async (id) => [id, (await loadProject(db, id))?.row.current_team_id] as const)));
  const views = new Map<string, SharedView>();
  for (const row of rows) {
    if (teams.get(row.to_project_id) !== row.to_team_id) continue;
    const isSeen = visible.has(row.to_project_id);
    if (!isSeen && !showsUnseen) continue;
    const before = views.get(row.secret_id) ?? { project_ids: [], ...(showsUnseen ? { has_unseen: false } : {}) };
    views.set(row.secret_id, isSeen ? { ...before, project_ids: [...before.project_ids, row.to_project_id] } : { ...before, has_unseen: true });
  }
  return views;
}

// 渡すときの、元のプロジェクトのシークレット。指した名前が渡されたものなら、渡し直せない
export async function shareSourceOf(db: Db, name: Pick<SecretNameRow, "holder_id" | "name" | "team_id">): Promise<{ readonly ok: true; readonly source: Loaded<SecretRow> } | { readonly ok: false; readonly refused: HandlerOutput }> {
  const named = await load(db, secretNameCodec, secretNameKey(name), "secrets");
  const source = named === null ? null : await load(db, secretCodec, secretKey({ holder_id: name.holder_id, secret_id: named.row.secret_id }), "secrets");
  if (source === null) return { ok: false, refused: (await isReceivedName(db, name)) ? refuse(409, "received_secret") : NOT_FOUND };
  return source.row.has_value ? { ok: true, source } : { ok: false, refused: refuse(400, "value_required") };
}

/** 元のシークレットの渡し先が上限に達していて、足せない理由。まだ足せれば null。渡し先の様子によらない */
export async function shareLimitRefusal(db: Db, { holder_id, secret_id }: Pick<SecretRow, "holder_id" | "secret_id">): Promise<HandlerOutput | null> {
  const shared = await targetsOf(db, holder_id, secret_id);
  return shared.length >= SECRET_SHARES_MAX ? { result: failedAtLimit(409, "too_many_projects", shared.length, SECRET_SHARES_MAX), writes: [] } : null;
}

// 渡し先に同じ名前があるか。渡し先で使っているチームのものも数える。渡すとプロジェクトのものとして勝ち、使っている値が黙って替わるため
async function isNameUsed(db: Db, share: Share): Promise<boolean> {
  const [named, team] = await Promise.all([db.get("secrets", secretNameKey(share), true), secretRowsOf(db, share.team_id)]);
  return named !== null || team.some((row) => row.name === share.name && row.project_ids?.includes(share.holder_id) === true);
}

const createShare: Handler = async (raw, ctx) => {
  const { project_id, name, to_project_id } = raw as ShareOp<"secret_shares.create">;
  if (project_id === to_project_id) return refuse(400, "item_invalid");
  const from = await ownedProject(ctx, project_id);
  if (!from.ok) return from.refused;
  const to = await ownedProject(ctx, to_project_id);
  if (!to.ok) return to.refused;
  const found = await shareSourceOf(ctx.db, { holder_id: project_id, name, team_id: from.teamId });
  if (!found.ok) return found.refused;
  const { source } = found;
  const { secret_id } = source.row;
  const share = { secret_id, name, holder_id: to_project_id, team_id: to.teamId, from_project_id: project_id };
  const result = { ok: true, item: { secret_id, to_project_id } } as const;

  const held = await load(ctx.db, secretShareCodec, secretShareKey(share), "secrets");
  // 使えなくなった渡しの行が残っている間は、同じ鍵の行を足せない。定期ジョブが消した後に渡せる
  if (held !== null) return (await sharedSecretRow(ctx.db, held.row, to.teamId)) === null ? refuse(409, "state_mismatch") : { result, writes: [] };
  if (await isNameUsed(ctx.db, share)) return refuse(409, "name_taken");
  const full = await shareLimitRefusal(ctx.db, source.row);
  if (full !== null) return full;

  const received = { secret_id, holder_id: to_project_id, name, team_id: to.teamId };
  // 並んだ登録か渡しに先を越されたら、読み直して理由を選び直す
  const add = (item: ReturnType<typeof rowToCreate>): TransactItem => putIfAbsent({ table: "secrets", item, onConflict: "rebuild" });
  return {
    result,
    writes: [
      add(rowToCreate(secretShareCodec, { ...share, from_team_id: from.teamId, shared_by: personOf(ctx), shared_at: ctx.clock.iso() })),
      add(rowToCreate(secretShareTargetCodec, { secret_id, holder_id: project_id, to_project_id, to_team_id: to.teamId })),
      add(rowToCreate(secretNameCodec, received)),
      checkIfVersion({ table: "secrets", key: secretKey(source.row), expect: source.stored, onConflict: "rebuild" }),
      from.seatCheck,
      to.seatCheck,
      projectUnchanged(from.project),
      projectUnchanged(to.project),
    ],
    auditCounterparts: [{ projectId: to_project_id as Id<"prj">, hidesActor: false }],
  };
};

// 取りやめの記録を残す、もう一方のプロジェクト。渡したときのチームから移っていれば、今のチームには関わりが無いので残さない
async function counterpartOf(ctx: HandlerContext, projectId: string, teamId: string): Promise<AuditCounterpart[]> {
  if ((await loadProject(ctx.db, projectId))?.row.current_team_id !== teamId) return [];
  return [{ projectId: projectId as Id<"prj">, hidesActor: (await seatOf(ctx.db, teamId as Id<"team">, personOf(ctx))) === null }];
}

type Unshared = Pick<HandlerOutput, "writes"> & { readonly auditCounterparts: readonly AuditCounterpart[] };

// 渡し先の側から取りやめる分。無ければ null
async function unshareReceived(ctx: HandlerContext, { project_id, secret_id }: ShareOp<"secret_shares.delete">, teamId: string): Promise<Unshared | null> {
  const share = await load(ctx.db, secretShareCodec, secretShareKey({ holder_id: project_id, secret_id }), "secrets");
  if (share === null || share.row.team_id !== teamId) return null;
  return { writes: shareRemoval(share.row, "share", share.stored, "rebuild"), auditCounterparts: await counterpartOf(ctx, share.row.from_project_id, share.row.from_team_id) };
}

// 元の側から取りやめる分。無いか、指した渡し先が呼んだ人に見えなければ null
async function unshareSource(ctx: HandlerContext, item: Exclude<ShareOp<"secret_shares.delete">, { side: "to" }>, teamId: string, visible: ReadonlySet<string>): Promise<Unshared | null> {
  const source = await load(ctx.db, secretCodec, secretKey({ holder_id: item.project_id, secret_id: item.secret_id }), "secrets");
  if (source === null || source.row.team_id !== teamId) return null;
  const isChosen = (id: string): boolean => (item.side === "from" ? id === item.to_project_id && visible.has(id) : !visible.has(id));
  const targets = (await targetsOf(ctx.db, item.project_id, item.secret_id)).filter(({ row }) => isChosen(row.to_project_id));
  if (targets.length === 0) return null;
  const counterparts = await Promise.all(targets.map(({ row }) => counterpartOf(ctx, row.to_project_id, row.to_team_id)));
  return { writes: targets.flatMap((target) => removalOf(source.row, target)), auditCounterparts: counterparts.flat() };
}

type ShareDeps = Pick<ProjectModuleDeps, "visibleProjects"> & { readonly flags: Pick<FeatureFlags, "isOn"> };

const deleteShare =
  ({ visibleProjects }: ShareDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ShareOp<"secret_shares.delete">;
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const unshared = item.side === "to" ? await unshareReceived(ctx, item, owned.teamId) : await unshareSource(ctx, item, owned.teamId, new Set(await visibleProjects(ctx.principal)));
    if (unshared === null) return NOT_FOUND;
    return { ...unshared, result: { ok: true, item: { secret_id: item.secret_id } }, writes: [...unshared.writes, owned.seatCheck, projectUnchanged(owned.project)] };
  };

/** トグル secret_shares が絞るのは渡す操作だけ。Off にしても、渡し済みのものは使え、取りやめられる */
export const createShareHandlers = (deps: ShareDeps): Readonly<Record<string, Handler>> => ({
  "secret_shares.create": whenFlagOn(deps.flags, "secret_shares", createShare),
  "secret_shares.delete": deleteShare(deps),
});
