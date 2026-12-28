import { rm } from "node:fs/promises";
import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import { z } from "zod";
import { lockOwnerAlive, readTextOrNull, writeFileAtomic } from "./state.ts";

// PC を休ませる・終了する側（pc-stops.ts。PC で打つと常駐とは別のプロセス）が、再開用のコピーの最初の分を送り終えるのを待つための受け渡し
// （docs/nd-factory/session-move.md の「コピーを作る時」）。状態ディレクトリのファイル 1 つに、最初の分を待つセッションを並べる。
// ファイルは、コピーを作れる間だけ常駐が置く。無ければ待たない

export const CARRY_WAIT_FILE = "session-carry-wait.json";
/** 最初の分を待つ上限。過ぎたら、送り終えていなくても終わる */
const WAIT_MS = 60_000;
const POLL_MS = 500;

export const waiting = z.array(idOf("ses"));

/** 待っているセッション。ファイルが無いか読めなければ null */
export async function readCarryWaits(dir: string): Promise<string[] | null> {
  const text = await readTextOrNull(join(dir, CARRY_WAIT_FILE));
  try {
    return text === null ? null : waiting.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export const writeCarryWaits = async (dir: string, sessions: readonly string[]): Promise<void> => await writeFileAtomic(join(dir, CARRY_WAIT_FILE), `${JSON.stringify(sessions)}\n`, 0o600);
export const removeCarryWaits = async (dir: string): Promise<void> => await rm(join(dir, CARRY_WAIT_FILE), { force: true });

export type CarryWaitDeps = { readonly dir: string; readonly now: () => number; readonly wait: (ms: number) => Promise<void>; readonly out: (line: string) => void; readonly signal?: AbortSignal };

/** 止めたセッションのコピーを常駐に頼み、最初の分を送り終える（か、作らないと決まる）まで、上限の中で待つ。常駐が動いていないか、コピーを作れない間は待たない */
export async function waitForCarries({ dir, now, wait, out, signal }: CarryWaitDeps, stopped: readonly string[]): Promise<void> {
  const before = await readCarryWaits(dir);
  const sessions = [...new Set([...(before ?? []), ...stopped])];
  if (before === null || sessions.length === 0 || !(await lockOwnerAlive(dir))) return;
  await writeCarryWaits(dir, sessions);
  out("別の PC で再開するためのコピーを送っています（最長 60 秒）");
  const limit = now() + WAIT_MS;
  while (signal?.aborted !== true && now() < limit) {
    if (((await readCarryWaits(dir)) ?? []).length === 0) return;
    await wait(POLL_MS);
  }
}
