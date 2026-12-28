import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { hasUnsavedWork, type StopLeft, stopLeft, type UnsavedWork, unsavedWork } from "@nd-factory/contracts/rows/local";
import { exitCodeOf, interruptScript, isUp, sessionNames, stepsOut, stopScript } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { InstructionQueue, Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { Pauses } from "./pause.ts";

// セッションを止める（docs/nd-factory/detail/session-restarts.md の「止める前の支度と強制」）

// 止める手順が、支度で済まなかったもの（push できなかったブランチ・区切れなかった実行）を出す行の頭（session.sh の stop）
const LEFT_PREFIX = "left: ";
export const UNCOUNTED: UnsavedWork = { changes: 0, commits: 0, stashes: 0, unknown: true };

/** 止める手順の出力の「left: <JSON>」の行（支度で済まなかったもの）。無いか読めなければ null */
const leftOf = (stdout: string): StopLeft | null => {
  const line = stdout.split("\n").find((l) => l.startsWith(LEFT_PREFIX));
  if (line === undefined) return null;
  try {
    const left = stopLeft.safeParse(JSON.parse(line.slice(LEFT_PREFIX.length)));
    return left.success ? left.data : null;
  } catch {
    return null;
  }
};

/** 止める手順 */
export function createStops(deps: ManagerDeps, { run, operate, mustOperate, inspectContainer }: SessionHost, { superseded }: InstructionQueue, { replaceScript }: ContainerFiles, { thaw }: Pauses) {
  const { machineId } = deps;
  // 支度をしている止める手順の、指示の世代とコンテナ。新しい世代の指示（取りやめか強制への切り替え）が来たら、打ち切りの印を置く
  const preparing = new Map<string, { readonly generation: number; readonly container: string }>();

  /**
   * 止める。動いていたコンテナを止める前の支度で済まなかったものを返す（強制と、動いていなかったときは null）。`step` を渡すと、支度の段階を知らせる。
   * 支度の間に新しい世代の指示（取りやめか強制への切り替え）が来たら、手順に打ち切りの印を置き、コンテナを止めずに新しい指示に任せる。
   * 一時停止中なら先に戻す。戻せなければ、強制でも止めず、証明の入れ替えもやめずに投げる
   */
  const halt = async (i: SessionInstruction, step?: Step): Promise<StopLeft | null> => {
    await thaw(i.session_id);
    deps.forgetCloudTokens(i.session_id);
    await deps.holdMissionToken?.(i.session_id);
    await deps.holdConnectorProof?.(i.session_id);
    const names = sessionNames(i.session_id, machineId);
    const found = await inspectContainer(names.container, i.session_id);
    let left: StopLeft | null = null;
    if (found?.running === true) {
      // 動き続けているコンテナの手順は、始めたときの版のままである。入れ替えられなければ、その版で区切る
      await replaceScript(i.session_id);
      superseded(i);
      preparing.set(i.session_id, { generation: i.generation, container: names.container });
      // 強制なら、区切りを待たずに、会話の ID と止めた実行の番号だけを残す
      const stopping = stopScript(names.container, i.repository, i.force === true);
      const ended = await run(stopping.args, stopping.timeoutMs, undefined, step === undefined ? undefined : stepsOut(step)).finally(() => {
        if (preparing.get(i.session_id)?.generation === i.generation) preparing.delete(i.session_id);
      });
      superseded(i);
      // 区切れなくても止める。続きは NDF と Claude Code の記録から始まる
      if (ended.code !== 0) deps.onProblem("session_stop_not_clean", { session_id: i.session_id, ...exitCodeOf(ended) });
      left = leftOf(ended.stdout);
    }
    if (isUp(await inspectContainer(names.sidecar, i.session_id))) await mustOperate("stop_failed", { name: "session_part_stop", session_id: i.session_id, part: "sidecar" });
    if (isUp(found)) await mustOperate("stop_failed", { name: "session_part_stop", session_id: i.session_id, part: "session" });
    return left;
  };

  const stop = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("stop");
    const left = await halt(i, step);
    const container = await inspectContainer(sessionNames(i.session_id, machineId).container, i.session_id);
    // 一覧で、作業の残るセッションを見分ける。数えられなくても止まっているので、失敗にしない
    const unsaved = container === null ? null : await countUnsaved(i.session_id).catch(() => UNCOUNTED);
    const leftover = left === null || (left.unpushed.length === 0 && left.runs.length === 0 && left.sub_runs === undefined && left.queue === undefined && left.handoff_missed === undefined && left.handoff_skipped === undefined) ? {} : { left };
    return { session_id: i.session_id, generation: i.generation, kind: "stopped", ...(unsaved === null || !hasUnsavedWork(unsaved) ? {} : { unsaved }), ...leftover };
  };

  /** 削除で失われるものを、ボリュームを読むだけの一時のコンテナで数える。数えられなければ unknown */
  const countUnsaved = async (sessionId: string): Promise<UnsavedWork> => {
    const result = await operate({ name: "one_off_run", task: { kind: "unsaved_work", session_id: sessionId } });
    try {
      if (result.code === 0) return unsavedWork.parse(JSON.parse(result.stdout));
    } catch {
      // 下で unknown にする
    }
    return UNCOUNTED;
  };

  /** 前の世代の止める手順が支度をしていれば、打ち切りの印を置く。置けなければ、支度が終わるのを待ってから新しい指示に進む */
  const interrupt = (i: SessionInstruction): void => {
    const prep = preparing.get(i.session_id);
    if (prep !== undefined && prep.generation < i.generation) void run(interruptScript(prep.container)).catch(() => undefined);
  };

  return { halt, stop, countUnsaved, interrupt };
}
export type Stops = ReturnType<typeof createStops>;
