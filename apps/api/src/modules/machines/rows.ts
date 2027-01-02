import { readRow } from "@nd-factory/contracts/row-codec";
import {
  connectionCodec,
  type MachineCountRow,
  type MachineRow,
  machineCountCodec,
  machineKey,
  machineRow,
  PURGE_PENDING,
  purgeMarkCodec,
  type PurgeMarkRow,
  retiredKeyCodec,
  retiredKeyKey,
} from "@nd-factory/contracts/rows/local";
import { machineAuthKey, machineBytesKey, machinePulseKey } from "@nd-factory/contracts/rows/local/machine-parts";
import { cond, type Condition, type MarkChange, putIfAbsent, rowToCreate, type TransactItem, type UpdateAction, writeAtomically, writeOne } from "@nd-factory/core/conditional-write";
import type { Logger } from "@nd-factory/core/log";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import { DPOP_JTI_LIMIT, type DpopVerdict } from "@nd-factory/core/dpop";
import type { Id } from "@nd-factory/core/ids";
import { displayNameOf } from "../teams/seats.ts";
import { ANY, assembleMachine, assembleMachines, authWrite, checkOf, checkOfAuth, createWrites, encodeJti, isMachineChanged, isSplit, type Machine, type MachineCheck, moveWrites, type NewMachine, proofWrite, recentProofs, setsOf, sha256Hex, type SplitCheck, splitWrites, stateWrites, wholeCondition } from "./machine-form.ts";

// 手元のマシンの行の読み書き。マシンの行は持ち主のパーティション（USER#<持ち主>）に置き、チームの席も役割も見ない（machines.md の決定 218）

// 持ち主のマシンの数の行の鍵（USER#<持ち主> / MACHINE_COUNT）
const countKeyOf = (userId: string): RowKey => ({ pk: `USER#${userId}`, sk: "MACHINE_COUNT" });

// 照合の行を先に読むので、読む間に移ったマシンは照合の行が無く見える。もう一度だけ読めば、移した後の形で読める
const READ_ATTEMPTS = 2;

type MachineIds = { readonly user_id: Id<"usr">; readonly machine_id: Id<"mch"> };

// 読んだ照合の行に、マシンの行と、分けた形ならほかの行を合わせる
async function readRest(db: Db, ids: MachineIds, auth: StoredRow | null, consistent: boolean): Promise<Machine | "auth_missing" | null> {
  const partOf = (key: RowKey) => (auth === null ? null : db.get("local", key, consistent));
  const [raw, pulse, bytes] = await Promise.all([db.get("local", machineKey(ids), consistent), partOf(machinePulseKey(ids)), partOf(machineBytesKey(ids))]);
  return raw === null ? null : assembleMachine(raw, { auth, pulse, bytes });
}

/** 要求の照合に要る値を強整合で読む。照合の行だけで足りればマシンの行を読まず、要る処理が machine で読む */
export async function readMachineCheck(db: Db, userId: Id<"usr">, machineId: Id<"mch">): Promise<{ readonly check: MachineCheck; readonly machine: () => Promise<Machine | null> } | null> {
  const ids = { user_id: userId, machine_id: machineId };
  const auth = await db.get("local", machineAuthKey(ids), true);
  const load = async (): Promise<Machine | null> => {
    const machine = await readRest(db, ids, auth, true);
    return machine === "auth_missing" ? readMachine(db, userId, machineId) : machine;
  };
  const check = checkOfAuth(auth);
  if (check !== null) return { check, machine: load };
  const machine = await load();
  return machine === null ? null : { check: checkOf(machine), machine: async () => machine };
}

// マシンを読む。無い行と、読めない行（形が合わない版）は null（無いものとして扱う）。
// 照合の行はマシンの行より先に読む。後に読むと、間に止めたマシンの古い state と新しい版がそろい、止めたマシンの要求が確定する
export async function readMachine(db: Db, userId: Id<"usr">, machineId: Id<"mch">, consistent = true): Promise<Machine | null> {
  const ids = { user_id: userId, machine_id: machineId };
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt += 1) {
    // 結果整合で照合の行が見えなければ、2 回目は強整合で読む
    const isStrong = consistent || attempt > 0;
    const auth = await db.get("local", machineAuthKey(ids), isStrong);
    const machine = await readRest(db, ids, auth, isStrong);
    if (machine !== "auth_missing") return machine;
  }
  return null;
}

