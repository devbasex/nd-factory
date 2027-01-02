import { sameValue } from "@nd-factory/contracts/row-codec";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { LocalDeps } from "../deps.ts";
import { readContainers } from "../consultations.ts";
import { isRestartCancelled, isRestarting, RESTART_CANCELLED } from "../session-restarts.ts";
import { carryMachinesOf, discardCarry } from "../session-carries.ts";
import { cancelMove, isAwaited, openSourceOf } from "../session-moves.ts";
import { closeLinks } from "../relay-links.ts";
import { type Change, changeHandler } from "./changes.ts";
import { type Patch, STATE_MISMATCH, accepted, instruct, isActive, patched, wantedMarks } from "./rows.ts";

// 停止と削除の操作

// force は強制停止（区切りを待たずに止める。session-restarts.md の「止める前の支度と強制」）
export const forced = (force: true | undefined): Pick<Patch, "force"> => (force === true ? { force } : {});

const stop = (row: SessionContainerRow, now: string, force?: true): HandlerOutput => {
  if (row.state === "deleting") return STATE_MISMATCH;
  if (row.state === "moved") return accepted(row);
  // 再起動の途中に停止を押したら、止めるだけにして再開しない。取りやめたことは、止まった後も理由として残す
  const cancelled = isRestarting(row) || isRestartCancelled(row) ? { problem: RESTART_CANCELLED } : {};
  // 止める途中にもう一度押した。前の回答が後から渡っても、再開を求めない（#3834）
  const declined = row.state === "stopping" && !isRestarting(row) ? { resume_declined_at: now } : {};
  // 支度の途中に強制停止を押したら、強制に切り替える（session-restarts.md の「支度の進みと切り替え」）。再起動の途中なら、再開もしない
  if (row.state === "stopping" && force === true && row.force !== true) return instruct(row, { state: "stopping", step: "stop", instruction: "stop", force, ...cancelled, ...declined }, now);
  // 前に送って待っている文と、前の回答だけでは、もう再開しない（#3599・#3834）
  const wanted = wantedMarks(row);
  if (isRestarting(row)) return accepted(row, [patched(row, cancelled, now, ["restart_at", ...wanted])]);
  if (row.state === "stopping") return accepted(row, [patched(row, declined, now, wanted)]);
  // 別の PC で再開する頼みが、移す先のストレージの空くのを待っていれば、取りやめる
  const unwaited = row.problem?.waiting === undefined ? {} : { problem: null };
  if (row.state === "stopped") return accepted(row, wanted.length === 0 && row.problem?.waiting === undefined ? [] : [patched(row, unwaited, now, wanted)]);
  return instruct(row, { state: "stopping", step: "stop", instruction: "stop", ...forced(force) }, now);
};

/** 止める書き込み。もう止めているか消しているセッションには書かない */
export const stopWrites = (row: SessionContainerRow, now: string): readonly TransactItem[] => stop(row, now).writes;

// オフにしたチームの、動いているか準備しているセッションを止める書き込み
export async function stopTeamContainers(ctx: HandlerContext, machineId: string, teamId: string): Promise<readonly TransactItem[]> {
  const rows = (await readContainers(ctx.db, machineId)).filter((row) => row.team_id === teamId && isActive(row));
  return rows.flatMap((row) => stopWrites(row, ctx.clock.iso()));
}

// 確定する指示なら、再開用のコピーの行を一緒に消し、確定した後に置き場の中身を消す（session-move.md の「置き場と消える時」）
export async function discardingCarry(deps: LocalDeps, db: Db, out: HandlerOutput, machineIds: readonly string[], sessionId: string): Promise<HandlerOutput> {
  if (!out.result.ok || out.writes.length === 0) return out;
  const { writes, remove } = await discardCarry(deps.carries, db, machineIds, sessionId);
  return {
    ...out,
    writes: [...out.writes, ...writes],
    afterCommit: async () => {
      await remove();
      await out.afterCommit?.();
    },
  };
}

// 人が確かめた中身（confirmed）だけを渡す。マシンが数え直し、違っていれば消さずに知らせ直す。強制削除でも同じ確かめを通す
const remove: Change = (row, ctx, _machine, item) => {
  // 削除の支度の途中に強制に切り替えるときは、確かめを受けた数のまま強制にする（確かめを 2 回に分けない）
  const switching = row.state === "deleting" && item.force === true && row.force !== true && item.confirmed === undefined;
  const confirmed = switching ? row.confirmed : (item.confirmed ?? null);
  if (row.state === "deleting" && sameValue(row.confirmed, confirmed) && row.force === item.force) return accepted(row);
  return instruct(row, { state: "deleting", step: "delete", instruction: "delete", confirmed, ...forced(item.force) }, ctx.clock.iso());
};

// 停止と削除を確定したら、そのセッションのエディターと手元の Chrome への接続を切る（session-editor.md の「切るとき」）
export const closingLinks = (deps: LocalDeps, out: HandlerOutput, row: SessionContainerRow, ctx: HandlerContext): HandlerOutput =>
  out.result.ok && out.writes.length > 0
    ? {
        ...out,
        afterCommit: async () => {
          await closeLinks({ access: deps.editors, db: ctx.db, nowMs: ctx.clock.epochMs(), log: deps.log }, row.machine_id, (opener) => opener.session_id === row.session_id, "session");
        },
      }
    : out;

// 別の PC へ移す準備の途中なら、停止は取りやめになる。元の PC の行は停止中に戻る
const stopOrCancelMove = (deps: LocalDeps): Change => async (row, ctx, _machine, item) => {
  const now = ctx.clock.iso();
  const cancelled = await cancelMove(ctx.db, row, now);
  return cancelled === null ? closingLinks(deps, stop(row, now, item.force), row, ctx) : accepted(row.moving_to === undefined ? { ...row, state: "moved" } : row, cancelled);
};

// 別の PC へ移す準備の途中は、先に取りやめるまで消さない。移した後の元の PC の行は、移した先が受け取り終えるまで消さない
const removeUnlessMoving = (deps: LocalDeps): Change => async (row, ctx, machine, item) =>
  row.moving_to !== undefined || (await openSourceOf(ctx.db, row)) !== null || (await isAwaited(ctx.db, row)) ? STATE_MISMATCH : await discardingCarry(deps, ctx.db, closingLinks(deps, await remove(row, ctx, machine, item), row, ctx), carryMachinesOf(row), row.session_id);

export const stopHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.stop": changeHandler(stopOrCancelMove(deps)),
  "session_containers.delete": changeHandler(removeUnlessMoving(deps)),
});
