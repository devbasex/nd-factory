import type { HeldTransferOrder, SecretTransferDeliverRequest, SecretTransferOrder } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_TRANSFER_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import {
  type HeldTransferResult,
  type MachineRow,
  SECRET_SCAN_TTL_SECONDS,
  SECRET_TRANSFER_DELIVER_SECONDS,
  type SecretTransferEntry,
  type SecretTransferResult,
  type SecretTransferRow,
  secretTransferCodec,
  secretTransferKey,
} from "@nd-factory/contracts/rows/local";
import { descriptionRefusal } from "@nd-factory/contracts/secret-rules";
import { toolOfName } from "@nd-factory/contracts/secret-tools";
import type { Clock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { mayExist, readingOf } from "@nd-factory/core/reading";
import { groupToEnter, refOf, whenGroupsOn } from "../secrets/account-group-choices.ts";
import type { HeldRegister, TransferRegister } from "../secrets/index.ts";
import { supportsFeature } from "../machines/features.ts";
import { load, loadAll, loadProject, repositoriesOf } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine } from "./inputs.ts";
import { isExpired } from "./rows.ts";
import { readScan } from "./secret-scans.ts";
import { heldOrderOf, recordHeld, registerHeld } from "./setting-plans-held.ts";
import { wakeMachines } from "./wake.ts";

// PC の認証情報の転送の確定と、確定した値の受け取り（#1505。docs/nd-factory/secret-transfer.md の「値の届け方」「操作と行」）。
// 持ち主の 2 つの操作と、エンドポイント machine が照合の後に呼ぶ 3 つの部品。確定は候補ごとの登録先だけを持ち、値は持たない。
// 値を受けるのは暗号化だけができる受け取りの関数で、値・名前・場所はログにも操作の記録にも出さない

type CreateItem = ItemOf<Extract<(typeof OPERATIONS)[number], { name: "secret_transfers.create" }>>;

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

const readTransfers = async (db: Db, machineId: string): Promise<SecretTransferRow[]> =>
  (await loadAll<SecretTransferRow>(db, secretTransferCodec, `MACHINE#${machineId}`, "SECRET_TRANSFER#", "local")).map((l) => l.row);
const readTransfer = async (db: Db, machineId: string, transferId: string): Promise<SecretTransferRow | null> =>
  (await load<SecretTransferRow>(db, secretTransferCodec, secretTransferKey({ machine_id: machineId, transfer_id: transferId }), "local"))?.row ?? null;

// マシンが値を送るのを待っている、期限の内の確定
const isDue = (row: SecretTransferRow, nowMs: number): boolean => row.state === "confirmed" && Date.parse(row.deliver_by) > nowMs && !isExpired(row.expire_at, nowMs);

/** index 番目の候補の登録先のアカウントグループ。チームの置き場と、前の版が書いた行には無い */
function groupOfEntry({ entries, account_groups }: Pick<SecretTransferRow, "entries" | "account_groups">, index: number): HeldAccountGroupRef | undefined {
  if (account_groups === undefined || entries[index]?.target.holder !== "user") return undefined;
  return refOf(account_groups[index] ?? undefined);
}

// フロントに出す確定。期限までに値が届かなかった確定は expired。登録先のアカウントグループは、本人のログインにだけ返す
function transferView(row: Omit<SecretTransferRow, "incarnation" | "schema_version">, nowMs: number, { principal }: Pick<HandlerContext, "principal">) {
  const expired = row.state === "confirmed" && Date.parse(row.deliver_by) <= nowMs;
  return {
    transfer_id: row.transfer_id,
    machine_id: row.machine_id,
    scan_id: row.scan_id,
    state: expired ? ("expired" as const) : row.state,
    entries: row.entries.map((entry, index) => {
      const group = principal.kind === "human" ? groupOfEntry(row, index) : undefined;
      return group === undefined ? entry : { ...entry, account_group: group };
    }),
    created_at: row.created_at,
    deliver_by: row.deliver_by,
    delivered_at: row.delivered_at,
  };
}

// 預けた値の登録は、設定の案のカードが進みを出すので、ここには出さない
const listHandler: Handler = async (raw, ctx) => {
  const machine = await ownerMachine(ctx, (raw as { readonly machine_id?: unknown }).machine_id);
  if (machine === null) return NOT_FOUND;
  const nowMs = ctx.clock.epochMs();
  const rows = (await readTransfers(ctx.db, machine.machine_id)).filter((row) => row.held === undefined && !isExpired(row.expire_at, nowMs)).sort((a, b) => (a.transfer_id < b.transfer_id ? 1 : -1));
  return { result: { ok: true, items: rows.map((row) => transferView(row, nowMs, ctx)), next_cursor: null }, writes: [] };
};