// 持ち主のマシンを、登録を解除したものも含めてすべて読む。読めない行は見せない（迷うときは見せない）
// 強整合で読む。短い間隔で読み直す表示だけ、consistent を偽にして結果整合で読む（単位が半分になる）
export async function readEveryMachine(db: Db, userId: Id<"usr">, consistent = true): Promise<Machine[]> {
  const rows: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    // 分けた行（MACHINE_AUTH#・MACHINE_PULSE#・MACHINE_BYTES#）も一緒に読む
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: `USER#${userId}` }, sort: { column: "sk", op: "begins_with", value: "MACHINE" } }, { consistent, startKey });
    rows.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  const { machines, authMissing } = assembleMachines(rows);
  // 結果整合では、移したばかりの照合の行がまだ見えないことがある
  return authMissing > 0 && !consistent ? readEveryMachine(db, userId) : machines;
}

// 持ち主の登録を解除していないマシンの行をすべて読む。consistent は readEveryMachine と同じ
export const readOwnerMachines = async (db: Db, userId: Id<"usr">, consistent = true): Promise<Machine[]> => (await readEveryMachine(db, userId, consistent)).filter((row) => row.state !== "deleted");

// 持ち主のマシンの数の行を強整合で読む。無ければ null（最初の登録の前）。読めない行は投げる（数を 0 とみなして上限を抜けない）
export async function readMachineCount(db: Db, userId: Id<"usr">): Promise<MachineCountRow | null> {
  const raw = await db.get("local", countKeyOf(userId), true);
  if (raw === null) return null;
  const read = readRow(machineCountCodec, raw);
  if (!read.ok) throw new Error(`マシンの数の行を読めない（${read.reason}）`);
  return read.row;
}

export type RegisterInput = {
  readonly row: NewMachine;
  // 持ち主のマシンの数の行（読んだ値。無ければ null）
  readonly count: MachineCountRow | null;
  readonly maxMachines: number;
};

// 止めたキーの行を作る書き込み。すでに止めたキーでも通る
export function buildKeyRetire(fingerprint: string): TransactItem {
  return { ...putIfAbsent({ table: "local", item: rowToCreate(retiredKeyCodec, { fingerprint }), onConflict: "fail" }), condition: ANY };
}

// 登録の書き込み: [マシンの行（登録待ち）を無いときだけ作る, マシンの数の行の active を 1 足す, 止めたキーの照合, 照合の行を作る]。1 回のトランザクションで確定する。
// 数の行が無ければ active 1 の行を無いときだけ作る（外れたら、数の行を読み直して組み直す rebuild）。あれば active が上限より小さいことを条件に 1 足す。
// 3 つ目は、フィンガープリントが止めたキーでないことの照合（止めた直後の登録も、同じトランザクションの強整合の読みで拒む）
export function buildRegister(input: RegisterInput): readonly [TransactItem, TransactItem, TransactItem, TransactItem] {
  const { machine, auth } = createWrites(input.row);
  const countKey = countKeyOf(input.row.user_id);
  const count: TransactItem =
    input.count === null
      ? putIfAbsent({ table: "local", item: rowToCreate(machineCountCodec, { version: 1, user_id: input.row.user_id, active: 1 }), onConflict: "rebuild" })
      : { table: "local", op: "update", key: countKey, update: [{ kind: "increment", path: "active", by: 1 }], condition: cond.and(cond.exists("pk"), cond.lt("active", input.maxMachines)), onConflict: "fail" };
  const keyCheck: TransactItem = { table: "local", op: "check", key: retiredKeyKey(input.row), condition: cond.notExists("pk"), onConflict: "fail" };
  return [machine, count, keyCheck, auth];
}

// 持ち主の今の呼び名の列。人の操作を受ける api-fn が、行を作るときに入れる（マシンの API の関数は利用者のテーブルを読めない。#944）。呼び名が無ければ列を省く
export async function ownerNameColumn(db: Db, userId: Id<"usr">): Promise<Pick<MachineRow, "owner_name">> {
  const name = await displayNameOf(db, userId);
  return name === "" ? {} : { owner_name: name };
}

// 使用するチームか。持ち主がまだ選んでいなければ、どのチームも使用する。席があるかは見ない
export const teamEnabled = (machine: Pick<MachineRow, "enabled_team_ids">, teamId: string): boolean => machine.enabled_team_ids?.includes(teamId) ?? true;

