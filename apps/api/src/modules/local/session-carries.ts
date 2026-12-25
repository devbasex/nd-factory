// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 再開用のコピーの置き場への署名と、消す呼び出し（#2257。横断の部品に S3 の呼び出しは無い）
import { DeleteObjectCommand, GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 同上
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 同上
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { sessionCarryGetRequest, SessionCarryPartRequest, sessionCarrySettleRequest } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, PURGE_PENDING, sessionCarryCodec, sessionCarryDeadlineMs, sessionCarryExpireAt, sessionCarryKey, type SessionCarryRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { CARRY_PARTS, type CarryPart } from "@nd-factory/contracts/session-carry";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import type { z } from "zod";
import { makesCarries, readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll } from "../projects/rows.ts";
import { patched, readContainer } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ANY } from "./rows.ts";

// 再開用のコピーの受け渡しと、消す時（docs/nd-factory/session-move.md の「コピーの受け渡し」「置き場と消える時」）。
// 中身は PC が暗号化したもので、ここは大きさ・宛先・時刻だけを扱う。署名した URL はログと操作の記録に出さない

/** 送り先と受け取り先の期限（秒） */
const URL_SECONDS = 600;
/** PC の時計が進んでいてもよい長さ。これより先の時刻のコピーは受けない（置いておく長さが延びる） */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export type CarryStore = {
  /** ちょうど bytes の大きさだけを置ける送り先 */
  uploadTarget(key: string, bytes: number): Promise<{ readonly url: string; readonly fields: Readonly<Record<string, string>> }>;
  downloadUrl(key: string): Promise<string>;
  /** 無いキーを消しても失敗しない */
  remove(key: string): Promise<void>;
};
/** 置き場と、消しそこねたことを残すログ */
export type CarryAccess = { readonly store: CarryStore; readonly log: Logger };

export function createCarryStore(client: S3Client, bucket: string): CarryStore {
  return {
    uploadTarget: async (Key, bytes) => await createPresignedPost(client, { Bucket: bucket, Key, Expires: URL_SECONDS, Conditions: [["content-length-range", bytes, bytes]] }),
    downloadUrl: async (Key) => await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key }), { expiresIn: URL_SECONDS }),
    remove: async (Key) => void (await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }))),
  };
}

type CarryIdent = Pick<SessionCarryRow, "machine_id" | "session_id" | "generation" | "created_at">;

// 作った時刻を入れるので、作り直したコピーは前のコピーに重ならない
const objectKey = (carry: CarryIdent, part: CarryPart): string => `${carry.machine_id}/${carry.session_id}/${carry.generation}-${Date.parse(carry.created_at)}/${part}`;

const readCarry = (db: Db, machineId: string, sessionId: string) => load<SessionCarryRow>(db, sessionCarryCodec, sessionCarryKey({ machine_id: machineId, session_id: sessionId }), "local");

const carriesOf = async (db: Db, machineId: string): Promise<SessionCarryRow[]> => (await loadAll<SessionCarryRow>(db, sessionCarryCodec, `MACHINE#${machineId}`, "CARRY#", "local")).map(({ row }) => row);

const isExpired = (carry: Pick<SessionCarryRow, "created_at">, nowMs: number): boolean => nowMs >= sessionCarryDeadlineMs(carry);

// 後の分は、送っている途中でも置き場に入っていることがあるので、行の大きさによらず両方を消す
async function removeObjects(store: CarryStore, carries: readonly CarryIdent[]): Promise<void> {
  await Promise.all(carries.flatMap((carry) => CARRY_PARTS.map((part) => store.remove(objectKey(carry, part)))));
}

// 行の書き込みが確定した後に呼ぶ。消しそこねても投げない（バケットのライフサイクルが 3 日の後に消す）
async function cleanUp(access: CarryAccess, sessionId: string, work: () => Promise<void>): Promise<void> {
  await work().catch((error: unknown) => access.log.warn("再開用のコピーを置き場から消せない", { session_id: sessionId, error: error instanceof Error ? error.name : "unknown" }));
}

