import { type Capacity, capacityFor } from "@nd-factory/contracts/capacity";
import type { DetachChangesUpdateRequest, DetachWanted } from "@nd-factory/contracts/machine-endpoint";
import { DETACH_CHANGES_MAX, type DetachAnswer } from "@nd-factory/contracts/rows/local/machine-detaches";
import { type CarryDeps, carryOut } from "./detach.ts";
import { type Leftover, readLeftovers } from "./detach-changes.ts";
import { answeredChoice, changeOf, DETACH_LOCK, type DetachRecord, readDetachRecord, settledChoice, withSettled, writeDetachRecord } from "./detach-record.ts";
import type { RuntimeLog } from "./logs.ts";
import { readStopMark } from "./pc-stops.ts";
import { acquireLock, lockOwnerAlive } from "./state.ts";

// フロントからの切り離し（docs/nd-factory/detail/pc-stops.md の「フロントからの切り離し」）。常駐が、止める・数える・一覧を送る・答えのとおりに残すまでを行う。
// 消すのは別のプロセス（detach.ts の finishDetach）に任せる。常駐は自分のサービスを消すと終わるためである

type SendResult = "recorded" | "refused" | null;

export type FrontDetachDeps = CarryDeps & {
  readonly dir: string;
  /** 休ませるのと同じ順で止める。止まったと確かめられたら真 */
  readonly stop: () => Promise<boolean>;
  /** 進みを送る。サーバーが受け付けない形なら null */
  readonly send: (body: DetachChangesUpdateRequest) => Promise<SendResult>;
  /** 残し終えた。残りを消すプロセスを起こして、常駐を終える */
  readonly onSettled: () => void;
  readonly log: RuntimeLog;
};

export type FrontDetach = {
  /** ハートビートの応答で受けた指示を行い始める。行っている間に受けたものは、次に受けたときに見る */
  accept(wanted: DetachWanted): void;
  busy(): boolean;
};

/** 一覧の全部に、今の数と中身を確かめた答えが 1 つずつあるか */
const matches = (answers: readonly DetachAnswer[], items: readonly Leftover[]): boolean => answers.length === items.length && items.every((item) => answeredChoice(answers, item) !== undefined);

export function createFrontDetach(deps: FrontDetachDeps): FrontDetach {
  const { dir, send, log } = deps;
  let working = false;
  /** 一覧を送り終えた切り離し。答えが届くまで送り直さない */
  let listed: string | null = null;

  const fail = async (detach_id: string, problem: "docker_unavailable" | "too_many_changes", capacity?: Capacity): Promise<void> => {
    log("detach_failed", { reason: problem });
    const body = { phase: "failed", detach_id, problem } as const;
    // capacity を知らない前の版の API は要求ごと断るので、理由だけを送り直す
    if (capacity === undefined || (await send({ ...body, capacity })) === null) await send(body);
  };
  const list = async (detach_id: string, items: readonly Leftover[], problem: "changed" | "save_failed" | null): Promise<void> => {
    if (items.length > DETACH_CHANGES_MAX) return await fail(detach_id, "too_many_changes", capacityFor("machine_detach_changes", items.length, DETACH_CHANGES_MAX));
    if ((await send({ phase: "choosing", detach_id, changes: items.map(changeOf), problem })) !== null) listed = detach_id;
  };

  /** 答えのとおりに 1 件ずつ残す。もう済ませたものは繰り返さない。残せなければ null */
  const saveAll = async (start: DetachRecord, items: readonly Leftover[]): Promise<DetachRecord | null> => {
    let record = start;
    for (const [i, item] of items.entries()) {
      const choice = answeredChoice(record.answers, item);
      if (choice === undefined) return null;
      if (settledChoice(record, item) === choice) continue;
      if (!(await carryOut(deps, item, choice, i + 1)).ok) {
        // 理由の文はファイルの名前を含みうるので残さない
        log("detach_save_failed", { session_id: item.sessionId, choice });
        return null;
      }
      record = withSettled(record, item, choice);
      await writeDetachRecord(dir, record);
    }
    return record;
  };

  /** 残して数え直した結果。settled は消し始めてよい。left は、戻したか、端末の detach が行っているので何もしない */
  type Outcome = { readonly kind: "settled" | "left" | "uncounted" } | { readonly kind: "relist"; readonly items: readonly Leftover[]; readonly problem: "changed" | "save_failed" };

  /** 答えのとおりに残し、数え直して変わっていなければ、消し始めてよい控えを書く */
  const save = async (record: DetachRecord, items: readonly Leftover[]): Promise<Outcome> => {
    const saved = await saveAll(record, items);
    const after = await readLeftovers(deps);
    if (after === null) return { kind: "uncounted" };
    if (saved === null) return { kind: "relist", items: after, problem: "save_failed" };
    if (!matches(record.answers, after)) return { kind: "relist", items: after, problem: "changed" };
    // 残している間に PC で戻していれば、控えも印も無くなっている
    if ((await readDetachRecord(dir))?.detach_id !== record.detach_id || (await readStopMark(dir))?.phase !== "stopped") return { kind: "left" };
    await writeDetachRecord(dir, { ...saved, stage: "removing" });
    return { kind: "settled" };
  };

  /** 送るのを待つ間はロックを持たない。サーバーに届かないときも、端末の detach で切り離せるようにする */
  const saveAlone = async (record: DetachRecord, items: readonly Leftover[]): Promise<Outcome> => {
    const release = await acquireLock(dir, { name: DETACH_LOCK }).catch(() => null);
    if (release === null) return { kind: "left" };
    try {
      return await save(record, items);
    } finally {
      await release();
    }
  };

  /** 指示 1 つ分。消し始めてよければ真 */
  const handle = async ({ detach_id, answers }: DetachWanted): Promise<boolean> => {
    if (await lockOwnerAlive(dir, DETACH_LOCK)) return false;
    const items = (await deps.stop()) ? await readLeftovers(deps) : null;
    if (items === null) await fail(detach_id, "docker_unavailable");
    else if (answers === null) await list(detach_id, items, null);
    else {
      const record: DetachRecord = { detach_id, stage: "saving", answers: [...answers], settled: (await readDetachRecord(dir))?.settled ?? [] };
      await writeDetachRecord(dir, record);
      if (!matches(answers, items)) await list(detach_id, items, "changed");
      // 受けたと返るまで、何も残さず、何も消さない
      else if ((await send({ phase: "saving", detach_id })) === "recorded") {
        const outcome = await saveAlone(record, items);
        if (outcome.kind === "relist") await list(detach_id, outcome.items, outcome.problem);
        if (outcome.kind === "uncounted") await fail(detach_id, "docker_unavailable");
        return outcome.kind === "settled";
      }
    }
    return false;
  };

  return {
    accept: (wanted) => {
      if (working || (wanted.answers === null && listed === wanted.detach_id)) return;
      working = true;
      void handle(wanted)
        .catch(() => {
          log("detach_failed", { reason: "error" });
          return false;
        })
        .then((isSettled) => {
          // 消し始めたら、同じ指示をもう一度行わない
          working = isSettled;
          if (isSettled) deps.onSettled();
        });
    },
    busy: () => working,
  };
}
