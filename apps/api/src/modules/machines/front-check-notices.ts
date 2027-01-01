import { isContainerActive, isMachineOnline, type MachineRow, machineKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { machineMarkCodec, machineMarkKey } from "@nd-factory/contracts/rows/local/change-marks";
import { type FrontCandidate, type FrontNotice, type FrontNoticeKind, frontNoticeKind, frontWatchCodec, frontWatchKey, type FrontWatchRow } from "@nd-factory/contracts/rows/local/front-watches";
import { machineFormsCodec, machinePulseKey } from "@nd-factory/contracts/rows/local/machine-parts";
import { noticeCodec, noticeExpireAt } from "@nd-factory/contracts/rows/notices";
import { createClock } from "@nd-factory/core/clock";
import { cond, type MarkChange, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey, StoredRow } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { type Loaded, parsed } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import { isResting } from "./machine-stops.ts";

// 持ち主への知らせ（docs/nd-factory/detail/decisions.md の「持ち主への知らせ」）。通知の行と、見張りの行に残す知らせた印を組む。
// 送るのは、通知の行ができたことで起きる関数（notices/deliver.ts）。直らない食い違いは、照らす段（front-check-steps.ts）が noticeMismatches に渡す

/** 最後のハートビートからこの長さ（ミリ秒）を超えたら、持ち主に知らせる */
const SILENT_AFTER_MS = 60 * 60_000;
/** PC から連絡があるのに、この長さ（ミリ秒）を超えて照らせていなければ、運用のログに誤りを残す */
const UNCHECKED_AFTER_MS = 30 * 60_000;

/** 古い nd ランタイムの状態がこの長さ（ミリ秒）続いたら、持ち主に更新を知らせる */
const OUTDATED_AFTER_MS = 24 * 60 * 60_000;

const isoOf = (ms: number): string => new Date(ms).toISOString();
const kindOf = (target: string): FrontNoticeKind => frontNoticeKind.safeParse(target).data ?? "other";

/** 通知 1 通の書き込み。同じ種類は 1 つにまとめる */
function noticeWrite({ user_id, machine_id, name }: Pick<MachineRow, "user_id" | "machine_id" | "name">, kinds: readonly FrontNoticeKind[], nowMs: number): TransactItem {
  const occurred_at = isoOf(nowMs);
  const front = { machine_name: name, kinds: [...new Set(kinds)] };
  const item = rowToCreate(noticeCodec, { version: 1, notice_id: newId("ntc", createClock(() => nowMs)), user_id, kind: "front", target_id: machine_id, front, occurred_at, deliveries: {}, expire_at: noticeExpireAt({ occurred_at }) });
  return putIfAbsent({ table: "notices", item, onConflict: "fail" });
}

/**
 * 同じ回に見つかった 1 台の PC の食い違いを、持ち主への 1 通にまとめる。知らせたことのあるものは、続いている間は知らせない。
 * candidates は知らせた印を付けた候補で、writes と同じトランザクションで見張りの行に書く。一致して候補が消えれば、再び起きたときにまた知らせる。
 * isOutdated は、nd ランタイムの更新も知らせる回か。端末では同じ PC の知らせが 1 つに置き換わるので、別の通知にせず同じ 1 通に入れる。
 * トグル front_check は、呼ぶ側が確かめる
 */
export function noticeMismatches(machine: Pick<MachineRow, "user_id" | "machine_id" | "name">, due: readonly FrontCandidate[], nowMs: number, isOutdated = false): { readonly candidates: readonly FrontCandidate[]; readonly writes: readonly TransactItem[] } {
  const fresh = due.filter(({ noticed_at }) => noticed_at === undefined);
  const kinds: readonly FrontNoticeKind[] = [...(isOutdated ? (["outdated"] as const) : []), ...fresh.map(({ target }) => kindOf(target))];
  return {
    candidates: due.map((candidate) => ({ noticed_at: isoOf(nowMs), ...candidate })),
    writes: kinds.length === 0 ? [] : [noticeWrite(machine, kinds, nowMs)],
  };
}

/** 古い nd ランタイムの控えの次の値と、この回に更新を知らせるか。PC がつながらない間も、続いているものとして数える */
export function outdatedStep(before: FrontWatchRow["outdated"], isOutdated: boolean, nowMs: number): { readonly outdated: FrontWatchRow["outdated"]; readonly isNoticed: boolean } {
  if (!isOutdated) return { outdated: undefined, isNoticed: false };
  const outdated = before ?? { since: isoOf(nowMs) };
  const isNoticed = outdated.noticed_at === undefined && nowMs - Date.parse(outdated.since) >= OUTDATED_AFTER_MS;
  return { outdated: isNoticed ? { ...outdated, noticed_at: isoOf(nowMs) } : outdated, isNoticed };
}

/** セッションの欄に出す知らせ。出すものが無ければ undefined。PC の途絶え（つながらない間だけ）と nd ランタイムの更新は、動いているはずのセッションに出す */
export function frontNoticesOf(watch: FrontWatchRow | null, { last_heartbeat_at }: Pick<MachineRow, "last_heartbeat_at">, session: Pick<SessionContainerRow, "session_id" | "state" | "step">): FrontNotice[] | undefined {
  const offline = watch?.offline_noticed;
  const noticed = new Map<FrontNoticeKind, string>();
  if (offline !== undefined && offline.since === last_heartbeat_at && isContainerActive(session)) noticed.set("offline", offline.at);
  const updateNoticedAt = watch?.outdated?.noticed_at;
  if (updateNoticedAt !== undefined && isContainerActive(session)) noticed.set("outdated", updateNoticedAt);
  for (const { session_id, target, noticed_at } of watch?.candidates ?? []) {
    if (session_id === session.session_id && noticed_at !== undefined) noticed.set(kindOf(target), noticed_at);
  }
  return noticed.size === 0 ? undefined : [...noticed].map(([kind, noticed_at]) => ({ kind, noticed_at }));
}

/** 知らせが増えるか消えたときに、開いているフロントがセッションの一覧を読み直すための印。変わらなければ空 */
export function frontNoticeMarks(before: FrontWatchRow | null, after: Pick<FrontWatchRow, "machine_id" | "candidates" | "offline_noticed" | "outdated"> | null, machineId: string): readonly MarkChange[] {
  const shownOf = (row: Pick<FrontWatchRow, "candidates" | "offline_noticed" | "outdated"> | null): string =>
    JSON.stringify([row?.offline_noticed?.since, row?.outdated?.noticed_at, ...(row?.candidates ?? []).flatMap(({ session_id, target, noticed_at }) => (noticed_at === undefined ? [] : [[session_id, target, noticed_at]]))]);
  return shownOf(before) === shownOf(after) ? [] : [{ machine_id: machineId, machine: ["containers"] }];
}

type WatchDeps = { readonly db: Db; readonly clock: { readonly epochMs: () => number }; readonly log: Logger; readonly flags: Pick<FeatureFlags, "isOn"> };
type Watched = { readonly user_id: Id<"usr">; readonly machine_id: Id<"mch"> };

// 10 分ごとに読むので、単位が半分の結果整合で読む。古い値を読んでも、書き込みの条件が外れて次の回になる
async function readLocal<L>(db: Db, codec: Parameters<typeof parsed<L>>[0], key: RowKey): Promise<Loaded<L> | null> {
  const raw = await db.get("local", key, false);
  return raw === null ? null : parsed(codec, raw);
}

// 1 時間の読み取りの上限に収めるため、マシンの行だけを読む。分けた行は読まない
const readMachineRow = async (db: Db, ids: Watched) => (await readLocal(db, machineFormsCodec, machineKey(ids)))?.row ?? null;
type MachineRowOnly = NonNullable<Awaited<ReturnType<typeof readMachineRow>>>;

/** 持ち主が休ませたか、止めたか。スリープと PC の終了は、持ち主が気付かないまま依頼を止めうるので含めない */
const isStoppedByOwner = (machine: MachineRowOnly): boolean => isResting(machine) || machine.offline_reason === "user_stopped";

/** 途絶えを 1 回だけ知らせる。知らせたか */
async function noticeSilent({ db, log, flags }: WatchDeps, ids: Watched, since: string, nowMs: number): Promise<boolean> {
  const read = await readLocal(db, frontWatchCodec, frontWatchKey(ids));
  // 待っている依頼も食い違いも無くなったか、同じ途絶えを知らせてある
  if (read === null || read.row.purge_pending === undefined || read.row.offline_noticed?.since === since) return false;
  if (!(await flags.isOn("front_check", ids.user_id))) return false;
  const machine = await readMachineRow(db, ids);
  if (machine === null || machine.state !== "online" || isStoppedByOwner(machine)) return false;
  const next: FrontWatchRow = { ...read.row, offline_noticed: { since, at: isoOf(nowMs) } };
  const outcome = await writeAtomically(
    db,
    [
      { ...replaceRead({ table: "local", codec: frontWatchCodec, read, next, onConflict: "fail" }), marks: frontNoticeMarks(read.row, next, ids.machine_id) },
      // 読んだ後に休ませる操作を受けたか、つながっていれば、知らせない。様子の行が無い、分ける前の形のマシンは、マシンの行の版で分かる
      { table: "local", op: "check", key: machineKey(machine), condition: cond.eq("version", machine.version), onConflict: "fail" },
      { table: "local", op: "check", key: machinePulseKey(ids), condition: cond.or(cond.notExists("pk"), cond.eq("last_heartbeat_at", since)), onConflict: "fail" },
      noticeWrite(machine, ["offline"], nowMs),
    ],
    log,
  );
  return outcome.ok;
}

/** 連絡のある PC を、長く照らせていないか。つながり直したばかりの PC は、つながってから数える */
async function isUnchecked({ db, flags }: WatchDeps, ids: Watched, checkedAt: string | undefined, nowMs: number): Promise<boolean> {
  const isLate = (from: string | undefined): boolean => from === undefined || nowMs - Date.parse(from) > UNCHECKED_AFTER_MS;
  if (!isLate(checkedAt) || !(await flags.isOn("front_check", ids.user_id))) return false;
  const machine = await readMachineRow(db, ids);
  return machine !== null && machine.state === "online" && isLate(machine.disconnections?.at(-1)?.to ?? machine.created_at);
}

/** 定期ジョブの 1 回。索引から引いた見張りの行の PC について、途絶えを持ち主に知らせ、照らせていない PC を運用のログに残す */
export async function noticeSilentFronts(deps: WatchDeps, watched: readonly StoredRow[], outOfTime: () => boolean): Promise<void> {
  const nowMs = deps.clock.epochMs();
  let noticed = 0;
  for (const entry of watched) {
    if (outOfTime()) break;
    const ids: Watched = { user_id: String(entry["user_id"]) as Id<"usr">, machine_id: String(entry["machine_id"]) as Id<"mch"> };
    try {
      const mark = (await readLocal(deps.db, machineMarkCodec, machineMarkKey(ids)))?.row;
      const last = mark?.last_heartbeat_at;
      if (last === undefined) continue;
      if (nowMs - Date.parse(last) > SILENT_AFTER_MS) {
        if (await noticeSilent(deps, ids, last, nowMs)) noticed += 1;
      } else if (isMachineOnline(last, nowMs) && (await isUnchecked(deps, ids, mark?.front_checked_at, nowMs))) {
        deps.log.error("連絡のある PC の、フロントとの食い違いを 30 分照らせていない", { machine_id: ids.machine_id });
      }
    } catch (error) {
      // 1 台の失敗で、ほかの PC の見張りを止めない
      deps.log.error("つながらない PC の見張りに失敗した", { machine_id: ids.machine_id, error: errorNameOf(error) });
    }
  }
  deps.log.info("つながらない PC を持ち主に知らせた", { watched: watched.length, noticed });
}