// 停止したときに、再開用のコピーを作る PC か。持ち主がまだ決めていなければ作る
export const makesCarries = (machine: Pick<MachineRow, "session_carry">): boolean => machine.session_carry ?? true;

// 使用するチームの設定が、読んだときのままであることの条件。始める操作が、オフにする操作と並んで通らないようにする
export const teamsUnchanged = (machine: Pick<MachineRow, "enabled_team_ids">): Condition => (machine.enabled_team_ids === undefined ? cond.notExists("enabled_team_ids") : cond.eq("enabled_team_ids", machine.enabled_team_ids));

// 登録の解除の理由の種類（machines.delete の入力の 2 つに、利用者を消したときの owner_deleted を足す）
export type RemovalKind = NonNullable<MachineRow["removal_kind"]>;

// 登録を解除する書き込み: [マシンの行を deleted にする（行の版と、解除していないことを条件にする）, 削除待ちのフラグを作る,
// 接続の行を消す, 持ち主のマシンの数を 1 引く, 止めたキーの行を作る（止めたか、盗まれた疑いで解除したときだけ）]。1 回のトランザクションで確定する。
// フラグを作る書き込みと接続の行を消す書き込みを同じトランザクションにするので、フラグが立った後に接続の行が残らない
export function buildRetire(row: Machine, kind: RemovalKind, nowMs: number): readonly TransactItem[] {
  return [...stateWrites(row, retiredColumns(kind, nowMs), "state_mismatch"), ...retireAlso(row, kind, nowMs)];
}

/** 登録を解除したマシンの行に書く列。PC が自分で解除するときは、要求の照合の書き込みに重ねる */
export const retiredColumns = (kind: RemovalKind, nowMs: number) => ({ state: "deleted", deleted_at: new Date(nowMs).toISOString(), removal_kind: kind }) as const;

/** 登録を解除するときに、マシンの行と同じトランザクションで書くもの */
export function retireAlso(row: MachineRow, kind: RemovalKind, nowMs: number): readonly TransactItem[] {
  const mark: Omit<PurgeMarkRow, "incarnation" | "schema_version"> = { machine_id: row.machine_id, user_id: row.user_id, deleted_at: new Date(nowMs).toISOString(), purge_pending: PURGE_PENDING };
  return [
    putIfAbsent({ table: "local", item: rowToCreate(purgeMarkCodec, mark), onConflict: "fail" }),
    { table: "local", op: "delete", key: { pk: `USER#${row.user_id}`, sk: `CONNECTION#${row.machine_id}` }, condition: ANY, onConflict: "fail" },
    // 数の行は、登録したマシンの分があるので 0 より大きい。足りなければ（行が壊れている）確定せず 503 にする
    { table: "local", op: "update", key: countKeyOf(row.user_id), update: [{ kind: "increment", path: "active", by: -1 }], condition: cond.and(cond.exists("pk"), cond.gt("active", 0)), onConflict: "fail" },
    // 登録待ちのキーは、端末が持つことをまだ確かめていないので止めない（ほかの人のキーのフィンガープリントを入れて止められる）
    ...(row.state !== "pending" && (row.suspended_at !== undefined || kind === "compromised") ? [buildKeyRetire(row.fingerprint)] : []),
  ];
}

// 登録の token の秘密の部分の SHA-256（16 進）。マシンの行へ控えるのはこの値だけで、token そのものは控えない
export { sha256Hex };

// ---- エンドポイント machine の要求の照合の書き込み ----

// 控える jti の長さの上限（行の形の recent_jtis の要素の上限から、時刻と区切りの分を引いた長さ）。行の形を正本にし、値を別に持たない
const STORED_JTI_MAX = machineRow.shape.recent_jtis.element.maxLength ?? 0;
// 受けた時刻 atMs で控えたとき、行の形の上限に収まる jti か
export function fitsStoredJti(jti: string, atMs: number): boolean {
  return encodeJti(jti, atMs).length <= STORED_JTI_MAX;
}

// 行に書く nd ランタイムの版の長さの上限（行の形の runtime_version の上限）
export const RUNTIME_VERSION_MAX = machineRow.shape.runtime_version.unwrap().maxLength ?? 0;