/** 消すコピー。writes を行の書き込みと一緒に確定させた後に、remove で置き場の中身を消す */
export type DiscardedCarry = { readonly writes: readonly TransactItem[]; readonly remove: () => Promise<void> };

const discarded = (access: CarryAccess | undefined, carries: readonly SessionCarryRow[]): DiscardedCarry => ({
  writes: carries.map((carry) => ({ table: "local", op: "delete", key: sessionCarryKey(carry), condition: ANY, onConflict: "fail" })),
  remove: async () => {
    if (access !== undefined) await Promise.all(carries.map((carry) => cleanUp(access, carry.session_id, () => removeObjects(access.store, [carry]))));
  },
});

/** セッションの、machineIds の PC が作ったコピーを消す。どの PC にもコピーが無ければ、何も書かない */
export async function discardCarry(access: CarryAccess | undefined, db: Db, machineIds: readonly string[], sessionId: string): Promise<DiscardedCarry> {
  const carries = (await Promise.all(machineIds.map((machineId) => readCarry(db, machineId, sessionId)))).flatMap((read) => (read === null ? [] : [read.row]));
  return discarded(access, carries);
}

/** machineId の PC が作ったコピーを全部消す。コピーを作らないと決めたときに使う。1 台のセッションの数の上限があるので、1 回のトランザクションに収まる */
export async function discardMachineCarries(access: CarryAccess | undefined, db: Db, machineId: string): Promise<DiscardedCarry> {
  return discarded(access, await carriesOf(db, machineId));
}

/** セッションを削除するときに、コピーを消す PC。移してきて動かしている行なら、まだ受け取り終えていない元の PC のコピーも消す */
export const carryMachinesOf = (row: SessionContainerRow): readonly string[] => [row.machine_id, ...(row.moved_from === undefined || row.moved_to !== undefined ? [] : [row.moved_from])];

// 今の停止のコピーで、期限の前のものか
const isUsable = (carry: SessionCarryRow, source: SessionContainerRow, nowMs: number): boolean => carry.generation === source.generation && !isExpired(carry, nowMs);

/** 一覧に出す、別の PC で再開できるコピー（セッションの ID ごと）。rows は 1 台のマシンの行。停止中のセッションが無いか、フィーチャートグルが Off の間は読まない */
export async function usableCarries(deps: LocalDeps, db: Db, machine: Owned, rows: readonly SessionContainerRow[], nowMs: number): Promise<ReadonlyMap<string, { readonly expires_at: string; readonly recipients: SessionCarryRow["recipients"]; readonly omitted: number }>> {
  const stopped = new Map<string, SessionContainerRow>(rows.filter((row) => row.state === "stopped").map((row) => [row.session_id, row]));
  if (stopped.size === 0 || !(await isMoveOn(deps, machine))) return new Map();
  const carries = await carriesOf(db, machine.machine_id);
  return new Map(
    carries.flatMap((carry) => {
      const source = stopped.get(carry.session_id);
      if (source === undefined || !isUsable(carry, source, nowMs)) return [];
      return [[carry.session_id, { expires_at: new Date(sessionCarryDeadlineMs(carry)).toISOString(), recipients: carry.recipients, omitted: carry.omitted }] as const];
    }),
  );
}

/** 停止中のセッションを target の PC に移すコピー。移せなければ、その理由 */
export async function carryFor(db: Db, source: SessionContainerRow, target: MachineRow, nowMs: number): Promise<SessionCarryRow | "carry_missing" | "carry_not_for_machine"> {
  const carry = (await readCarry(db, source.machine_id, source.session_id))?.row;
  if (carry === undefined || !isUsable(carry, source, nowMs)) return "carry_missing";
  return carry.recipients.includes(target.machine_id) ? carry : "carry_not_for_machine";
}

type Carried = NonNullable<SessionContainerRow["carried"]> & { readonly receiving: boolean };

