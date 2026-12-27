import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "./log.ts";

// セッションの状態の変化の行（docs/nd-factory/server-diagnosis.md の「足すログ」）。書き込みを組む側が変化を件に添え、確定した後に writeAtomically がここへ渡す。
// 書き手は、起点が操作の名前（operation）か定期ジョブの名前（job）を文脈に入れて決める。どのセッションかは書かない

/** 書き込みの件に添える、状態の変わる前と変わった後 */
export type StateChange = { readonly from: string; readonly to: string };

const current = new AsyncLocalStorage<Logger>();

/** run の間に確定した状態の変化を log に出す。log は operation か job を文脈に持つ */
export const withStateChangeLog = <T>(log: Logger, run: () => Promise<T>): Promise<T> => current.run(log, run);

/** 確定した件のうち、状態の変化を添えたものを 1 件 1 行で出す */
export function logStateChanges(items: readonly { readonly stateChange?: StateChange }[]): void {
  const log = current.getStore();
  for (const { stateChange } of items) {
    if (stateChange !== undefined) log?.info("セッションの状態が変わった", { state_from: stateChange.from, state_to: stateChange.to });
  }
}
