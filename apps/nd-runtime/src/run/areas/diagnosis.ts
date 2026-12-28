import { type DiagnosisAsk, diagnosisAsksOf, type DiagnosisOutcome, rangeOf, writeDiagnosisOutcome } from "../../diagnosis.ts";
import { readDiagnosedStatus, readShownLines } from "../../diagnosis-reading.ts";
import { failureNameOf } from "../../logs.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** セッションの中の `nd-diagnose` の依頼（docs/nd-factory/runtime-log-reading.md）。ログか状態から、そのセッションに出してよいものだけを書き戻す */
export function createArea({ base: { dir, initial, io, keep, logger, machineId, now, signal }, featureFlags }: RunContext): RunArea {
  /** 最後に受けたトグルの値。起きてから最初のハートビートが通るまでも使えるよう、状態ディレクトリに覚える */
  let isEnabled = initial.self_diagnosis === true;
  keep(() => ({ self_diagnosis: isEnabled }));
  // 出す行の値に混ざっていれば伏せる。状態ディレクトリはホームの下にあるので、先に伏せる
  const hidden = [machineId, new URL(initial.api).host, dir, io.home];

  /** 使ったことをログに残す。書けなければ偽。1 分に 1 回までの間引き（base の log）は通さない */
  const record = (ask: DiagnosisAsk, session_id: string, at: number): boolean => {
    const { command } = ask;
    logger.info("diagnosis_read", { session_id, command, ...(command === "logs" ? rangeOf(ask, at) : {}) });
    return !logger.failed();
  };

  const answer = async (ask: DiagnosisAsk, containerId: string): Promise<DiagnosisOutcome> => {
    if (!isEnabled) return { result: "disabled" };
    // 範囲の終わりは記録より前にし、この依頼の記録を結果に混ぜない
    const at = now();
    if (!record(ask, containerId, at)) return { result: "log_unwritable" };
    try {
      if (ask.command === "status") return { result: "status", status: await readDiagnosedStatus(dir, machineId, containerId) };
      return { result: "logs", page: await readShownLines(dir, rangeOf(ask, at), { containerId, hidden }) };
    } catch (error) {
      return { result: "failed", reason: failureNameOf(error) };
    }
  };

  return {
    answersWhilePaused: true,
    // ハートビートを受けた後に、状態ディレクトリへ残る
    heard: () => {
      isEnabled = featureFlags.isOn("self_diagnosis");
    },
    // 1 回の見回りで 1 つのセッションにつき 1 件だけ。書き戻すまで次の見回りは始まらないので、重ねて処理しない
    readRequests: async (reading, place) => {
      const [ask] = diagnosisAsksOf(reading);
      if (ask !== undefined) await writeDiagnosisOutcome(place, ask.request_id, await answer(ask, reading.container_id), signal);
      return false;
    },
  };
}
