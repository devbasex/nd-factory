import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, type SendFailure, type Step } from "../link.ts";

/** 休ませる側が頼んだセッションを、ハートビートで止まったと知らせるのを試す回数。止めた前に読んだ様子を送った回と、始め直したセッションを見分ける */
const REPORT_TRIES = 3;

/**
 * 再開用のコピーを作る側（session-carry-sender.ts）と受け取る側（session-carry-receiver.ts）の、API への要求を 1 本ずつ送る。セッションの停止の指示では、止まった知らせを送った後に session-instructions.ts が作り始める。
 * PC を休ませる・終了するときは、止まったことがハートビートで届いた後に、ここで作り始める。別の PC から移ってきたセッションの後の分は、動いたとハートビートで知らせた後に受け取り始める
 */
export function createArea({ base: { waker, status, signal }, link, sessions: { arrivals, carries, carryAsks, generations }, featureFlags }: RunContext): RunArea {
  /** 休ませる側が頼み、まだ止まったことをサーバーに知らせていないセッションと、試した回数 */
  const wanted = new Map<string, number>();
  let reading = false;

  const doSessionCarry = async (): Promise<Step> => {
    link.mark("session_carry");
    let failed: SendFailure | null = null;
    await carryAsks.exchange(async (sessionId, route, body, shape) => {
      // 断られても、ここでは何もしない: 会話への知らせは要求の列が出し、もう送らないことは、下で settled にして頼んだ側へ返す
      const answer = await link.request(route, body, shape, [sessionId], () => undefined);
      failed = answer.failed;
      return { data: answer.data, settled: isSettled(answer.failed) };
    });
    return await link.finish(failed);
  };

  const readWaits = async (): Promise<void> => {
    const fresh = (await carries.waits()).filter((id) => !carries.has(id) && !wanted.has(id));
    for (const id of fresh) wanted.set(id, 0);
    if (fresh.length > 0) waker.wake();
  };

  const noteStopped = ({ containers }: HeartbeatRequest): void => {
    for (const [id, tries] of wanted) {
      const isStopped = containers?.sessions?.some((s) => s.session_id === id && s.state === "stopped") === true;
      if (!isStopped && tries + 1 < REPORT_TRIES) {
        wanted.set(id, tries + 1);
        continue;
      }
      const generation = isStopped ? generations.of(id) : null;
      if (generation === null) void carries.dropWait(id).then(() => wanted.delete(id));
      else {
        carries.make(id, generation);
        wanted.delete(id);
      }
    }
  };

  return {
    steps: { session_carry: doSessionCarry },
    due: () => ({ sessionCarryDue: carryAsks.due() }),
    unreported: () => wanted.size > 0,
    busy: () => carries.busy() || arrivals.busy(),
    // 途中で入れ替えると、始めからやり直しになる
    usesPart: () => carries.busy() || arrivals.busy(),
    heard: () => void carries.offerWait(featureFlags.isOn("session_move") && !status.paused),
    reported: (body) => {
      noteStopped(body);
      arrivals.follow((body.containers?.sessions ?? []).flatMap(({ session_id, state }) => (state === "running" ? [session_id] : [])));
    },
    pausing: () => {
      wanted.clear();
      void carries.offerWait(false);
    },
    poll: () => {
      if (reading || signal?.aborted === true || !featureFlags.isOn("session_move")) return;
      reading = true;
      void readWaits().finally(() => {
        reading = false;
      });
    },
    close: () => void carries.offerWait(false),
  };
}
