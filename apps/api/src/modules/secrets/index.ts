import { AWS_CONFIG_NAME } from "@nd-factory/contracts/aws-sso";
import type { ItemOf } from "@nd-factory/contracts/operation";
import { FIRST_ACCOUNT_GROUP, type HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { givenSecretCodec, givenSecretKey, type SecretTransferProblem, type SecretTransferResult, type SecretTransferTarget } from "@nd-factory/contracts/rows/local";
import type { HeldEntryChange, SecretEntryChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import {
  secretCodec,
  SECRET_VALUE_MAX_BYTES,
  secretWriterOf,
  secretDeletedCodec,
  secretEnvelopeValueCodec,
  secretKey,
  secretNameCodec,
  secretNameKey,
  type SecretRef,
  type SecretRow,
  secretValueCodec,
  secretValueKey,
} from "@nd-factory/contracts/rows/secrets";
import { AUDIT_RETENTION_DAYS } from "@nd-factory/core/audit";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type StoredVersion, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import { isSelf } from "@nd-factory/core/auth";
import type { Db, RowKey } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { humanContextOf } from "../operate.ts";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { createProjectsOfTeams, load, loadAll, loadProject, type Loaded, ownedProject, ownedTeam, personOf, projectUnchanged, repositoriesOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/index.ts";
import { cloudDeliveries } from "../local/session-clouds.ts";
import { failed, pageOf } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import { createAccountGroupHandlers } from "./account-group-handlers.ts";
import { groupOfCaller, groupToEnter, groupToList, groupToStart, refOf, visibleToCaller, whenGroupsOn } from "./account-group-choices.ts";
import { accountSecretRows, deliveryOf, type PrivateRepositoryCheck, readSessionSecrets, receivedSecrets, type SessionSecret, winningSecrets } from "./delivery.ts";
import type { SealedSecret, SecretEncryptor } from "./encrypt.ts";
import { allSharesRemoval, createShareHandlers, isReceivedName, type SharedView, sharedViews } from "./shares.ts";
import { type Capacity, capacityFor } from "@nd-factory/contracts/capacity";
import { descriptionRefusal, nameRefusal, secretValueBytes, valueRefusal } from "@nd-factory/contracts/secret-rules";
import { registeredToolId, toolIdOf, toolOfName } from "@nd-factory/contracts/secret-tools";

// シークレットの一覧・作成・変更・削除と、始めるページと席を外す確認が読む 2 つの一覧（F44。docs/nd-factory/detail/secrets.md の「登録する操作」「始めるとき」）。
// 値と暗号文は、応答・操作の記録・冪等の記録・ログに出さない。登録済みの値を返すのは view.ts だけ

export type SecretModuleDeps = Pick<ProjectModuleDeps, "visibleProjects"> & { readonly encrypt: SecretEncryptor; readonly isPrivateRepository: PrivateRepositoryCheck };

type SecretOp<N extends string> = ItemOf<Extract<(typeof OPERATIONS)[number], { name: N }>>;
type ListItem = SecretOp<"secrets.list">;
type CreateItem = SecretOp<"secrets.create">;
type UpdateItem = SecretOp<"secrets.update">;
type DeleteItem = SecretOp<"secrets.delete">;
// 登録の中身。冪等キーは振り分けが使い、登録の本体は見ない
type NewSecret = CreateItem extends infer T ? (T extends unknown ? Omit<T, "idempotency_key"> : never) : never;
// 値をまだ受けていない登録の中身（入力のカードの案）
type SecretToEnter = NewSecret extends infer T ? (T extends { value?: unknown } ? Omit<T, "value"> & { readonly value?: T["value"] } : never) : never;
type HolderRef = Pick<Extract<CreateItem, { holder: "user" }>, "holder"> | Pick<Extract<CreateItem, { holder: "project" }>, "holder" | "project_id"> | Pick<Extract<CreateItem, { holder: "team" }>, "holder" | "team_id">;
type Holder = ListItem | SecretToEnter | UpdateItem | DeleteItem | HolderRef;

// teamId は、置き場がプロジェクトのときだけ持つ、今の割り当てのチーム。guards は、確定のときも書ける人のままであることの照らし
// isOwner は、一覧を読むプロジェクトのチームの持ち主か
// isVisible は、利用者の置き場のとき、呼んだ主体に見せてよい行か（AI には、別のアカウントグループの行を無いものとして扱う）
type Place = { readonly holderId: string; readonly teamId?: Id<"team">; readonly isVisible?: (row: SecretRow) => boolean; readonly isOwner?: boolean; readonly guards: readonly TransactItem[] };
type Found = { readonly ok: true; readonly place: Place } | { readonly ok: false; readonly refused: HandlerOutput };

const refuse = (status: number, reason: string, capacity?: Capacity): HandlerOutput => ({ result: failed(status, reason, capacity), writes: [] });
const NOT_FOUND = refuse(404, "not_found");

const ownPlace = async (ctx: HandlerContext): Promise<Place> => ({ holderId: personOf(ctx), isVisible: await visibleToCaller(ctx), guards: [] });

// 読む置き場。認可の後に割り当てが移っても、移った先のチームの名前を見せないよう、席を今の割り当てで照らし直す
async function readablePlace(ctx: HandlerContext, item: ListItem): Promise<Place | null> {
  if (item.holder === "team") return { holderId: item.team_id, guards: [] };
  // 利用者の置き場は、委任には見せない
  if (item.holder === "user") return isSelf(ctx.principal) ? await ownPlace(ctx) : null;
  const teamId = (await loadProject(ctx.db, item.project_id))?.row.current_team_id as Id<"team"> | undefined;
  const seat = teamId === undefined ? null : await seatOf(ctx.db, teamId, personOf(ctx));
  if (teamId === undefined || seat === null) return null;
  return { holderId: item.project_id, teamId, isOwner: seat.row.role === "owner", guards: [] };
}

// 書く置き場。チームとプロジェクトは持ち主だけ
export async function writablePlace(ctx: HandlerContext, item: Holder): Promise<Found> {
  if (item.holder === "user") return { ok: true, place: await ownPlace(ctx) };
  if (item.holder === "team") {
    const owned = await ownedTeam(ctx, item.team_id as Id<"team">);
    return owned.ok ? { ok: true, place: { holderId: item.team_id, guards: [owned.seatCheck] } } : owned;
  }
  const owned = await ownedProject(ctx, item.project_id);
  return owned.ok ? { ok: true, place: { holderId: item.project_id, teamId: owned.teamId, guards: [owned.seatCheck, projectUnchanged(owned.project)] } } : owned;
}

// 渡す先に選べるプロジェクト。利用者の置き場は本人に見えるもの、チームの置き場はそのチームに今割り当てたもの
async function selectableProjects(deps: SecretModuleDeps, ctx: HandlerContext, item: Holder): Promise<ReadonlySet<string>> {
  if (item.holder === "user") return new Set(await deps.visibleProjects(ctx.principal));
  if (item.holder === "team") return new Set((await createProjectsOfTeams(ctx.db)([item.team_id as Id<"team">])).map((p) => p.projectId));
  return new Set();
}

// 前のチームが登録した行と、呼んだ主体に見せない行は、無いものとして扱う
const belongsTo = (place: Place, row: SecretRow): boolean => row.team_id === place.teamId && (place.isVisible?.(row) ?? true);

export async function loadSecret(ctx: HandlerContext, place: Place, secretId: string): Promise<Loaded<SecretRow> | null> {
  const read = await load(ctx.db, secretCodec, secretKey({ holder_id: place.holderId, secret_id: secretId }), "secrets");
  return read !== null && belongsTo(place, read.row) ? read : null;
}

// 変えるか消すシークレット。フロントが見ていた版から変わっていれば断る
async function secretToChange(ctx: HandlerContext, item: UpdateItem | DeleteItem): Promise<{ readonly ok: true; readonly place: Place; readonly read: Loaded<SecretRow> } | Extract<Found, { ok: false }>> {
  const found = await writablePlace(ctx, item);
  if (!found.ok) return found;
  const read = await loadSecret(ctx, found.place, item.secret_id);
  if (read === null) return { ok: false, refused: NOT_FOUND };
  return read.row.version === item.version ? { ...found, read } : { ok: false, refused: refuse(409, "version_mismatch") };
}

const isAccountHolder = ({ holder_id }: Pick<SecretRow, "holder_id">): boolean => holder_id.startsWith("usr_");

const viewOf = (row: SecretRow, selectable: ReadonlySet<string>) => ({
  secret_id: row.secret_id,
  holder_id: row.holder_id,
  name: row.name,
  kind: row.kind,
  delivery: row.delivery,
  description: row.description ?? null,
  project_ids: row.project_ids?.filter((id) => selectable.has(id)) ?? null,
  has_value: row.has_value,
  tool: toolIdOf(row),
  value_updated_at: row.value_updated_at ?? null,
  sso_region: row.sso_region ?? null,
  account_group: isAccountHolder(row) ? refOf(row.account_group) : null,
  updated_by: row.updated_by,
  updated_at: row.updated_at,
  version: row.version,
});

type ListedSecret = { readonly row: SecretRow; readonly extra: { readonly shared?: SharedView; readonly received?: true } };

/** プロジェクトの一覧に足す、渡し先と、渡されたもの。渡されたものは渡し先の行に見せ、元のプロジェクト・チーム・人を出さない */
async function withShares(deps: SecretModuleDeps, ctx: HandlerContext, { holderId, teamId, isOwner }: Place, rows: readonly SecretRow[]): Promise<ListedSecret[]> {
  if (teamId === undefined) return rows.map((row) => ({ row, extra: {} }));
  const visible = new Set<string>(await deps.visibleProjects(ctx.principal));
  const [views, received] = await Promise.all([sharedViews(ctx.db, holderId, visible, isOwner === true && ctx.principal.kind === "human"), receivedSecrets(ctx.db, holderId, teamId)]);
  return [
    ...rows.map((row) => {
      const shared = views.get(row.secret_id);
      return { row, extra: shared === undefined ? {} : { shared } };
    }),
    ...received.map(({ share, row }) => ({ row: { ...row, holder_id: share.holder_id, updated_by: share.shared_by, updated_at: share.shared_at }, extra: { received: true as const } })),
  ];
}

const listHandler =
  (deps: SecretModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ListItem;
    const place = await readablePlace(ctx, item);
    if (place === null) return NOT_FOUND;
    const only = item.holder === "user" && item.account_group !== undefined ? await groupToList(ctx, item.account_group) : undefined;
    if (only === null) return NOT_FOUND;
    const rows = (await loadAll(ctx.db, secretCodec, secretKey({ holder_id: place.holderId, secret_id: "" }).pk, "SECRET#", "secrets")).map((r) => r.row).filter((row) => belongsTo(place, row) && (only === undefined || row.account_group === only.column));
    const page = pageOf(await withShares(deps, ctx, place, rows), ({ row }) => row.name, item);
    const selectable = await selectableProjects(deps, ctx, item);
    return { result: { ok: true, items: page.items.map(({ row, extra }) => ({ ...viewOf(row, selectable), ...extra })), next_cursor: page.next_cursor }, writes: [] };
  };

// 行に置く渡す先。今選べる分だけを送った内容で置き換え、選べないもの（応答に出さない）は残す。
// 送られなければ undefined（行のまま）、選べないプロジェクトを指していれば null
function projectIdsOf(item: SecretToEnter | UpdateItem, selectable: ReadonlySet<string>, before: SecretRow["project_ids"] = []): SecretRow["project_ids"] | null {
  if (item.holder === "project" || item.project_ids === undefined) return undefined;
  if (item.project_ids.some((id) => !selectable.has(id))) return null;
  return [...before.filter((id) => !selectable.has(id)), ...new Set(item.project_ids)];
}

// 包んだ暗号文の行だけを版 2 で書く（contracts の secretEnvelopeValueCodec）
const valueCodecOf = (sealed: SealedSecret) => (sealed.envelope === undefined ? secretValueCodec : secretEnvelopeValueCodec);
const valueColumns = ({ ciphertext, envelope }: SealedSecret) => ({ ciphertext: new Uint8Array(ciphertext), ...(envelope === undefined ? {} : { envelope }) });

const newValue = (ref: SecretRef, sealed: SealedSecret): TransactItem =>
  putIfAbsent({ table: "secrets", item: rowToCreate(valueCodecOf(sealed), { ...ref, version: 1, ...valueColumns(sealed) }), onConflict: "version_mismatch" });

type SentValue = NonNullable<NewSecret["value"] | UpdateItem["value"]>;
// 送られた値のうち、暗号化する文字列（変えないなら undefined）と、行に平文で置く SSO のリージョン（文字列の値なら無い）
type ReadValue = { readonly ok: true; readonly secret: string | undefined; readonly region: string | undefined } | { readonly ok: false; readonly reason: string; readonly capacity?: Capacity };

/** 送られた値を読む。target は値の入る先で、sso_region は今の行のもの（登録では無い） */
function readValue(sent: SentValue, target: Pick<SecretRow, "name" | "kind" | "sso_region">): ReadValue {
  if (typeof sent === "string") {
    const reason = valueRefusal(sent);
    if (reason === "value_too_long") return { ok: false, reason, capacity: capacityFor(reason, secretValueBytes(sent), SECRET_VALUE_MAX_BYTES) };
    return reason === null ? { ok: true, secret: sent, region: undefined } : { ok: false, reason };
  }
  if (target.name !== AWS_CONFIG_NAME || target.kind !== "file") return { ok: false, reason: "item_invalid" };
  const region = sent.region ?? target.sso_region;
  // 今の値が開始 URL とリージョンの組でなければ、片方だけでは設定ファイルを組み立てられない
  if (region === undefined || (sent.start_url === undefined && target.sso_region === undefined)) return { ok: false, reason: "value_required" };
  return { ok: true, secret: sent.start_url, region };
}

const groupColumn = (column: SecretRow["account_group"]): Pick<SecretRow, "account_group"> => (column === undefined ? {} : { account_group: column });
// プロジェクトとチームの置き場は、アカウントグループを持たない
const NO_GROUP = { ok: true, column: undefined, sameName: [undefined], guards: [] } as const;

/** 置き場の中で、アカウントグループの列が columns のどれかの、同じ名前のシークレットがあるか */
async function isNameTaken(ctx: HandlerContext, { account_group: _group, ...name }: Parameters<typeof secretNameKey>[0], columns: readonly SecretRow["account_group"][]): Promise<boolean> {
  const held = await Promise.all(columns.map((column) => ctx.db.get("secrets", secretNameKey({ ...name, ...groupColumn(column) }), true)));
  return held.some((row) => row !== null);
}

type Move = { readonly ok: true; readonly column: SecretRow["account_group"]; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly refused: HandlerOutput };

/** 本人のシークレットを別のアカウントグループへ移す書き込み。名前の控えを、同じトランザクションで移す先のものに替える。指定が無いか今と同じなら、何も変えない */
async function moveOf(ctx: HandlerContext, item: UpdateItem, row: SecretRow): Promise<Move> {
  if (item.holder !== "user" || item.account_group === undefined || item.account_group === refOf(row.account_group)) return { ok: true, column: row.account_group, writes: [] };
  // AI が直に移せるのは、自分のセッションのものへだけ。ほかは鍵の届く先が広がるので、在るグループかによらず同じに断り、設定の案（secret_move）にさせる
  const caller = await groupOfCaller(ctx);
  if (caller !== null && item.account_group !== (caller.group ?? FIRST_ACCOUNT_GROUP)) return { ok: false, refused: refuse(403, "account_group_plan_required") };
  const group = await groupToEnter(ctx, item.account_group);
  if (!group.ok) return { ok: false, refused: refuse(group.status, group.reason) };
  const { holder_id, secret_id, name } = row;
  const next = { holder_id, secret_id, name, ...groupColumn(group.column) };
  if (await isNameTaken(ctx, next, [group.column])) return { ok: false, refused: refuse(409, "name_taken") };
  const key = secretNameKey(row);
  const held = await load(ctx.db, secretNameCodec, key, "secrets");
  return {
    ok: true,
    column: group.column,
    writes: [
      ...(held === null ? [] : [deleteIfVersion({ table: "secrets", key, expect: held.stored, onConflict: "version_mismatch" })]),
      // 同じ名前の登録と並んだら読み直し、name_taken にする
      putIfAbsent({ table: "secrets", item: rowToCreate(secretNameCodec, next), onConflict: "rebuild" }),
      ...group.guards,
    ],
  };
}

// 登録の本体。用途が要るかは見ない（PC から転送は、確定のときに見る）
const createSecret =
  (deps: SecretModuleDeps) =>
  async (item: SecretToEnter, ctx: HandlerContext): Promise<HandlerOutput> => {
    const found = await writablePlace(ctx, item);
    if (!found.ok) return found.refused;
    const { place } = found;
    const refusedName = nameRefusal(item.name);
    if (refusedName !== null) return refuse(400, refusedName);
    const sent = item.value === undefined ? null : readValue(item.value, item);
    if (sent?.ok === false) return refuse(400, sent.reason, sent.capacity);
    const refusal = descriptionRefusal(item.description);
    if (refusal !== null) return refuse(400, refusal);
    const selectable = await selectableProjects(deps, ctx, item);
    const projectIds = projectIdsOf(item, selectable);
    if (projectIds === null) return NOT_FOUND;

    const group = item.holder === "user" ? await groupToEnter(ctx, item.account_group) : NO_GROUP;
    if (!group.ok) return refuse(group.status, group.reason);

    const ref = { holder_id: place.holderId, secret_id: newId("sec", ctx.clock) };
    const team = place.teamId === undefined ? {} : { team_id: place.teamId };
    const name = { ...ref, name: item.name, ...team, ...groupColumn(group.column) };
    if (await isNameTaken(ctx, name, group.sameName)) return refuse(409, item.holder === "project" && (await isReceivedName(ctx.db, name)) ? "received_secret" : "name_taken");
    const now = ctx.clock.iso();
    const row = {
      ...name,
      kind: item.kind,
      delivery: item.delivery,
      ...(item.description === undefined ? {} : { description: item.description }),
      ...(item.tool === undefined ? {} : { tool: item.tool }),
      ...(projectIds === undefined ? {} : { project_ids: projectIds }),
      ...(sent === null ? { has_value: false } : { has_value: true, value_updated_at: now }),
      ...(sent?.region === undefined ? {} : { sso_region: sent.region }),
      version: 1,
      created_at: now,
      updated_by: personOf(ctx),
      updated_at: now,
    };
    // 暗号化は書き込みの前に済ませる。失敗したら何も書かない
    const value = sent?.secret === undefined ? [] : [newValue(ref, await deps.encrypt(sent.secret, ref))];
    return {
      result: { ok: true, item: viewOf(row as SecretRow, selectable) },
      writes: [
        putIfAbsent({ table: "secrets", item: rowToCreate(secretWriterOf(name), row), onConflict: "state_mismatch" }),
        // 同じ名前の登録と並んだら読み直し、name_taken にする
        putIfAbsent({ table: "secrets", item: rowToCreate(secretNameCodec, name), onConflict: "rebuild" }),
        ...value,
        ...place.guards,
        ...group.guards,
      ],
    };
  };

const createHandler = (deps: SecretModuleDeps): Handler => {
  const create = createSecret(deps);
  return async (raw, ctx) => {
    const item = raw as CreateItem;
    // ツールの分からないものは、用途が無いと AI がどれを使うかを決められない
    return isWithoutPurpose(item) ? refuse(400, "description_required") : create(item, ctx);
  };
};

type SentSecret = Extract<ReadValue, { ok: true }>;

/** 変更の中身を読む（sent は、値を送らなければ null）。渡す先とアカウントグループを照らす前に分かる誤りは、ここで断る */
function readUpdate(item: UpdateItem, row: SecretRow): { readonly ok: true; readonly sent: SentSecret | null } | Extract<ReadValue, { ok: false }> {
  const sent = item.value === undefined ? null : readValue(item.value, { ...row, kind: item.kind ?? row.kind });
  if (sent?.ok === false) return sent;
  const refusal = descriptionRefusal(item.description);
  if (refusal !== null) return { ok: false, reason: refusal };
  // 渡し方だけを変えると、前の値が違う形で渡る
  if (row.has_value && item.value === undefined && item.kind !== undefined && item.kind !== row.kind) return { ok: false, reason: "value_required" };
  return { ok: true, sent };
}

/** 変更の後の行。送られなかった欄は前のまま残す */
function changedRow(row: SecretRow, item: UpdateItem, { sent, projectIds, column }: { readonly sent: SentSecret | null; readonly projectIds: SecretRow["project_ids"]; readonly column: SecretRow["account_group"] }, by: Pick<SecretRow, "updated_by" | "updated_at">): SecretRow {
  const { description: before, sso_region: regionBefore, account_group: _groupBefore, ...kept } = row;
  const description = item.description === undefined ? before : (item.description ?? undefined);
  const region = sent === null ? regionBefore : sent.region;
  return {
    ...kept,
    kind: item.kind ?? kept.kind,
    delivery: item.delivery ?? kept.delivery,
    ...(description === undefined ? {} : { description }),
    ...(projectIds === undefined ? {} : { project_ids: projectIds }),
    ...(sent === null ? {} : { has_value: true, value_updated_at: by.updated_at }),
    ...(region === undefined ? {} : { sso_region: region }),
    ...groupColumn(column),
    ...by,
  };
}

/** 暗号文の行を、無ければ作り、あれば置き換える書き込み */
async function valueWrite(ctx: HandlerContext, ref: SecretRef, sealed: SealedSecret): Promise<TransactItem> {
  const stored = await load(ctx.db, secretValueCodec, secretValueKey(ref), "secrets");
  if (stored === null) return newValue(ref, sealed);
  const { envelope: _envelope, ...kept } = stored.row;
  return replaceRead({ table: "secrets", codec: valueCodecOf(sealed), read: stored, next: { ...kept, ...valueColumns(sealed) }, onConflict: "version_mismatch" });
}

const updateSecret =
  (deps: SecretModuleDeps) =>
  async (item: UpdateItem, ctx: HandlerContext): Promise<HandlerOutput> => {
    const found = await secretToChange(ctx, item);
    if (!found.ok) return found.refused;
    const { place, read } = found;
    const update = readUpdate(item, read.row);
    if (!update.ok) return refuse(400, update.reason, update.capacity);
    const { sent } = update;
    const selectable = await selectableProjects(deps, ctx, item);
    const projectIds = projectIdsOf(item, selectable, read.row.project_ids);
    if (projectIds === null) return NOT_FOUND;
    const move = await moveOf(ctx, item, read.row);
    if (!move.ok) return move.refused;

    const next = changedRow(read.row, item, { sent, projectIds, column: move.column }, { updated_by: personOf(ctx), updated_at: ctx.clock.iso() });
    const writes = [replaceRead({ table: "secrets", codec: secretWriterOf(next), read, next, onConflict: "version_mismatch" }), ...move.writes, ...place.guards];
    if (sent?.secret !== undefined) {
      const ref = { holder_id: place.holderId, secret_id: item.secret_id };
      writes.push(await valueWrite(ctx, ref, await deps.encrypt(sent.secret, ref)));
    }
    return { result: { ok: true, item: viewOf({ ...next, version: read.row.version + 1 }, selectable) }, writes };
  };

// 暗号文と、ほかのプロジェクトへの渡しも消し、名前・消した人・時刻だけを操作の記録と同じ期間残す
const deleteHandler: Handler = async (raw, ctx) => {
  const item = raw as DeleteItem;
  const found = await secretToChange(ctx, item);
  if (!found.ok) return found.refused;
  const { place, read } = found;
  const { holder_id, secret_id, name, team_id } = read.row;
  const named = { holder_id, secret_id, name, ...(team_id === undefined ? {} : { team_id }) };
  const nameKey = secretNameKey(read.row);
  const value = await load(ctx.db, secretValueCodec, secretValueKey(named), "secrets");
  const label = await load(ctx.db, secretNameCodec, nameKey, "secrets");
  const remove = (key: RowKey, stored: StoredVersion | undefined): TransactItem[] => (stored === undefined ? [] : [deleteIfVersion({ table: "secrets", key, expect: stored, onConflict: "version_mismatch" })]);
  return {
    result: { ok: true, item: { secret_id } },
    writes: [
      ...remove(secretKey(named), read.stored),
      ...remove(secretValueKey(named), value?.stored),
      ...remove(nameKey, label?.stored),
      putIfAbsent({
        table: "secrets",
        item: rowToCreate(secretDeletedCodec, { ...named, deleted_by: personOf(ctx), deleted_at: ctx.clock.iso(), expire_at: expireAtSeconds(ctx.clock.epochMs() + AUDIT_RETENTION_DAYS * 86_400_000) }),
        onConflict: "state_mismatch",
      }),
      ...(place.teamId === undefined ? [] : await allSharesRemoval(ctx.db, read.row)),
      ...place.guards,
    ],
  };
};

// 始めるセッションに渡せるシークレットの名前と置き場。委任には、利用者の置き場を含めない
const sessionSecretsHandler =
  (deps: SecretModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as SecretOp<"session_secrets.list">;
    const place = await readablePlace(ctx, { holder: "project", project_id: item.project_id });
    if (place?.teamId === undefined) return NOT_FOUND;
    const repository = (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.github_repo.toLowerCase() === item.repository.toLowerCase());
    if (repository === undefined) return NOT_FOUND;
    // 委任には、本人がアカウントグループを分けていることも見せない
    const start = isSelf(ctx.principal) ? await groupToStart(ctx, item.account_group) : item.account_group === undefined ? { group: undefined } : null;
    if (start === null) return NOT_FOUND;
    const owner = { userId: isSelf(ctx.principal) ? ctx.principal.userId : null, projectId: item.project_id, teamId: place.teamId, accountGroup: start.group };
    // ミッションのセッションには、渡し方も渡すプロジェクトも見ずに、本人のものがすべて渡る
    const secrets: SessionSecret[] =
      item.mission === true
        ? owner.userId === null ? [] : (await accountSecretRows(ctx.db, owner.userId, owner.accountGroup)).map((row) => ({ holder: "user", row }))
        : winningSecrets(await readSessionSecrets(ctx.db, owner));
    const delivery = item.mission === true ? () => "always" as const : await deliveryOf(secrets, () => deps.isPrivateRepository(repository.row));
    const items = secrets.map((secret) => ({ secret_id: secret.row.secret_id, holder: secret.holder, name: secret.row.name, kind: secret.row.kind, delivery: delivery(secret), has_value: secret.row.has_value, ...(ctx.principal.kind === "human" && secret.holder === "user" && secret.row.account_group === "any" ? { any_group: true } : {}) }));
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };

// 始めるセッションに 1 時間の証明を渡せるクラウドと渡し方。シークレットと同じく、そのプロジェクトの席のある人に見せる
const sessionCloudsHandler =
  (deps: SecretModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as SecretOp<"session_clouds.list">;
    const place = await readablePlace(ctx, { holder: "project", project_id: item.project_id });
    const project = place?.teamId === undefined ? null : await loadProject(ctx.db, item.project_id);
    const repository = project === null ? undefined : (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.github_repo.toLowerCase() === item.repository.toLowerCase());
    if (project === null || repository === undefined) return NOT_FOUND;
    const items = await cloudDeliveries(project.row, () => deps.isPrivateRepository(repository.row));
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };

// その人のセッションへ渡したことのある、チームとプロジェクトのシークレットの名前。持ち主だけが読む
const givenSecretsHandler: Handler = async (raw, ctx) => {
  const item = raw as SecretOp<"given_secrets.list">;
  const owned = await ownedTeam(ctx, item.team_id as Id<"team">);
  if (!owned.ok) return owned.refused;
  const { pk, sk } = givenSecretKey({ team_id: item.team_id, user_id: item.user_id, secret_id: "" });
  const rows = (await loadAll(ctx.db, givenSecretCodec, pk, sk ?? "", "local")).map((r) => r.row).filter((row) => row.expire_at * 1000 > ctx.clock.epochMs());
  const page = pageOf(rows, (row) => `${row.name}#${row.secret_id}`, item);
  return { result: { ok: true, items: page.items.map(({ secret_id, name, given_at }) => ({ secret_id, name, given_at })), next_cursor: page.next_cursor }, writes: [] };
};

export function createSecretHandlers(deps: SecretModuleDeps & { readonly flags: Pick<FeatureFlags, "isOn"> }): Readonly<Record<string, Handler>> {
  return {
    ...createAccountGroupHandlers(deps.flags),
    ...createShareHandlers(deps),
    "secrets.list": listHandler(deps),
    "secrets.create": whenGroupsOn(deps.flags, createHandler(deps)),
    "secrets.update": whenGroupsOn(deps.flags, (raw, ctx) => updateSecret(deps)(raw as UpdateItem, ctx)),
    "secrets.delete": deleteHandler,
    "session_secrets.list": sessionSecretsHandler(deps),
    "session_clouds.list": sessionCloudsHandler(deps),
    "given_secrets.list": givenSecretsHandler,
  };
}

// ---- シークレットの入力のカード（#2184。docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」） ----

const isWithoutPurpose = ({ tool, description }: Pick<SecretToEnter, "tool" | "description">): boolean => tool === undefined && description === undefined;

/** 値を入れてもらう案を断る理由。無ければ null */
export type SecretEntryCheck = (ctx: HandlerContext, entry: SecretEntryChange) => Promise<HandlerOutput | null>;

// 案の検査が見送る断り。登録済みの名前はカードで値を入れ直せ、入れるアカウントグループは、本人がカードで値を送るときに決まる。
// どちらも、案を出した AI には教えない
const LEFT_TO_ENTRY: ReadonlySet<unknown> = new Set(["name_taken", "account_group_required"]);

/**
 * 案を、値の無い登録として登録と同じ処理に通し、その書き込みを捨てて、断る理由だけを見る。置き場・名前・用途・渡すプロジェクトの判定を 2 つ持たない。
 * 登録済みの名前は断らない。カードで値を入れ直せる
 */
export function createSecretEntryCheck(deps: SecretModuleDeps): SecretEntryCheck {
  const create = createSecret(deps);
  return async (ctx, { place, name, secret_kind: kind, delivery, tool, description }) => {
    const purpose = { ...(tool === undefined ? {} : { tool }), ...(description === undefined ? {} : { description }) };
    if (isWithoutPurpose(purpose)) return refuse(400, "description_required");
    if (tool !== undefined && !registeredToolId.safeParse(tool).success) return refuse(400, "item_invalid");
    const { result } = await create({ ...place, name, kind, delivery, ...purpose }, ctx);
    return result.ok || LEFT_TO_ENTRY.has(result["reason"]) ? null : { result, writes: [] };
  };
}

/** 本人が書ける置き場の、ID のシークレットの行。置き場に書けないか、行が無ければ、断る理由 */
export async function enteredSecret(ctx: HandlerContext, holder: HolderRef, secretId: string): Promise<{ readonly ok: true; readonly row: SecretRow } | { readonly ok: false; readonly refused: HandlerOutput }> {
  const found = await writablePlace(ctx, holder);
  if (!found.ok) return found;
  const read = await loadSecret(ctx, found.place, secretId);
  return read === null ? { ok: false, refused: NOT_FOUND } : { ok: true, row: read.row };
}

// ---- PC から転送の登録（#1505。docs/nd-factory/secret-transfer.md の「値の届け方」の「登録」） ----

/** 転送で確定した候補 1 件の登録先・用途・値。group は利用者の置き場の登録先のアカウントグループで、undefined なら指していない。kind は探した結果の候補の種類 */
type TransferredSecret = { readonly target: SecretTransferTarget; readonly group: HeldAccountGroupRef | undefined; readonly description: string | null; readonly kind: SecretRow["kind"]; readonly value: string };
/** 転送の候補 1 件を、確定した本人の名で登録できるか。できなければ断る理由のコード、できれば null */
export type TransferCheck = (ctx: HandlerContext, entry: Omit<TransferredSecret, "value">) => Promise<string | null>;
/** 確定した本人として、候補 1 件を登録するか置き換える。書き込みまで済ませ、結果を返す */
export type TransferRegister = (db: Db, clock: Clock, userId: Id<"usr">, entry: TransferredSecret) => Promise<SecretTransferResult>;

// ハンドラーの断りの理由を、転送の結果の理由へ写す。断る名前と値の 3 つは同じコードのまま返す（T6）
const TRANSFER_REASONS: Readonly<Record<string, SecretTransferProblem>> = {
  name_not_allowed: "name_not_allowed",
  cloud_key_not_allowed: "cloud_key_not_allowed",
  value_too_long: "value_too_long",
  name_taken: "name_taken",
  not_found: "not_found",
  role_insufficient: "not_found",
};
/** 転送の登録先の置き場。置き場の種類と team_id が食い違えば null */
function transferHolderOf({ holder, team_id }: SecretTransferTarget): Extract<HolderRef, { holder: "user" | "team" }> | null {
  if ((holder === "team") !== (team_id !== null)) return null;
  return team_id === null ? { holder: "user" } : { holder: "team", team_id };
}

/** 転送の候補 1 件の、登録の中身。値は含まない。名前がツールのものなら tool を付ける */
function transferredSecretOf(holder: NonNullable<ReturnType<typeof transferHolderOf>>, { target, group, description, kind }: Omit<TransferredSecret, "value">) {
  const tool = toolOfName(target.name);
  const place = holder.holder === "user" && group !== undefined ? { ...holder, account_group: group } : holder;
  return { ...place, name: target.name, ...(tool === null ? {} : { tool }), ...(description === null ? {} : { description }), kind, delivery: target.delivery, project_ids: target.project_ids };
}

/** 値を読む前に、候補を値の無い登録として登録と同じ処理に通し、その書き込みを捨てて、断る理由だけを見る。同じ名前は、置き換えを選んでいれば断らない */
export function createTransferCheck(deps: SecretModuleDeps): TransferCheck {
  const create = createSecret(deps);
  return async (ctx, entry) => {
    const holder = transferHolderOf(entry.target);
    if (holder === null) return "not_found";
    const { result } = await create(transferredSecretOf(holder, entry), ctx);
    // 断りは AI にも届くので、確かめる間に 2 つ目を足した人でも、分けていることは書かない
    if (result["reason"] === "account_group_required") return "not_found";
    return result.ok || (result["reason"] === "name_taken" && entry.target.replace) ? null : String(result["reason"]);
  };
}

const refusedAs = (reason: SecretTransferProblem): SecretTransferResult => ({ status: "refused", reason, secret_id: null });

/** 転送が置き換える、同じ名前の登録済みのシークレット。1 つの人には「どのグループでも使う」ものも同じ名前と数える（groupToEnter の sameName） */
async function namedSecret(db: Db, place: Omit<Parameters<typeof secretNameKey>[0], "account_group">, group: HeldAccountGroupRef | undefined): Promise<Loaded<SecretRow> | null> {
  const columns = [group === undefined || group === FIRST_ACCOUNT_GROUP ? undefined : group, "any"] as const;
  for (const column of columns) {
    const named = await load(db, secretNameCodec, secretNameKey({ ...place, ...groupColumn(column) }), "secrets");
    if (named !== null) return load(db, secretCodec, secretKey({ holder_id: place.holder_id, secret_id: named.row.secret_id }), "secrets");
  }
  return null;
}

/**
 * 受け取りの関数（secret-intake-fn）は人の要求を持たないので、確定した本人を主体とした文脈を組み、secrets.create と secrets.update と同じ処理を
 * 呼ぶ。用途が要るかは確定のときに見たので、ここでは見ない（前の版が受けた確定には用途が無い）。名前がツールのものなら tool を付け、置き換えでは今の用途を残す。席・書ける人・断る名前と値・名前の重なりを、フロントからの登録と 2 つ持たない（T6）。組み直しはせず、書き込みが外れたら conflict を返す
 */
export function createTransferRegister(deps: SecretModuleDeps): TransferRegister {
  const register = createRegister(deps);
  return async (db, clock, userId, { value, ...entry }) => {
    const { target, kind } = entry;
    const holder = transferHolderOf(target);
    if (holder === null) return refusedAs("not_found");
    const named = async () => await namedSecret(db, { holder_id: holder.holder === "user" ? userId : holder.team_id, name: target.name }, entry.group);
    return await register(humanContextOf(db, clock, userId), { ...transferredSecretOf(holder, entry), value }, target.replace ? { holder, named, over: { kind, delivery: target.delivery, project_ids: target.project_ids } } : null);
  };
}

/** 本人がカードで確定した、預けた値の登録 1 件。group は利用者の置き場の登録先のアカウントグループ */
type HeldSecret = { readonly change: HeldEntryChange; readonly group: HeldAccountGroupRef | undefined; readonly replace: boolean; readonly value: string };
/** 確定した本人として、預けた値を登録するか置き換える。書き込みまで済ませ、結果を返す */
export type HeldRegister = (db: Db, clock: Clock, userId: Id<"usr">, entry: HeldSecret) => Promise<SecretTransferResult>;

/** PC から転送と同じ登録に、預けた値の案の置き場・ツール・用途を渡す。置き換えでは、入力のカードと同じく値だけを替え、渡し方と渡すプロジェクトは今のまま残す */
export function createHeldRegister(deps: SecretModuleDeps): HeldRegister {
  const register = createRegister(deps);
  return async (db, clock, userId, { change, group, replace, value }) => {
    const { place, name, secret_kind: kind, delivery, tool, description } = change;
    const ctx = humanContextOf(db, clock, userId);
    const holder = holderOf(place);
    const named = async () => {
      const found = await writablePlace(ctx, holder);
      if (!found.ok) return null;
      const { holderId, teamId } = found.place;
      return await namedSecret(db, { holder_id: holderId, name, ...(teamId === undefined ? {} : { team_id: teamId }) }, group);
    };
    const item = { ...place, ...(group === undefined ? {} : { account_group: group }), name, kind, delivery, ...(tool === undefined ? {} : { tool }), ...(description === undefined ? {} : { description }), value };
    return await register(ctx, item, replace ? { holder, named, over: {} } : null);
  };
}

/** 置き場を指す項目だけ */
function holderOf(place: HeldEntryChange["place"]): HolderRef {
  if (place.holder === "user") return { holder: "user" };
  return place.holder === "project" ? { holder: "project", project_id: place.project_id } : { holder: "team", team_id: place.team_id };
}

/** 同じ名前の登録済みの値を置き換えるときの、置き場・登録済みの行の読み方・値と一緒に替える項目 */
type Replacing = { readonly holder: HolderRef; readonly named: () => Promise<Loaded<SecretRow> | null>; readonly over: object };

/** 値 1 つを登録する。同じ名前があれば、replacing のときだけ置き換える。書き込みまで済ませる */
function createRegister(deps: SecretModuleDeps) {
  const create = createSecret(deps);
  const update = updateSecret(deps);
  return async (ctx: HandlerContext, item: SecretToEnter & { readonly value: string }, replacing: Replacing | null): Promise<SecretTransferResult> => {
    const { db } = ctx;
    let output = await create(item, ctx);
    let status: "registered" | "replaced" = "registered";
    if (!output.result.ok && output.result["reason"] === "name_taken" && replacing !== null) {
      const current = await replacing.named();
      if (current === null) return refusedAs("conflict");
      output = await update({ ...replacing.holder, ...replacing.over, secret_id: current.row.secret_id, version: current.row.version, value: item.value } as UpdateItem, ctx);
      status = "replaced";
    }
    if (!output.result.ok) return refusedAs(TRANSFER_REASONS[String(output.result["reason"])] ?? "conflict");
    if (!(await writeAtomically(db, output.writes)).ok) return refusedAs("conflict");
    return { status, reason: null, secret_id: (output.result["item"] as { readonly secret_id: SecretTransferResult["secret_id"] }).secret_id };
  };
}
