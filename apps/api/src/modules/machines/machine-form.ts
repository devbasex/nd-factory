import { readRow, type RowCodec, sameValue } from "@nd-factory/contracts/row-codec";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { machineCodec, machineKey, type MachineRow, type PlaceEntry } from "@nd-factory/contracts/rows/local";
import {
  machineAuthCodec,
  machineAuthKey,
  type MachineAuthRow,
  machineBytesCodec,
  type MachineBytesRow,
  machineFormsCodec,
  machineProofCodec,
  machineProofKey,
  machineProofsBeforeCodec,
  machineProofsBeforeKey,
  machinePulseCodec,
  machinePulseKey,
  type MachinePulseRow,
  type MachineRowV2,
} from "@nd-factory/contracts/rows/local/machine-parts";
import { marksOf } from "@nd-factory/core/change-marks";
import { type Condition, cond, type ConflictRule, type MarkChange, putIfAbsent, rowToCreate, type TransactItem, type UpdateAction } from "@nd-factory/core/conditional-write";
import type { Db, Row, StoredRow } from "@nd-factory/core/db";
import { DPOP_JTI_WINDOW_MS } from "@nd-factory/core/dpop";
import { createHash } from "node:crypto";

// マシンの行の 2 つの形（issues/3522/design.md の決定 1・2・8）。版 1 は 1 つの行に、版 2 はマシンの行・照合の行・様子の行・保存した量の行・proof の行に分けて置く。
// ここの読み手が、どちらの形も同じ値（MachineRow）にそろえる。書き手は、作るときも版 2 で書き、版 1 の行は次の書き込みと同じ確定で版 2 へ移す

/** 版 2 で分けた行。版と、書き換える前の値に使う */
type MachineSplit = { readonly auth: MachineAuthRow; readonly pulse: MachinePulseRow | null; readonly bytes: MachineBytesRow | null };
/** 読んだマシン。split は版 1 なら null */
export type Machine = MachineRow & { readonly split: MachineSplit | null };
type SplitMachine = Machine & { readonly split: MachineSplit };

export const isSplit = (machine: Machine): machine is SplitMachine => machine.split !== null;

const MINUTE_MS = 60_000;
// 値の有無によらず通る条件（行が無くても通る）
export const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));
export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

// 版 1 が控える jti の「<受けた時刻のミリ秒>:<jti>」を読む。版 2 の移す前の proof の行も同じ形で持つ
function decodeJtis(stored: readonly string[]): { readonly jti: string; readonly atMs: number }[] {
  return stored.flatMap((entry) => {
    const cut = entry.indexOf(":");
    const atMs = cut <= 0 ? Number.NaN : Number(entry.slice(0, cut));
    return Number.isFinite(atMs) ? [{ jti: entry.slice(cut + 1), atMs }] : [];
  });
}

/** 600 秒以内に受けた、版 1 の形で控えた proof */
export const recentProofs = (stored: readonly string[], nowMs: number) => decodeJtis(stored).filter(({ atMs }) => atMs > nowMs - DPOP_JTI_WINDOW_MS);

// 受けた proof の jti は「<受けた時刻のミリ秒>:<jti>」の形で控える（行の列は文字列の並びで、時刻を別に持たないため）
export const encodeJti = (jti: string, atMs: number): string => `${atMs}:${jti}`;

// ---- 読む ----

/** 保存してある行。auth・pulse・bytes は、無ければ null */
type StoredParts = { readonly auth: StoredRow | null; readonly pulse: StoredRow | null; readonly bytes: StoredRow | null };

function readable<L>(codec: RowCodec<L>, raw: StoredRow | null): L | null {
  const read = raw === null ? null : readRow(codec, raw);
  return read?.ok === true ? read.row : null;
}

// 動いている置き場の最後に見た時刻は、様子の行の 1 つの時刻から戻す
function withSeenAt(places: NonNullable<MachineRowV2["places"]>, seenAt: string): PlaceEntry[] {
  return places.map(({ last_seen_at = seenAt, ...place }) => ({ ...place, last_seen_at }));
}

function pulseColumns(pulse: MachinePulseRow | null): Pick<MachineRow, (typeof PULSE_COLUMNS)[number]> {
  return Object.fromEntries(PULSE_COLUMNS.flatMap((column) => (pulse?.[column] === undefined ? [] : [[column, pulse[column]]])));
}