/** 登録先のアカウントグループを決める関数。同じグループを指す候補で、行を読み直さない */
function groupsFor(ctx: HandlerContext): (wanted: HeldAccountGroupRef | undefined) => ReturnType<typeof groupToEnter> {
  const read = new Map<HeldAccountGroupRef | undefined, ReturnType<typeof groupToEnter>>();
  return (wanted) => {
    const found = read.get(wanted) ?? groupToEnter(ctx, wanted);
    read.set(wanted, found);
    return found;
  };
}

/** 渡すプロジェクトに、リポジトリを 1 つも登録していないものがあるか。見えないプロジェクトは、有るか無いかを知らせずに数えない（登録のときに not_found になる） */
async function hasUnregistered(db: Db, userId: Id<"usr">, projectIds: ReadonlySet<string>): Promise<boolean> {
  const unregistered = await Promise.all(
    [...projectIds].map(async (projectId) => {
      const teamId = (await loadProject(db, projectId))?.row.current_team_id;
      if (teamId === undefined || (await seatOf(db, teamId as Id<"team">, userId)) === null) return false;
      return (await repositoriesOf(db, projectId)).length === 0;
    }),
  );
  return unregistered.includes(true);
}

// 確定する。送る範囲は、フロントが出した行の明示（探した結果の候補の番号）だけで決める。「写す」でない候補と名前の無い候補は送らない
const createHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as CreateItem;
    const machine = await ownerMachine(ctx, item.machine_id);
    if (machine === null) return NOT_FOUND;
    if (!supportsFeature(machine, "secret_transfer")) return refuse(409, "runtime_outdated");
    const nowMs = ctx.clock.epochMs();
    const scan = await readScan(ctx.db, machine.machine_id, item.scan_id);
    if (scan === null || scan.state !== "scanned" || isExpired(scan.expire_at, nowMs)) return refuse(409, "state_mismatch");
    if (await hasUnregistered(ctx.db, machine.user_id as Id<"usr">, new Set(item.entries.flatMap(({ project_ids }) => project_ids)))) return refuse(409, "repo_not_in_project");
    const entries: SecretTransferEntry[] = [];
    const descriptions: (string | null)[] = [];
    const groups: NonNullable<SecretTransferRow["account_groups"]> = [];
    const groupFor = groupsFor(ctx);
    for (const { description, account_group, ...target } of item.entries) {
      const candidate = scan.candidates[target.candidate];
      if (candidate === undefined || candidate.advice !== "copy" || candidate.name === null) return refuse(400, "not_copyable");
      // ツールの分からないものは、用途が無いと AI がどれを使うかを決められない。置き換えは今の用途を残す
      if (description === undefined && !target.replace && toolOfName(target.name) === null) return refuse(400, "description_required");
      const refusal = descriptionRefusal(description);
      if (refusal !== null) return refuse(400, refusal);
      entries.push({ target, kind: candidate.kind, location: candidate.location, source_name: candidate.name, result: null });
      descriptions.push(description ?? null);
      if (target.holder === "user") {
        const group = await groupFor(account_group);
        if (!group.ok) return refuse(group.status, group.reason);
        groups.push(group.column ?? null);
      } else {
        // チームの置き場は、アカウントグループを持たない
        if (account_group !== undefined) return NOT_FOUND;
        groups.push(null);
      }
    }
    const now = ctx.clock.iso();
    const row: Omit<SecretTransferRow, "incarnation" | "schema_version"> = {
      version: 1,
      machine_id: machine.machine_id,
      transfer_id: newId("stf", ctx.clock),
      user_id: machine.user_id,
      scan_id: scan.scan_id,
      state: "confirmed",
      entries,
      descriptions,
      account_groups: groups,
      deliver_by: new Date(nowMs + SECRET_TRANSFER_DELIVER_SECONDS * 1000).toISOString(),
      delivered_at: null,
      created_at: now,
      updated_at: now,
      expire_at: Math.floor(nowMs / 1000) + SECRET_SCAN_TTL_SECONDS,
    };
    const wake = async (): Promise<void> => void (await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "wake", machineId: machine.machine_id }));
    return { result: { ok: true, item: transferView(row, nowMs, ctx) }, writes: [putIfAbsent({ table: "local", item: rowToCreate(secretTransferCodec, row), onConflict: "fail" })], afterCommit: wake };
  };

export const secretTransferHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "secret_transfers.list": listHandler,
  "secret_transfers.create": whenGroupsOn(deps.flags ?? { isOn: async () => false }, createHandler(deps), (raw) => (raw as CreateItem).entries.some(({ account_group }) => account_group !== undefined)),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

// まだ値を送っていない、期限の内の確定があるか。読めなければ、あるものとして読みに行かせる
export async function hasSecretTransfers(db: Db, machineId: Id<"mch">, nowMs: number): Promise<boolean> {
  return mayExist(await readingOf(async () => (await readTransfers(db, machineId)).find((row) => isDue(row, nowMs))));
}