/** 一覧に出す、移した先の行が受け取ったコピー（セッションの ID ごと）。コピーの行が残っている間は後の分を受け取っている途中で、数もその行のものにする */
export async function carriedCopies(deps: LocalDeps, db: Db, machine: Owned, rows: readonly SessionContainerRow[], nowMs: number): Promise<ReadonlyMap<string, Carried>> {
  const arrived = rows.flatMap(({ session_id, moved_from, moved_to, carried }) => (moved_from === undefined || moved_to !== undefined || carried === undefined ? [] : [{ session_id, moved_from, carried }]));
  if (arrived.length === 0 || !(await isMoveOn(deps, machine))) return new Map();
  return new Map(
    await Promise.all(
      arrived.map(async ({ session_id, moved_from, carried }) => {
        const carry = (await readCarry(db, moved_from, session_id))?.row;
        const receiving = carry?.created_at === carried.created_at && !isExpired(carry, nowMs);
        return [session_id, { created_at: carried.created_at, omitted: receiving ? carry.omitted : carried.omitted, receiving }] as const;
      }),
    ),
  );
}

/** マシンの経路の答え。refused は 404 の理由。afterCommit は、writes と要求の照合が確定した後に呼ぶ */
export type CarryAnswer = { readonly refused: "not_found" | "feature_disabled" } | { readonly body: { readonly result: string } & Readonly<Record<string, unknown>>; readonly writes: readonly TransactItem[]; readonly afterCommit?: () => Promise<void> };
const NOT_FOUND: CarryAnswer = { refused: "not_found" };
const answer = (body: { readonly result: string } & Readonly<Record<string, unknown>>, writes: readonly TransactItem[] = [], afterCommit?: () => Promise<void>): CarryAnswer => ({ body, writes, ...(afterCommit === undefined ? {} : { afterCommit }) });

type Owned = Pick<MachineRow, "machine_id" | "user_id" | "session_carry">;
type Part = { readonly state: "missing" } | { readonly state: "closed" } | { readonly state: "placed" } | { readonly state: "open"; readonly container: SessionContainerRow; readonly before: Awaited<ReturnType<typeof readCarry>> };

// 元の PC が、この分を置いてよいか。コピーを作らないと決めた PC は、どの分も置けない。最初の分は、停止中で指示の無いセッションの、今の世代のものだけ。後の分は、最初の分を置き終えた同じコピーのものだけ
// （移した後も、元の PC は後の分を送り続ける）。placed は、もう置き終えた分
async function partState(db: Db, machine: Owned, request: SessionCarryPartRequest, nowMs: number): Promise<Part> {
  const container = await readContainer(db, machine.machine_id, request.session_id);
  if (container === null) return { state: "missing" };
  if (!makesCarries(machine)) return { state: "closed" };
  const before = await readCarry(db, machine.machine_id, request.session_id);
  const isSame = before?.row.created_at === request.created_at && before.row.generation === request.generation;
  if (isExpired(request, nowMs) || Date.parse(request.created_at) > nowMs + CLOCK_SKEW_MS) return { state: "closed" };
  if (request.part === "rest") {
    if (!isSame) return { state: "closed" };
    return before.row.rest_bytes === null ? { state: "open", container, before } : { state: "placed" };
  }
  if (isSame) return { state: "placed" };
  const others = new Set<string>((await readOwnerMachines(db, machine.user_id as Id<"usr">)).map((m) => m.machine_id).filter((id) => id !== machine.machine_id));
  if (request.recipients.some((id) => !others.has(id))) return { state: "missing" };
  const isStopped = container.state === "stopped" && container.instruction === null && container.moving_to === undefined && container.generation === request.generation;
  const isNewer = before === null || Date.parse(request.created_at) > Date.parse(before.row.created_at);
  return isStopped && isNewer ? { state: "open", container, before } : { state: "closed" };
}

/** 持ち主に、別の PC での再開（フィーチャートグル session_move）が On か */
export const isMoveOn = async (deps: LocalDeps, machine: Pick<MachineRow, "user_id">): Promise<boolean> => (await deps.flags?.isOn("session_move", machine.user_id)) === true;

const identOf = (machine: Owned, { session_id, generation, created_at }: SessionCarryPartRequest): CarryIdent => ({ machine_id: machine.machine_id, session_id, generation, created_at });

const expiresAt = (nowMs: number): string => new Date(nowMs + URL_SECONDS * 1000).toISOString();