/** 保存してある行を 1 つの値にそろえる。読めなければ null、版 2 なのに照合の行が無ければ "auth_missing" */
export function assembleMachine(raw: StoredRow, parts: StoredParts): Machine | "auth_missing" | null {
  const whole = readable(machineCodec, raw);
  if (whole !== null) return { ...whole, split: null };
  const row = readable(machineFormsCodec, raw);
  if (row === null) return null;
  if (parts.auth === null) return "auth_missing";
  const auth = readable(machineAuthCodec, parts.auth);
  if (auth === null) return null;
  const pulse = readable(machinePulseCodec, parts.pulse);
  const bytes = readable(machineBytesCodec, parts.bytes);
  const { places, ...rest } = row;
  return {
    ...rest,
    schema_version: 1,
    token_sha256: auth.token_sha256,
    ...(auth.server_nonce === undefined ? {} : { server_nonce: auth.server_nonce }),
    recent_jtis: [],
    ...rateWindowOf(auth),
    ...pulseColumns(pulse),
    ...(bytes === null ? {} : { stored_bytes_by_day: bytes.stored_bytes_by_day }),
    ...(places === undefined ? {} : { places: withSeenAt(places, pulse?.places_seen_at ?? row.created_at) }),
    split: { auth, pulse, bytes },
  };
}

/** 持ち主の区切りの行から、マシンをすべてそろえる。unreadable は読めない行の数、authMissing は照合の行が見つからない行の数 */
export function assembleMachines(rows: readonly StoredRow[]): { readonly machines: Machine[]; readonly unreadable: number; readonly authMissing: number } {
  const bySk = new Map(rows.map((row) => [row["sk"], row]));
  const read = [...bySk].flatMap(([sk, raw]) => {
    if (typeof sk !== "string" || !sk.startsWith("MACHINE#")) return [];
    const partOf = (kind: "AUTH" | "PULSE" | "BYTES") => bySk.get(sk.replace("MACHINE#", `MACHINE_${kind}#`)) ?? null;
    return [assembleMachine(raw, { auth: partOf("AUTH"), pulse: partOf("PULSE"), bytes: partOf("BYTES") })];
  });
  const machines = read.filter((machine): machine is Machine => machine !== null && machine !== "auth_missing");
  return { machines, unreadable: read.length - machines.length, authMissing: read.filter((machine) => machine === "auth_missing").length };
}

// ---- 要求の照合 ----

/** 要求の照合に要る値。auth は、分けた形なら読んだ照合の行、版 1 なら null */
export type MachineCheck = Pick<MachineRow, "user_id" | "machine_id" | "state" | "fingerprint" | "token_sha256" | "server_nonce" | "recent_jtis" | "rate_window_start" | "rate_window_count"> & {
  /** token の期限の起点 */
  readonly aliveMs: number;
  readonly auth: MachineAuthRow | null;
};
export type SplitCheck = MachineCheck & { readonly auth: MachineAuthRow };

export const checkOf = (machine: Machine): MachineCheck => ({ ...machine, aliveMs: Date.parse(machine.last_heartbeat_at ?? machine.created_at), auth: machine.split?.auth ?? null });

/** 照合の行だけから作る、照合に要る値。写し（checked）がこの行の版のものでなければ null を返し、呼び手がマシンの行を読む */
export function checkOfAuth(raw: StoredRow | null): SplitCheck | null {
  const auth = readable(machineAuthCodec, raw);
  if (auth?.checked === undefined || auth.checked.at_version !== auth.version) return null;
  const { user_id, machine_id, token_sha256, server_nonce, checked } = auth;
  return { user_id, machine_id, token_sha256, ...(server_nonce === undefined ? {} : { server_nonce }), ...rateWindowOf(auth), recent_jtis: [], state: "online", fingerprint: checked.fingerprint, aliveMs: checked.alive_ms, auth };
}

// 要求の数の窓は、分ごとの数の最後の分から戻す
function rateWindowOf({ request_counts }: MachineAuthRow): Pick<MachineRow, "rate_window_start" | "rate_window_count"> {
  const minute = request_counts.at(-1);
  return minute === undefined ? {} : { rate_window_start: minute.minute_start, rate_window_count: minute.count };
}

// ---- 使い回しを断る守り ----

// 600 秒にかかる分だけを残す
const isInWindow = (minuteStart: number, nowMs: number): boolean => minuteStart + MINUTE_MS > nowMs - DPOP_JTI_WINDOW_MS;

