import { localEnvOpenedNumber } from "@nd-factory/contracts/rows/local/local-envs";
import { z } from "zod";
import type { CommandRunner } from "../command.ts";
import { gateContainer } from "./containers.ts";
import { OPENED_FIELD } from "./gate.ts";
import { jsonOrNull } from "./lifetime.ts";

// 受付に届いた番号の読み取り（docs/nd-factory/local-environment-routes.md の「試す順」）。
// 開いた直後はアプリの部品の要求が続くので、間隔をおいて末尾だけを読むと番号を見落とす。記録を流し続けて読む

/** 読み始めるときにさかのぼる行の数。nd ランタイムを起こし直す間に届いた番号は、この中にある */
const BACKLOG_LINES = 1000;

const openedLine = z.object({ [OPENED_FIELD]: localEnvOpenedNumber });

export type OpenedWatch = ReturnType<typeof createOpenedWatch>;
/** 動いている受付の記録を読み、番号が届くたびに `onOpened` を呼ぶ */
export function createOpenedWatch(docker: CommandRunner, signal: AbortSignal | undefined) {
  const closing = new AbortController();
  const until = signal === undefined ? closing.signal : AbortSignal.any([signal, closing.signal]);
  const following = new Set<string>();
  return {
    /** 読み始める。もう読んでいれば何もしない。受付が止まると終わるので、動いていると分かるたびに呼ぶ */
    follow: async (env: string, onOpened: (number: string) => void): Promise<void> => {
      if (following.has(env) || until.aborted) return;
      following.add(env);
      let rest = "";
      const takeStdout = (chunk: Buffer): boolean => {
        const lines = `${rest}${chunk.toString("utf8")}`.split("\n");
        rest = lines.pop() ?? "";
        const last = lines.flatMap((line) => openedLine.safeParse(jsonOrNull(line)).data?.[OPENED_FIELD] ?? []).at(-1);
        if (last !== undefined) onOpened(last);
        return true;
      };
      try {
        await docker(["logs", "--follow", "--tail", String(BACKLOG_LINES), gateContainer(env)], { takeStdout, signal: until });
      } catch (error) {
        if (!until.aborted) throw error;
      } finally {
        following.delete(env);
      }
    },
    close: (): void => closing.abort(),
  };
}
