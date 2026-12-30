import type { DetachWanted } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { type DetachChange, detachChangesCodec, detachChangesKey, type DetachChangesRow, type MachineDetach } from "@nd-factory/contracts/rows/local/machine-detaches";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { load } from "../projects/rows.ts";
import { supportsFeature } from "./features.ts";
import type { MachineListRow } from "./limits.ts";
import { ANY } from "./machine-form.ts";

// つながっている PC の切り離しの進み（マシンの行の detach）と、変更の一覧と答えの行の読み方（docs/nd-factory/detail/pc-stops.md の「つながっている PC の切り離しの受け渡し」）。
// 操作と PC からの知らせは machine-detaches.ts

/** 一覧の行。違う切り離しのものは無いものとして扱う */
export async function loadDetachChanges(db: Db, machine: Pick<MachineRow, "machine_id" | "detach">) {
  const read = await load<DetachChangesRow>(db, detachChangesCodec, detachChangesKey(machine), "local");
  return { read, current: read !== null && read.row.detach_id === machine.detach?.detach_id ? read.row : null };
}

/** 一覧の行を消す書き込み。無くても通る */
export const dropDetachChanges = (machine_id: string): TransactItem => ({ table: "local", op: "delete", key: detachChangesKey({ machine_id: machine_id as DetachChangesRow["machine_id"] }), condition: ANY, onConflict: "fail" });

const hasList = ({ phase }: MachineDetach): boolean => phase !== "stopping" && phase !== "failed";

/** 切り離しているマシンごとの、最後に届いた一覧の行 */
export async function readDetachChanges(db: Db, machines: readonly MachineRow[]): Promise<ReadonlyMap<string, DetachChangesRow>> {
  const listed = machines.filter(({ detach }) => detach !== undefined && hasList(detach));
  const rows = await Promise.all(listed.map(async (machine) => (await loadDetachChanges(db, machine)).current));
  return new Map(rows.flatMap((row) => (row === null ? [] : [[row.machine_id, row] as const])));
}

/** machines.list の detach。委任に見せないセッションの分は除く */
export function detachView(row: MachineRow, changes: readonly DetachChange[] | null, hidden: ReadonlySet<string> = new Set()): MachineListRow["detach"] {
  const supported = supportsFeature(row, "machine_detach");
  if (row.detach === undefined) return { supported, progress: null };
  const { removal_kind: _kind, ...progress } = row.detach;
  return { supported, progress: { ...progress, changes: changes === null ? null : changes.filter(({ session_id }) => !hidden.has(session_id)) } };
}

/** PC に行わせることが待っていれば、それを残した時刻 */
export const awaitedDetachAt = (detach: MachineDetach | undefined): string | undefined => (detach?.phase === "stopping" || detach?.phase === "answered" ? detach.at : undefined);

/**
 * 取りやめたか。休ませた印が消えたか戻している途中になったら、PC で戻した。まだ印の無い間は、これから止める所なので続ける。
 * 切り離しを知らせない版に戻った PC も、受けられないので取りやめる
 */
export const isDetachOver = (row: Pick<MachineRow, "stop">, stop: { readonly phase: string } | undefined, isSupported: boolean): boolean =>
  !isSupported || (row.stop !== undefined && row.stop.mark.phase !== "starting" && (stop === undefined || stop.phase === "starting"));

/** ハートビートの応答で渡す指示。取りやめて始め直したものに当てないよう、答えは同じ切り離しのものだけを載せる */
export async function detachWantedFor(db: Db, machine: MachineRow): Promise<DetachWanted | null> {
  const { detach } = machine;
  if (detach === undefined || detach.phase === "failed") return null;
  const isAnswered = detach.phase === "answered" || detach.phase === "saving";
  return { detach_id: detach.detach_id, answers: isAnswered ? ((await loadDetachChanges(db, machine)).current?.answers ?? null) : null };
}