/** 600 秒以内に受けた要求の数。版 2 は分ごとの数を足すので、端の分を含めて多めに数える */
export function recentRequestCount({ auth, recent_jtis }: MachineCheck, nowMs: number): number {
  if (auth === null) return recentProofs(recent_jtis, nowMs).length;
  return auth.request_counts.filter(({ minute_start }) => isInWindow(minute_start, nowMs)).reduce((sum, { count }) => sum + count, 0);
}

// 過ぎた分の数を、この長さごとに 1 つへまとめる。分ごとに残すと、続けて使うマシンの照合の行が 1 KB を超え、どの要求の書き込みも 2 倍になる
const PAST_MINUTES_MS = 3 * MINUTE_MS;

/**
 * 今の分に 1 を足した、分ごとの数。関数の時計が前の書き手より遅れていれば、最後の分に足す（分の並びを崩さず、数を落とさない）。
 * 過ぎた分は、まとまりの中の最も新しい分の数に寄せる。消えるのが最大 2 分遅れるだけなので、600 秒の数を少なく数えることは無い
 */
export function countedRequests(counts: MachineAuthRow["request_counts"], nowMs: number): MachineAuthRow["request_counts"] {
  const last = counts.at(-1);
  const minute_start = Math.max(Math.floor(nowMs / MINUTE_MS) * MINUTE_MS, last?.minute_start ?? 0);
  const count = last?.minute_start === minute_start ? last.count + 1 : 1;
  const past = new Map<number, MachineAuthRow["request_counts"][number]>();
  for (const entry of counts) {
    if (entry.minute_start === minute_start || !isInWindow(entry.minute_start, Math.max(nowMs, minute_start))) continue;
    const group = Math.floor(entry.minute_start / PAST_MINUTES_MS);
    past.set(group, { minute_start: entry.minute_start, count: entry.count + (past.get(group)?.count ?? 0) });
  }
  return [...past.values(), { minute_start, count }];
}

// 移す前の proof の行を、いつまで照らすか。写し（checked）の無い照合の行は、いつ移したか分からないので、今移したとみなす
const proofsBeforeUntil = ({ checked }: MachineAuthRow, nowMs: number): number => (checked === undefined ? nowMs + DPOP_JTI_WINDOW_MS : (checked.proofs_before_until_ms ?? 0));

/** 600 秒以内に同じ proof を受けたか。前の列（版 1）か移す前の proof の行（版 2）と、proof の行の両方を強整合で照らす。読めない行は投げる（受けていないとみなして通さない） */
export async function isProofReplayed(db: Db, machine: MachineCheck, jti: string, nowMs: number): Promise<boolean> {
  const [rawProof, rawBefore] = await Promise.all([
    db.get("local", machineProofKey({ machine_id: machine.machine_id, proof_sha256: sha256Hex(jti) }), true),
    machine.auth !== null && proofsBeforeUntil(machine.auth, nowMs) > nowMs ? db.get("local", machineProofsBeforeKey(machine), true) : null,
  ]);
  const proof = readable(machineProofCodec, rawProof);
  const before = readable(machineProofsBeforeCodec, rawBefore);
  if ((rawProof !== null && proof === null) || (rawBefore !== null && before === null)) throw new Error("proof の行を読めない");
  return (proof !== null && proof.received_ms > nowMs - DPOP_JTI_WINDOW_MS) || recentProofs([...machine.recent_jtis, ...(before?.recent_jtis ?? [])], nowMs).some((entry) => entry.jti === jti);
}

// ---- 書く ----

const raise: UpdateAction = { kind: "increment", path: "version", by: 1 };

/** 版 2 のマシンに、読んだ後の要求がまだ届いていないことの照らし。版 1 はマシンの行の版がこれを兼ねるので空 */
export const noRequestSince = (machine: Machine): readonly TransactItem[] =>
  isSplit(machine) ? [{ table: "local", op: "check", key: machineAuthKey(machine), condition: cond.eq("version", machine.split.auth.version), onConflict: "fail" }] : [];

/**
 * 要求の外でマシンの行だけを書き換える書き込み。読んだ版のままで、登録を解除していないときだけ書く。版 1 の行は、同じ確定で版 2 へ移す。
 * 先頭はいつもマシンの行である
 */
