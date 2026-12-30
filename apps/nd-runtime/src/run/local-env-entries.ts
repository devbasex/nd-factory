import type { CommandRunner } from "../command.ts";
import { ndAppEntryArgs } from "../local-env/nd-app.ts";
import { SHORT_MS } from "../session-containers.ts";

type NdAppEntriesDeps = { readonly docker: CommandRunner; readonly containerOf: (sessionId: string) => string; readonly isWanted: (sessionId: string) => boolean };

/** セッションの中の `nd-app` の入口。使えるセッションにだけ置く */
export function createNdAppEntries({ docker, containerOf, isWanted }: NdAppEntriesDeps) {
  /** 入口を置いたセッション */
  const entered = new Set<string>();
  const place = async (running: readonly string[]): Promise<void> => {
    for (const sessionId of entered) if (!running.includes(sessionId)) entered.delete(sessionId);
    for (const sessionId of running) {
      const wanted = isWanted(sessionId);
      if (wanted === entered.has(sessionId)) continue;
      const placed = await docker(ndAppEntryArgs(containerOf(sessionId), wanted), { timeoutMs: SHORT_MS }).catch(() => null);
      // 置けなければ、次のハートビートで試し直す
      if (placed?.code !== 0) continue;
      if (wanted) entered.add(sessionId);
      else entered.delete(sessionId);
    }
  };
  return { place, forget: (sessionId: string): void => void entered.delete(sessionId) };
}