/** 送り先を渡す（session_carries/create）。フィーチャートグルが Off の間は渡さないので、コピーは作られない */
export async function createCarry(deps: LocalDeps, db: Db, machine: Owned, request: SessionCarryPartRequest, nowMs: number): Promise<CarryAnswer> {
  if (deps.carries === undefined || !(await isMoveOn(deps, machine))) return { refused: "feature_disabled" };
  const { state } = await partState(db, machine, request, nowMs);
  if (state === "missing") return NOT_FOUND;
  if (state !== "open") return answer({ result: "closed" });
  const { url, fields } = await deps.carries.store.uploadTarget(objectKey(identOf(machine, request), request.part), request.bytes);
  return answer({ result: "ready", url, fields: Object.entries(fields).map(([name, value]) => ({ name, value })), expires_at: expiresAt(nowMs) });
}

/**
 * 置き終えたことを受ける（session_carries/complete）。最初の分で行を作るか前のコピーと置き換え、前のコピーはその後に消す。受けないときは、置いた分を消す。
 * コンテナの行の版も進める。並んだ再開・移す指示・動いた知らせは、読み直してから書くことになり、古いコピーを残さない
 */
export async function completeCarry(deps: LocalDeps, db: Db, machine: Owned, request: SessionCarryPartRequest, nowMs: number): Promise<CarryAnswer> {
  const { carries } = deps;
  if (carries === undefined) return { refused: "feature_disabled" };
  const ident = identOf(machine, request);
  const drop = () => cleanUp(carries, request.session_id, () => carries.store.remove(objectKey(ident, request.part)));
  if (!(await isMoveOn(deps, machine))) {
    await drop();
    return { refused: "feature_disabled" };
  }
  const part = await partState(db, machine, request, nowMs);
  if (part.state === "missing") {
    await drop();
    return NOT_FOUND;
  }
  if (part.state === "placed") return answer({ result: "recorded" });
  if (part.state === "closed") return answer({ result: "closed" }, [], drop);
  const { container, before } = part;
  const touched = patched(container, {}, container.updated_at);
  if (request.part === "rest") {
    if (before === null) throw new Error("後の分を足すコピーの行が無い");
    const next = { ...before.row, rest_bytes: request.bytes, omitted: before.row.omitted + request.omitted };
    return answer({ result: "recorded" }, [replaceRead({ table: "local", codec: sessionCarryCodec, read: before, next, onConflict: "fail" }), touched]);
  }
  const row = { ...ident, first_bytes: request.bytes, rest_bytes: null, omitted: request.omitted, recipients: request.recipients, purge_pending: PURGE_PENDING as typeof PURGE_PENDING, expire_at: sessionCarryExpireAt(request) };
  const write =
    before === null
      ? putIfAbsent({ table: "local", item: rowToCreate(sessionCarryCodec, { ...row, version: 1 }), onConflict: "fail" })
      : replaceRead({ table: "local", codec: sessionCarryCodec, read: before, next: { ...before.row, ...row }, onConflict: "fail" });
  return answer({ result: "recorded" }, [write, touched], before === null ? undefined : () => cleanUp(carries, request.session_id, () => removeObjects(carries.store, [before.row])));
}

type Asked = z.infer<typeof sessionCarrySettleRequest>;

// 移す先の PC が受け取る、元の PC の行。このマシンに行が無ければ undefined、移す先でないか、もう別の PC へ移したか、取りやめていれば null
async function sourceOf(db: Db, machine: Owned, request: Asked): Promise<SessionContainerRow | null | undefined> {
  const row = await readContainer(db, machine.machine_id, request.session_id);
  if (row === null) return undefined;
  if (row.generation !== request.generation || row.moved_from === undefined || row.moved_to !== undefined) return null;
  const source = await readContainer(db, row.moved_from, row.session_id);
  return source?.moving_to === row.machine_id || source?.moved_to === row.machine_id ? source : null;
}