export function machineWrite(machine: Machine, actions: readonly UpdateAction[], onConflict: ConflictRule = "rebuild", extra: readonly Condition[] = []): TransactItem[] {
  const moving = isSplit(machine) ? null : movingOf(machine);
  const row: TransactItem = {
    table: "local",
    op: "update",
    key: machineKey(machine),
    update: [...(moving?.update ?? []), ...actions, raise],
    condition: cond.and(cond.exists("pk"), cond.eq("version", machine.version), cond.ne("state", "deleted"), ...extra),
    onConflict,
  };
  return [row, ...(moving?.writes ?? [])];
}

/** 要求の外でマシンの行の state を変える書き込み。照合の行の版も上げ、読んだ後に state が変わったマシンの要求を確定させない（版 1 では、マシンの行の版がこれを兼ねる） */
export function stateWrites(machine: Machine, set: { readonly state: MachineRow["state"] } & Partial<MachineRow>, onConflict: ConflictRule, extra: readonly Condition[] = []): readonly TransactItem[] {
  const writes = machineWrite(machine, setsOf(set), onConflict, extra);
  return isSplit(machine) ? [...writes, { table: "local", op: "update", key: machineAuthKey(machine), update: [raise], condition: cond.eq("version", machine.split.auth.version), onConflict }] : writes;
}

export const setsOf = (values: Readonly<Record<string, unknown>>): UpdateAction[] => Object.entries(values).map(([path, value]) => ({ kind: "set", path, value }));

// 様子の行が持つ列（置き場を最後に見た時刻のほか）
const PULSE_COLUMNS = ["last_heartbeat_at", "clock_skew_seconds", "free_memory_bytes", "storage"] as const;
// マシンの行の版 2 に書かない列。status_keys は、状態の行そのものから数えるので移さずに捨てる
const MOVED_COLUMNS: ReadonlySet<string> = new Set([...PULSE_COLUMNS, "token_sha256", "server_nonce", "recent_jtis", "rate_window_start", "rate_window_count", "stored_bytes_by_day", "status_keys"]);

// 動いている置き場の時刻を外した置き場の一覧と、外した時刻。1 回の調べの時刻はどれも同じなので 1 つだけ持ち、違う時刻の置き場には残す
export function withoutSeenAt(places: readonly PlaceEntry[]): { readonly places: NonNullable<MachineRowV2["places"]>; readonly seenAt: string | undefined } {
  const seenAt = places.filter(({ state }) => state === "running").map((place) => place.last_seen_at).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return {
    seenAt,
    places: places.map(({ last_seen_at, ...place }) => (place.state === "running" && last_seen_at === seenAt ? place : { ...place, last_seen_at })),
  };
}

const samePlaces = (a: MachineRow["places"], b: MachineRow["places"]): boolean => (a === undefined || b === undefined ? a === b : sameValue(withoutSeenAt(a).places, withoutSeenAt(b).places));

// 要求ごとに 1 つの書き手だけが書く行を、丸ごと置き換える。並んだ書き込みは、同じトランザクションで版を照らす行（照合の行か会話の行）が断る
export const overwrite = (item: Row): TransactItem => ({ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY });

// 様子の行に置く値
function pulseOf(row: Pick<MachineRow, (typeof PULSE_COLUMNS)[number] | "places">): Partial<MachinePulseRow> {
  const { seenAt } = withoutSeenAt(row.places ?? []);
  return { ...pick(row, PULSE_COLUMNS), ...(seenAt === undefined ? {} : { places_seen_at: seenAt }) };
}

// ---- 版 2 で作る・版 1 から移す ----

/** 作る登録待ちのマシンの列。schema_version と incarnation は書き手が入れる */
export type NewMachine = Omit<MachineRow, "incarnation" | "schema_version">;

/** 登録待ちのマシンを、版 2 のマシンの行と照合の行で作る書き込み */
export function createWrites(row: NewMachine): { readonly machine: TransactItem; readonly auth: TransactItem } {
  const { token_sha256, recent_jtis: _none, ...columns } = row;
  const { user_id, machine_id } = row;
  return {
    machine: putIfAbsent({ table: "local", item: rowToCreate(machineFormsCodec, columns), onConflict: "fail" }),
    auth: putIfAbsent({ table: "local", item: rowToCreate(machineAuthCodec, { version: 1, user_id, machine_id, token_sha256, request_counts: [] }), onConflict: "fail" }),
  };
}

