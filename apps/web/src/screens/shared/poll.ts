import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ScreenIo } from "../../app/operations.ts";

// 間隔ごとの読み直しと描き直しの共通の部品（web-reload.md の「間隔ごとの読み直し」）。フロントのファイルは setInterval を使わず、ここを使う（lint が落とす）。
// 読み直しはページが見えていて、つながっている間だけ行う（裏でも待つ usePollHidden を除く）。止める条件が成り立ったら、もう 1 回読んでから止める。
// 完了の知らせが新しい状態より先に届くと、最後に読んだ値が古いまま残るためである

type Online = Pick<ScreenIo, "online">;

const visible = () => document.visibilityState === "visible";

/**
 * 対象（targets）ごとに、間隔ごとに読み直す。対象が並びから外れたら、外れた対象だけをもう 1 回読んでから止める。
 * read はそのときの対象の並びを受ける。並びが空の間は読まない
 */
export function usePollTargets(read: (targets: readonly string[]) => void, targets: readonly string[], intervalMs: number, io: Online): void {
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  }, [read]);
  const key = targets.join("\u0000");
  useEffect(() => {
    if (key === "") return;
    const now = key.split("\u0000");
    const timer = window.setInterval(() => {
      if (visible() && io.online()) readRef.current(now);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [key, intervalMs, io]);
  // 前に読んでいた対象。外れた対象を最後に 1 回読む
  const before = useRef(key);
  useEffect(() => {
    const prev = before.current === "" ? [] : before.current.split("\u0000");
    before.current = key;
    const now = new Set(key === "" ? [] : key.split("\u0000"));
    const gone = prev.filter((t) => !now.has(t));
    if (gone.length > 0 && io.online()) readRef.current(gone);
  }, [key, io]);
}

const ONE = ["*"] as const;
const NONE: readonly string[] = [];

/** active の間、間隔ごとに reload を呼ぶ。active が偽になったら、もう 1 回 reload を呼んでから止める */
export function usePollWhile(reload: () => void, active: boolean, intervalMs: number, io: Online): void {
  const readRef = useRef(reload);
  useEffect(() => {
    readRef.current = reload;
  }, [reload]);
  usePollTargets(() => readRef.current(), active ? ONE : NONE, intervalMs, io);
}

/** active の間、ページが見えていないときだけ間隔ごとに reload を呼ぶ。裏に置いたまま、届くのを待つページが使う。見えている間の読み直しは usePollWhile が持つ */
export function usePollHidden(reload: () => void, active: boolean, intervalMs: number, io: Online): void {
  const read = useEffectEvent(() => {
    if (!visible() && io.online()) reload();
  });
  useEffect(() => {
    if (!active) return;
    const worker = new Worker(new URL("./interval.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = () => read();
    worker.postMessage(intervalMs);
    return () => worker.terminate();
  }, [active, intervalMs]);
}

/** active の間、見えているときだけ間隔ごとに描き直す。通信はしない。描き直しの回数を返す */
export function useTicker(intervalMs: number, active = true): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") setTick((n) => n + 1);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs, active]);
  return tick;
}

/**
 * 返す関数で止めるまで、見えているかによらず間隔ごとに run を呼ぶ（読み直しではなく、開いている間の生存の知らせ。セッションのエディターの期限の延長など）。
 * 裏のタブでも開いている間は続け、止めた後に最後の 1 回は呼ばない
 */
export function startEvery(run: () => void, intervalMs: number): () => void {
  const timer = window.setInterval(run, intervalMs);
  return () => window.clearInterval(timer);
}