/** 受け取り先を渡す（session_carries/get）。始めた移しを終えられるように、フィーチャートグルは見ない（Off の間はコピーが作られない） */
export async function getCarry(deps: LocalDeps, db: Db, machine: Owned, request: z.infer<typeof sessionCarryGetRequest>, nowMs: number): Promise<CarryAnswer> {
  const source = await sourceOf(db, machine, request);
  if (source === undefined) return NOT_FOUND;
  const carry = source === null ? undefined : (await readCarry(db, source.machine_id, request.session_id))?.row;
  if (deps.carries === undefined || carry === undefined || isExpired(carry, nowMs) || !carry.recipients.includes(machine.machine_id)) return answer({ result: "closed" });
  const bytes = request.part === "first" ? carry.first_bytes : carry.rest_bytes;
  if (bytes === null) return answer({ result: "waiting" });
  const url = await deps.carries.store.downloadUrl(objectKey(carry, request.part));
  return answer({ result: "ready", url, bytes, machine_id: carry.machine_id, generation: carry.generation, created_at: carry.created_at, expires_at: expiresAt(nowMs) });
}

/**
 * 後の分まで受け取り終えた（session_carries/settle）。元の PC の行に受け取り終えた印を、移した先の行に外した数を残し、コピーの行と置き場の中身を消す。
 * もう消えていれば、送り直しとして settled を返す。PC は、後の分を戻し終えてからだけ知らせるので、期限か切り替えで先に消えていたときも、印は付ける。
 * 起こしてよいか（claim）が通る前は、取りやめか失敗の後にもう一度移せるように、消さない
 */
export async function settleCarry(deps: LocalDeps, db: Db, machine: Owned, request: Asked): Promise<CarryAnswer> {
  const source = await sourceOf(db, machine, request);
  if (source === undefined) return NOT_FOUND;
  if (source?.moved_to !== machine.machine_id) return answer({ result: "closed" });
  const carry = (await readCarry(db, source.machine_id, request.session_id))?.row;
  if (carry?.rest_bytes === null) return answer({ result: "closed" });
  const { writes, remove } = await discardCarry(deps.carries, db, [source.machine_id], request.session_id);
  const container = carry === undefined ? null : await readContainer(db, machine.machine_id, request.session_id);
  const kept = carry === undefined || container === null ? [] : [patched(container, { carried: { created_at: carry.created_at, omitted: carry.omitted } }, container.updated_at)];
  const marked = source.carry_settled === true ? [] : [patched(source, { carry_settled: true }, source.updated_at)];
  return answer({ result: "settled" }, [...writes, ...kept, ...marked], remove);
}

// ---- 定期ジョブ ----

/** 登録を解除した PC が作ったコピーを、置き場から消す。行は、呼び手がこの後にマシンの区切りごと消す。消せなければ投げ、次の回が続ける */
export async function removeMachineCarries(store: CarryStore, db: Db, machineId: string): Promise<void> {
  await removeObjects(store, await carriesOf(db, machineId));
}

/** 期限（72 時間）の過ぎたコピーを消す。pending は索引 purge-pending の行。置き場の中身を先に消すので、途中で止まっても行が残り、次の回が続ける */
export async function purgeExpiredCarries({ store, log }: CarryAccess, db: Db, pending: readonly StoredRow[], nowMs: number, outOfTime: () => boolean): Promise<void> {
  let removed = 0;
  const failures = new Set<string>();
  for (const entry of pending) {
    if (outOfTime()) break;
    try {
      const read = await load<SessionCarryRow>(db, sessionCarryCodec, { pk: String(entry["pk"]), sk: String(entry["sk"]) }, "local");
      if (read === null || !isExpired(read.row, nowMs)) continue;
      await removeObjects(store, [read.row]);
      // 並んで作り直したコピーの行は消さない
      if ((await writeAtomically(db, [deleteIfVersion({ table: "local", key: sessionCarryKey(read.row), expect: read.stored, onConflict: "fail" })])).ok) removed += 1;
    } catch (error) {
      failures.add(error instanceof Error ? error.name : "unknown");
    }
  }
  if (failures.size > 0) log.warn("期限の過ぎた再開用のコピーを消せない", { failures: [...failures].slice(0, 5) });
  log.info("期限の過ぎた再開用のコピーを消した", { pulled: pending.length, removed });
}