// 版 1 の控えから数えた、分ごとの要求の数。600 秒は最後に受けた時刻から数える
function countsOf(proofs: ReturnType<typeof decodeJtis>, newestMs: number): MachineAuthRow["request_counts"] {
  const counts = new Map<number, number>();
  for (const { atMs } of proofs) {
    const minute = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
    if (isInWindow(minute, newestMs)) counts.set(minute, (counts.get(minute) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a - b).map(([minute_start, count]) => ({ minute_start, count }));
}

type MovingRequest = Pick<SplitCommit, "nowMs" | "set" | "remove" | "next">;

/**
 * 版 1 のマシンを版 2 へ移すときの、マシンの行の更新と、同じ確定で作る分けた行。マシンの行の版を条件にするので、外れれば 1 行も移らない。
 * request は、照合を通った要求の書き込みに重ねるときだけ渡し、分けた行をその要求の後の値で作る。
 * 移す前の proof は 1 行に写し、600 秒の間は一緒に照らす。status_keys は、状態の行そのものから数えるので写さない
 */
function movingOf(machine: Machine, request?: MovingRequest): { readonly update: readonly UpdateAction[]; readonly writes: readonly TransactItem[] } {
  const { user_id, machine_id } = machine;
  const { set, remove, next }: Omit<MovingRequest, "nowMs"> = request ?? { set: {}, remove: [], next: machine };
  const owned = { version: 1, user_id, machine_id };
  const proofs = request === undefined ? decodeJtis(machine.recent_jtis) : recentProofs(machine.recent_jtis, request.nowMs);
  const newestMs = Math.max(request?.nowMs ?? 0, ...proofs.map(({ atMs }) => atMs));
  const beforeUntilMs = proofs.length === 0 ? 0 : newestMs + DPOP_JTI_WINDOW_MS;
  const counts = countsOf(proofs, newestMs);
  // 要求の外で移すときは写し（checked）を置かず、次の要求の照合にマシンの行を読ませる
  const authed = request === undefined ? { request_counts: counts } : { request_counts: countedRequests(counts, request.nowMs), ...checkedOf(1, checkOf({ ...next, split: null }), beforeUntilMs, request.nowMs) };
  const { token_sha256, server_nonce, stored_bytes_by_day, places } = next;
  const seen = pulseOf(next);
  const isDropped = (path: string): boolean => MOVED_COLUMNS.has(path) || remove.includes(path);
  const kept = { ...set, schema_version: 2, ...(places === undefined ? {} : { places: withoutSeenAt(places).places }) };
  const rows = [
    rowToCreate(machineAuthCodec, { ...owned, token_sha256, ...(server_nonce === undefined ? {} : { server_nonce }), ...authed }),
    ...(Object.keys(seen).length === 0 ? [] : [rowToCreate(machinePulseCodec, { ...owned, ...seen })]),
    ...(stored_bytes_by_day === undefined ? [] : [rowToCreate(machineBytesCodec, { ...owned, stored_bytes_by_day })]),
    ...(proofs.length === 0 ? [] : [rowToCreate(machineProofsBeforeCodec, { version: 1, machine_id, recent_jtis: proofs.map(({ jti, atMs }) => encodeJti(jti, atMs)), expire_at: expireAtSeconds(beforeUntilMs) + 1 })]),
  ];
  return {
    update: [
      ...setsOf(Object.fromEntries(Object.entries(kept).filter(([path]) => !isDropped(path)))),
      ...Object.entries(machine).flatMap(([path, value]): UpdateAction[] => (value !== undefined && isDropped(path) ? [{ kind: "remove", path }] : [])),
    ],
    writes: rows.map((row) => overwrite(row)),
  };
}

/** 受けた proof の行。無いか、600 秒を過ぎているときだけ書けるので、並んだ同じ proof は片方しか確定しない。期限の秒は切り捨てなので 1 秒足し、600 秒より前に TTL で消えないようにする */
export const proofWrite = (machine_id: MachineRow["machine_id"], jti: string, nowMs: number): TransactItem => ({
  ...overwrite(rowToCreate(machineProofCodec, { version: 1, machine_id, proof_sha256: sha256Hex(jti), received_ms: nowMs, expire_at: expireAtSeconds(nowMs + DPOP_JTI_WINDOW_MS) + 1 })),
  condition: cond.or(cond.notExists("pk"), cond.le("received_ms", nowMs - DPOP_JTI_WINDOW_MS)),
});

// 照合の行に置く写し。online でないマシンには置かず、次の照合にマシンの行を読ませる
function checkedOf(at_version: number, machine: { readonly state: MachineRow["state"]; readonly fingerprint: string; readonly aliveMs: number }, beforeUntilMs: number, nowMs: number): Pick<MachineAuthRow, "checked"> {
  if (machine.state !== "online") return {};
  return { checked: { at_version, fingerprint: machine.fingerprint, alive_ms: machine.aliveMs, ...(beforeUntilMs > nowMs ? { proofs_before_until_ms: beforeUntilMs } : {}) } };
}

/** 照合を通った要求がいつも書く照合の行。next は、書いた後のマシンの値 */
export function authWrite({ auth, user_id, machine_id }: Pick<SplitCheck, "auth" | "user_id" | "machine_id">, { nowMs, set, next, marks }: Pick<SplitCommit, "nowMs" | "set" | "marks"> & { readonly next: Parameters<typeof checkedOf>[1] }): TransactItem {
  const authSet = { ...pick(set, ["token_sha256", "server_nonce"]), request_counts: countedRequests(auth.request_counts, nowMs), ...checkedOf(auth.version + 1, next, proofsBeforeUntil(auth, nowMs), nowMs) };
  return {
    table: "local",
    op: "update",
    key: machineAuthKey({ user_id, machine_id }),
    update: [...setsOf(authSet), raise],
    condition: cond.and(cond.exists("pk"), cond.eq("version", auth.version), cond.eq("token_sha256.current", auth.token_sha256.current)),
    onConflict: "fail",
    ...(marks === undefined ? {} : { marks }),
  };
}

/** 照合を通った要求 1 つの、マシンへの書き込み */
export type SplitCommit = {
  readonly nowMs: number;
  readonly expectState: MachineRow["state"];
  /** この要求が変える列（分ける前の列の名前）と、書いた後の値 */
  readonly set: Readonly<Record<string, unknown>>;
  readonly remove: readonly string[];
  readonly next: MachineRow;
  /** 行の種類の決まりのほかに変える、変化の印 */
  readonly marks?: readonly MarkChange[];
};

/** 照合を通った要求 1 つの書き込みに重ねて、版 1 のマシンを版 2 へ移す */
export function moveWrites(machine: Machine, commit: SplitCommit): TransactItem[] {
  const { update, writes } = movingOf(machine, commit);
  return [
    { table: "local", op: "update", key: machineKey(machine), update: [...update, raise], condition: wholeCondition(machine, commit.expectState), onConflict: "fail" },
    ...writes,
  ];
}

/** 版 1 のマシンの行を書く条件。読んだ後に、行も token も状態も変わっていない */
export const wholeCondition = (row: MachineRow, expectState: MachineRow["state"]): Condition =>
  cond.and(cond.exists("pk"), cond.eq("version", row.version), cond.eq("state", expectState), cond.eq("token_sha256.current", row.token_sha256.current));

type Changing = Pick<SplitCommit, "set" | "remove" | "next">;

// マシンの行の版 2 に置く列のうち、この要求が変える列と消す列
function changedColumns(machine: MachineRow, { set, remove, next }: Changing) {
  const before: Readonly<Record<string, unknown>> = machine;
  return {
    changed: Object.entries(set).filter(([path, value]) => !MOVED_COLUMNS.has(path) && !(path === "places" ? samePlaces(machine.places, next.places) : sameValue(value, before[path]))),
    removed: remove.filter((path) => before[path] !== undefined),
  };
}

// 様子の行の列のうち、変わったら PC の一覧を読み直すもの。どの回も進む時刻と、時計のずれの揺れは入れない
const shownOf = ({ free_memory_bytes, storage }: Pick<MachineRow, "free_memory_bytes" | "storage">) => ({ free_memory_bytes, storage: storage === undefined ? undefined : { ...storage, measured_at: null } });

// 動いていた置き場のうち、止まったか消えたもの
const stoppedPlaces = (before: MachineRow["places"] = [], after: MachineRow["places"] = []): string[] =>
  before.filter((place) => place.state === "running" && !after.some(({ container_id, state }) => container_id === place.container_id && state === "running")).map(({ container_id }) => container_id);

/** 照合を通った要求が、時刻と照合の値のほかに、フロントか PC の見る値を変えるか。変えなければ、変化の印を進めない */
export function isMachineChanged(machine: MachineRow, commit: Changing): boolean {
  const { changed, removed } = changedColumns(machine, commit);
  return changed.length + removed.length > 0 || !sameValue(shownOf(machine), shownOf(commit.next));
}

/** 様子の行の時刻を、この長さ（ミリ秒）より短い間では進めない。見ている人がいる間の 2 秒ごとのハートビートで、毎回は書かないため */
const SEEN_EVERY_MS = 10_000;
/** 最後のハートビートの時刻を、まだ進めなくてよいか */
export const isSeenRecently = (lastHeartbeatAt: string | undefined, nowMs: number): boolean => lastHeartbeatAt !== undefined && nowMs - Date.parse(lastHeartbeatAt) < SEEN_EVERY_MS;

// 様子の行に、すぐ書く変化があるか。時刻・時計のずれ・空きメモリだけの変化は、時刻を進める回にまとめる
const isPulseDue = (machine: MachineRow, next: MachineRow, nowMs: number): boolean =>
  !isSeenRecently(machine.last_heartbeat_at, nowMs) || !sameValue({ ...shownOf(machine), free_memory_bytes: null }, { ...shownOf(next), free_memory_bytes: null });

/** 報告が前と同じハートビートで、様子の行に書く時刻。ほかの列は変えず、一覧の番号も進めない */
export const seenWrite = (ids: Parameters<typeof machinePulseKey>[0], places: MachineRow["places"], nowMs: number): TransactItem => {
  const { seenAt } = withoutSeenAt(places ?? []);
  return {
    table: "local",
    op: "update",
    key: machinePulseKey(ids),
    update: [...setsOf({ last_heartbeat_at: new Date(nowMs).toISOString(), ...(seenAt === undefined ? {} : { places_seen_at: seenAt }) }), raise],
    condition: cond.exists("pk"),
    onConflict: "fail",
    marks: [],
  };
};

/** 照合の行をいつも書き、様子の行・保存した量の行・マシンの行は、値が変わったときだけ書く */
export function splitWrites(machine: SplitMachine, commit: SplitCommit): TransactItem[] {
  const { next } = commit;
  const { auth, pulse, bytes } = machine.split;
  const { user_id, machine_id } = machine;
  const writes = [authWrite({ auth, user_id, machine_id }, { ...commit, next: checkOf({ ...next, split: null }) })];

  const seen = pulseOf(next);
  if (!sameValue(seen, pick(pulse ?? {}, [...PULSE_COLUMNS, "places_seen_at"])) && isPulseDue(machine, next, commit.nowMs)) {
    const item = overwrite(rowToCreate(machinePulseCodec, { version: (pulse?.version ?? 0) + 1, user_id, machine_id, ...seen }));
    writes.push(sameValue(shownOf(machine), shownOf(next)) ? { ...item, marks: [] } : item);
  }
  const { stored_bytes_by_day } = next;
  if (stored_bytes_by_day !== undefined && !sameValue(stored_bytes_by_day, bytes?.stored_bytes_by_day)) writes.push(overwrite(rowToCreate(machineBytesCodec, { version: (bytes?.version ?? 0) + 1, user_id, machine_id, stored_bytes_by_day })));

  const { changed, removed } = changedColumns(machine, commit);
  if (changed.length + removed.length > 0) {
    writes.push({
      table: "local",
      op: "update",
      key: machineKey(machine),
      update: [
        ...setsOf(Object.fromEntries(changed.map(([path, value]) => [path, path === "places" ? withoutSeenAt(next.places ?? []).places : value]))),
        ...removed.map((path): UpdateAction => ({ kind: "remove", path })),
        raise,
      ],
      condition: cond.and(cond.exists("pk"), cond.eq("version", machine.version), cond.eq("state", commit.expectState)),
      onConflict: "fail",
      marks: [...marksOf("machine", { machine_id }), ...stoppedPlaces(machine.places, next.places).map((container_id) => ({ machine_id, container_id, conversation: "stop" as const }))],
    });
  }
  return writes;
}

const pick = <T extends object, const K extends string>(from: T, columns: readonly K[]): Pick<T, K & keyof T> =>
  Object.fromEntries(Object.entries(from).filter(([column, value]) => value !== undefined && (columns as readonly string[]).includes(column))) as Pick<T, K & keyof T>;
