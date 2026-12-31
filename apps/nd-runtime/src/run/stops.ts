import type { HeartbeatRequest, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { join } from "node:path";
import type { CommandRunner } from "../command.ts";
import { APPLY_PENDING_FILE } from "../install.ts";
import { createInterruptions } from "../interruptions.ts";
import { createStopOrders, type StopMark } from "../pc-stops.ts";
import { UPDATE_FILE } from "../runtime-update.ts";
import type { RunArea } from "./area.ts";
import { exists, type RunBase } from "./base.ts";

// PC を休ませる・終了する・戻す指示と、操作せずに止まったセッションの再開（pc-stop.md）

/** OS の終了で SIGTERM を受けてから、セッションを止めるのに使う長さ。SIGKILL まで（launchd は 20 秒、systemd は 90 秒の既定）の 3 秒前 */
const osEndMs = (platform: NodeJS.Platform): number => (platform === "darwin" ? 17_000 : 87_000);

/** 休ませた印の写しと、止める途中の進みと、受けた指示の ID */
export type StopFacts = Pick<HeartbeatRequest, "stop" | "stop_progress" | "stop_taken">;

export type Stops = ReturnType<typeof createStops>;

export type StopsDeps = {
  /** 予備タンクの判定を通さない `docker` */
  readonly rawDocker: CommandRunner;
  readonly docker: CommandRunner;
  readonly collectorName: string;
  readonly reserveReady: () => boolean;
  /** 止まったセッションの作業場所を確かめ終えた */
  readonly onChecked: () => void;
};

export function createStops({ dir, io, log, logger, machineId, now, signal, sleep, waker }: RunBase, { rawDocker, docker, collectorName, reserveReady, onChecked }: StopsDeps) {
  /** 休ませた印か、止める途中の進みが変わって、まだサーバーに知らせていない（pc-stop.md） */
  let stopDue = false;
  /** フロントからの終了で止め終え、サーバーも受けた */
  let hasQuit = false;
  const stopChanged = (): void => {
    stopDue = true;
    waker.wake();
  };
  const signalled: CommandRunner = async (args, opts) => await rawDocker(args, { ...opts, ...(signal === undefined ? {} : { signal }) });
  const stopOrders = createStopOrders(
    {
      dir,
      machineId,
      collectorName,
      docker: signalled,
      reserveReady: async () => reserveReady(),
      // 端末へ出す文は、常駐では出さない。フロントは印と進みから文を作る
      out: () => undefined,
      now,
      wait: async (ms) => await sleep(ms),
      ...(signal === undefined ? {} : { signal }),
    },
    stopChanged,
    (kind) => log("pc_stop_failed", { kind }),
    () => {
      hasQuit = true;
      waker.wake();
    },
  );
  void stopOrders.recover();
  /** 操作せずに止まったセッションの見分けと再開（pc-stop.md の「操作せずに止まるとき」） */
  const interruptions = createInterruptions({
    dir,
    machineId,
    docker,
    stop: { machineId, docker: rawDocker, out: () => undefined, now, wait: async (ms) => await sleep(ms) },
    now,
    onChecked,
    logger,
  });
  /** SIGTERM を受けた後の片付け。受けたらすぐ始める（送っている途中の要求が終わるのを待つと、与えられた時間を使い切る） */
  const endings: Promise<void>[] = [];
  const endWithOs = async (): Promise<void> => {
    // インストールか更新の入れ替えなら、セッションは止めない
    if ((await exists(join(dir, APPLY_PENDING_FILE))) || (await exists(join(dir, UPDATE_FILE)))) return;
    const done = new AbortController();
    await interruptions.osEnding(sleep(osEndMs(io.platform), done.signal)).finally(() => done.abort());
  };
  signal?.addEventListener(
    "abort",
    () => {
      if (signal.reason === "SIGTERM") endings.push(endWithOs().catch(() => logger.warn("sessions_not_stopped_for_os", {})));
    },
    { once: true },
  );
  const stopFacts = (mark: StopMark | null): StopFacts => {
    const progress = stopOrders.progress(mark);
    const taken = stopOrders.taken();
    return { ...(mark === null ? {} : { stop: mark }), ...(progress === null ? {} : { stop_progress: progress }), ...(taken === undefined ? {} : { stop_taken: taken }) };
  };

  return {
    interruptions,
    facts: stopFacts,
    /** 切り離すために、休ませるのと同じ順で止める。止まったと確かめられたら真 */
    rest: stopOrders.restAll,
    /** `run` を終えて、常駐サービスを止めるプロセスに任せるところか */
    hasQuit: (): boolean => hasQuit,
    /** 止めるのに使う `docker`。止める合図で切り上げる */
    docker: signalled,
    /** 今の印を送る。送る間に変わった分は、次の回で送る */
    sending: (): void => {
      stopDue = false;
    },
    notSent: (body: HeartbeatRequest): void => {
      stopDue ||= body.stop !== undefined || body.stop_taken !== undefined;
    },
    /** サーバーがハートビートを受けた */
    replied: async (body: HeartbeatRequest, response: HeartbeatResponse | undefined): Promise<void> => {
      // サーバーが止めたセッションの再開を受けたので、戻している途中の印を消す
      if (response?.stop_seen !== undefined && (await interruptions.settled(response.stop_seen))) stopChanged();
      stopOrders.delivered(body);
      interruptions.resumed(response?.resumes_settled ?? []);
    },
    /** SIGTERM を受けた後の片付けを待つ */
    settled: async (): Promise<void> => void (await Promise.all(endings)),
    area: {
      busy: () => stopOrders.busy(),
      unreported: () => stopDue,
      isHurried: () => stopDue,
      woken: (type) => {
        if (type === "stop") stopDue = true;
      },
      heard: (response) => {
        if (response.stop_wanted !== undefined) stopOrders.accept(response.stop_wanted);
      },
    } satisfies RunArea as RunArea,
  };
}