// 照合を通った要求がマシンの行へ書く値。core の DPoP の判定が通ったときの accept をそのまま使う
export type MachineAccept = Extract<DpopVerdict, { ok: true }>["accept"];

// token の扱い。replace はハートビート（新しい送った未使用の値を作る）、promote はハートビートの外の経路（送った未使用の値を使ったときだけ使用中へ上げる）、keep は $connect（組を変えない）
type TokenRotation = "replace" | "promote" | "keep";

export type MachineRowPatch = {
  readonly nowMs: number;
  // 要求を受けたときの状態（書き込みの状態の条件）。最初のハートビートは pending、ほかは online
  readonly expectState: "pending" | "online";
  // 前の形のマシンを、この書き込みで分けた形へ移すか（照合が書く形を選んだ結果）
  readonly moves: boolean;
  // 経路ごとに書く列（状態・最後のハートビートの時刻・要求の数の窓など）
  readonly set?: Readonly<Record<string, unknown>>;
  // 経路ごとに消す列
  readonly remove?: readonly string[];
  readonly rotation: TokenRotation;
  // rotation が replace のとき、新しい送った未使用の値の要約値
  readonly newSha256?: string;
  // サーバーの nonce を進めるか。$connect は応答で返せないので進めない
  readonly advanceNonce: boolean;
  // 分けた形のマシンで、行の種類の決まりのほかに変える変化の印
  readonly marks?: readonly MarkChange[];
};

const RETIRED_MAX = 5;

// 登録の token の要約値の組を、受けた token の種類に応じて移す（machine-security.md の「要求の検証の判定」）
function rotateTokens(current: MachineRow["token_sha256"], use: "current" | "unused", rotation: TokenRotation, newSha256: string | undefined): MachineRow["token_sha256"] {
  if (rotation === "keep") return current;
  const fresh = rotation === "replace" && newSha256 !== undefined ? { sent: newSha256 } : {};
  if (use === "current") {
    if (rotation === "promote") return current;
    // 送り直し: 前の送った未使用の値は退いた値へ移す
    const retired = current.sent === undefined ? current.retired : [current.sent, ...current.retired].slice(0, RETIRED_MAX);
    return { current: current.current, ...fresh, retired: [...retired] };
  }
  // 送った未使用の値が使われた: 使用中の値を退いた値へ移し、送った未使用の値を使用中の値にする
  const promoted = current.sent ?? current.current;
  return { current: promoted, ...fresh, retired: [current.current, ...current.retired].slice(0, RETIRED_MAX) };
}

type AuthPatch = Pick<MachineRowPatch, "advanceNonce" | "rotation" | "newSha256">;

// どの要求でも照合の側が書く列（サーバーの nonce と token の組）
const authSets = (check: Pick<MachineCheck, "token_sha256">, accept: MachineAccept, patch: AuthPatch): Record<string, unknown> => ({
  ...(patch.advanceNonce ? { server_nonce: accept.nextServerNonce } : {}),
  ...(patch.rotation === "keep" ? {} : { token_sha256: rotateTokens(check.token_sha256, accept.tokenUse, patch.rotation, patch.newSha256) }),
});

// 受けた proof を 1 行の書き込みで先に控え、控えられたときだけ要求の書き込みを確定する。控える条件は 1 行だけで決まるので、並んだ同じ proof は片方しか通らない。
// 後の確定が外れるか失敗しても、控えた proof は使えないままにする（PC は送り直しのたびに新しい proof を作る）。1 つのトランザクションにまとめると、どちらの行の費用も 2 倍になる
async function commitProven(db: Db, { machine_id }: Pick<MachineRow, "machine_id">, jti: string, nowMs: number, writes: readonly TransactItem[], log?: Logger): Promise<"ok" | "conflict"> {
  if (!(await writeOne(db, proofWrite(machine_id, jti, nowMs), log)).ok) return "conflict";
  const [first, ...rest] = writes;
  const outcome = first !== undefined && rest.length === 0 ? await writeOne(db, first, log) : await writeAtomically(db, writes, log);
  return outcome.ok ? "ok" : "conflict";
}