// マシンへ渡す確定。古い順に、1 回に渡す上限まで。値の読み方（種類・場所・PC での名前か、預けた値の ID）だけを渡す。預けた値の登録は、扱える nd ランタイム（sendsHeld）にだけ渡す
export async function secretTransfersList(db: Db, machineId: Id<"mch">, nowMs: number, sendsHeld = false): Promise<{ transfers: SecretTransferOrder[]; held_transfers?: HeldTransferOrder[] }> {
  const due = (await readTransfers(db, machineId)).filter((row) => isDue(row, nowMs) && (sendsHeld || row.held === undefined)).sort((a, b) => (a.transfer_id < b.transfer_id ? -1 : 1));
  const sending = due.slice(0, SECRET_TRANSFER_BATCH_MAX);
  return {
    ...(sendsHeld ? { held_transfers: sending.flatMap(heldOrderOf) } : {}),
    transfers: sending.filter((row) => row.held === undefined).map((row) => ({
      transfer_id: row.transfer_id,
      entries: row.entries.map((entry, index) => ({ index, kind: entry.kind, location: entry.location, source_name: entry.source_name })),
    })),
  };
}

/** 値の受け取りの結果。invalid は確定に無い候補の番号を含む要求で、何も登録しない */
export type TransferDelivered = { readonly result: "recorded" | "closed"; readonly entries: readonly (HeldTransferResult | null)[] } | { readonly result: "invalid" };

const unchanged = (row: SecretTransferRow): TransactItem["condition"] => cond.and(cond.exists("pk"), cond.eq("version", row.version));

/**
 * 確定した値を受け、確定した本人として 1 件ずつ登録する。確定の行がこのマシンのもので、期限の内で、まだ使っていないことを、
 * 先に条件つきの書き込みで「使った」にして確かめる（2 回目と並んだ送信は closed）。送られた番号が確定の部分集合でなければ全体を断る。
 * 1 件の失敗でほかを止めず、候補ごとの結果を確定の行に書く
 */
export async function secretTransfersDeliver(db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SecretTransferDeliverRequest, register: TransferRegister, registerHeldValue: HeldRegister): Promise<TransferDelivered> {
  const nowMs = clock.epochMs();
  const row = await readTransfer(db, machine.machine_id, request.transfer_id);
  if (row === null || row.user_id !== machine.user_id) return { result: "closed", entries: [] };
  // 初めの応答が届かずに送り直した PC が、預けた値を消してよいか分かるよう、もうある結果を返す
  if (!isDue(row, nowMs)) return { result: "closed", entries: row.held?.result == null ? [] : [row.held.result] };
  if (request.values.some((value) => value.index >= (row.held === undefined ? row.entries.length : 1))) return { result: "invalid" };
  const now = clock.iso();
  const claim: TransactItem = {
    table: "local",
    op: "update",
    key: secretTransferKey(row),
    update: [
      { kind: "set", path: "state", value: "delivered" },
      { kind: "set", path: "delivered_at", value: now },
      { kind: "set", path: "updated_at", value: now },
      { kind: "increment", path: "version", by: 1 },
    ],
    condition: unchanged(row),
    onConflict: "fail",
  };
  if (!(await writeAtomically(db, [claim])).ok) return { result: "closed", entries: [] };

  const values = new Map(request.values.map((value) => [value.index, value]));
  const recordedAs = (path: "entries" | "held", value: unknown): TransactItem => ({
    table: "local",
    op: "update",
    key: secretTransferKey(row),
    update: [
      { kind: "set", path, value },
      { kind: "set", path: "updated_at", value: clock.iso() },
      { kind: "increment", path: "version", by: 1 },
    ],
    condition: unchanged({ ...row, version: row.version + 1 }),
    onConflict: "fail",
  });
  if (row.held !== undefined) {
    const result = await registerHeld(db, clock, row.user_id as Id<"usr">, row.held, values.get(0), registerHeldValue);
    if (!(await recordHeld(db, clock, row, row.held, result, recordedAs("held", { ...row.held, result })))) throw new Error("預けた値の登録の結果の書き込みが外れた");
    return { result: "recorded", entries: [result] };
  }
  const results: SecretTransferResult[] = [];
  for (const [index, entry] of row.entries.entries()) {
    const sent = values.get(index);
    if (sent === undefined) results.push({ status: "refused", reason: "unreadable", secret_id: null });
    else if ("problem" in sent) results.push({ status: "refused", reason: sent.problem === "value_too_long" ? sent.problem : "unreadable", secret_id: null });
    else results.push(await register(db, clock, row.user_id as Id<"usr">, { target: entry.target, group: groupOfEntry(row, index), description: row.descriptions?.[index] ?? null, kind: entry.kind, value: sent.value }));
  }
  const recorded = recordedAs("entries", row.entries.map((entry, index) => ({ ...entry, result: results[index] ?? null })));
  if (!(await writeAtomically(db, [recorded])).ok) throw new Error("PC の認証情報の転送の結果の書き込みが外れた");
  return { result: "recorded", entries: results };
}
