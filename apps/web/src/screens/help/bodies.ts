import { useEffect, useState } from "react";
import { bodies } from "virtual:nd-help";
import type { HelpText } from "./texts.ts";

// ヘルプの文書の本文。塊は文書ごとに分かれていて、要るものだけを読む（docs/nd-factory/help.md の「文書の出し方」）

const loaded = new Map<string, { default: string; texts: readonly HelpText[] }>();

/** 読み終えた本文。先に loadBody か useBodies で読む */
export const bodyOf = (id: string): string => loaded.get(id)?.default ?? "";

/** 読み終えた本文を、検索のために見出しで区切った文字 */
export const textsOf = (id: string): readonly HelpText[] => loaded.get(id)?.texts ?? [];

/** 本文を 1 本読む。読めなければ投げ、次に呼んだときに読み直す */
export async function loadBody(id: string): Promise<void> {
  const load = bodies[id];
  if (!loaded.has(id) && load !== undefined) loaded.set(id, await load());
}

export type BodiesState = { ready: boolean; failed: boolean; retry: () => void };

/** ids の本文をそろえる。ids は、同じ中身なら同じ配列を渡す */
export function useBodies(ids: readonly string[]): BodiesState {
  const [ended, setEnded] = useState<{ ids: readonly string[]; failed: boolean }>();
  const ready = ids.every((id) => loaded.has(id));
  const failed = !ready && ended?.ids === ids && ended.failed;
  useEffect(() => {
    if (ready || failed) return;
    let live = true;
    const end = (isFailed: boolean) => {
      if (live) setEnded({ ids, failed: isFailed });
    };
    Promise.all(ids.map(loadBody)).then(
      () => end(false),
      () => end(true),
    );
    return () => {
      live = false;
    };
  }, [ids, ready, failed]);
  return { ready, failed, retry: () => setEnded(undefined) };
}