/** マシンの値を変えない要求を、マシンの行を読まずに確定する。ハートビートは、token の期限の起点を aliveMs へ進める。条件は commitMachineRequest と同じで、読んだ後に止めたか解除したマシンは照合の行の版で外れる */
export async function commitCheckedRequest(db: Db, check: SplitCheck, accept: MachineAccept, patch: AuthPatch & { readonly nowMs: number; readonly aliveMs?: number }, also: readonly TransactItem[], log?: Logger): Promise<"ok" | "conflict"> {
  const write = authWrite(check, { nowMs: patch.nowMs, set: authSets(check, accept, patch), next: { ...check, aliveMs: patch.aliveMs ?? check.aliveMs } });
  return commitProven(db, check, accept.jti, patch.nowMs, [write, ...also], log);
}

// 版と token の組と状態を条件に、jti・サーバーの nonce・token の差し替え・経路ごとの列を 1 回で書く（machine-security.md の「要求の検証の判定」）。前の形（版 1）の行は、moves なら同じ確定で分けた形へ移し、書く形を選べなかったときだけ前の形のまま書く。
// also は同じトランザクションに足す（手元の会話の行・状態の行・接続の行・操作の記録）。条件に外れたら "conflict"（呼び手が行を読み直して扱いを決める）。
// 書いた後の行が行の形（machineRow）に合わなければ書かずに "invalid" を返す（受けた値で行を壊し、以後そのマシンを読めなくしないため）
export async function commitMachineRequest(db: Db, row: Machine, accept: MachineAccept, patch: MachineRowPatch, also: readonly TransactItem[] = [], log?: Logger): Promise<"ok" | "conflict" | "invalid"> {
  // 版 1 は、マシンの行を書く条件で同じことを照らす
  if (isSplit(row) && row.state !== patch.expectState) return "conflict";
  const sets: Record<string, unknown> = { ...authSets(row, accept, patch), ...patch.set };
  if (!isSplit(row)) sets["recent_jtis"] = [...recentProofs(row.recent_jtis, patch.nowMs).map((entry) => encodeJti(entry.jti, entry.atMs)), encodeJti(accept.jti, patch.nowMs)].slice(-DPOP_JTI_LIMIT);
  const removed = patch.remove ?? [];
  const next = machineRow.safeParse(Object.fromEntries(Object.entries({ ...row, ...sets, version: row.version + 1 }).filter(([path]) => !removed.includes(path))));
  if (!next.success) {
    log?.warn("マシンの行の形に合わない値を書かない", { machine_id: row.machine_id });
    return "invalid";
  }
  const commit = { nowMs: patch.nowMs, expectState: patch.expectState, set: sets, remove: removed, next: next.data, ...(patch.marks === undefined ? {} : { marks: patch.marks }) };
  const inPlace = () => (isSplit(row) ? splitWrites(row, commit) : [{ ...wholeWrite(row, patch.expectState, sets, row.status_keys === undefined ? removed : [...removed, "status_keys"]), ...(isMachineChanged(row, commit) ? {} : { marks: [] }) }]);
  const writes = patch.moves && !isSplit(row) ? moveWrites(row, commit) : inPlace();
  return commitProven(db, row, accept.jti, patch.nowMs, [...writes, ...also], log);
}

// 照合を通った要求 1 つの、版 1 のマシンの行への書き込み。状態の行の一覧（status_keys）はもう書き足さないので、古くなる前に外す
function wholeWrite(row: MachineRow, expectState: MachineRow["state"], sets: Readonly<Record<string, unknown>>, removed: readonly string[]): TransactItem {
  return {
    table: "local",
    op: "update",
    key: machineKey(row),
    update: [...setsOf(sets), ...removed.map((path): UpdateAction => ({ kind: "remove", path })), { kind: "increment", path: "version", by: 1 }],
    condition: wholeCondition(row, expectState),
    onConflict: "fail",
  };
}

// WebSocket の接続の行の上書き。無くても有っても書く
export function buildConnectionPut(input: { readonly userId: Id<"usr">; readonly machineId: Id<"mch">; readonly connectionId: string; readonly nowMs: number }): TransactItem {
  const created = putIfAbsent({
    table: "local",
    item: rowToCreate(connectionCodec, {
      version: 1,
      user_id: input.userId,
      machine_id: input.machineId,
      connection_id: input.connectionId,
      connected_at: new Date(input.nowMs).toISOString(),
      // 接続は最長 2 時間で切れる。その後に消えるよう 3 時間を置く
      expire_at: Math.floor(input.nowMs / 1000) + 3 * 3600,
    }),
    onConflict: "fail",
  });
  return { ...created, condition: ANY };
}
