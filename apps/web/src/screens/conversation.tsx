import { Fragment, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../ui/button.tsx";

// 会話の流れの入れ物。R17 が使う

// 末尾から 48 px 以内なら、流れの末尾に付いているとみなす
const FOLLOW_SLACK_PX = 48;

type Scroller = { top(): number; height(): number; view(): number; to(top: number): void; self: boolean };

// 流れが自分でスクロールするときは流れの中を、ほかでは画面（ページ）をスクロールの対象にする
function scrollerOf(flow: HTMLElement): Scroller {
  if (getComputedStyle(flow).overflowY === "auto") {
    return { self: true, top: () => flow.scrollTop, height: () => flow.scrollHeight, view: () => flow.clientHeight, to: (top) => void (flow.scrollTop = top) };
  }
  const root = document.scrollingElement ?? document.documentElement;
  return { self: false, top: () => root.scrollTop, height: () => root.scrollHeight, view: () => window.innerHeight, to: (top) => window.scrollTo?.(0, top) };
}

/** 末尾に付いているかを scroll の事象で保ち、付いていない間に増えた単位を数える */
function useFollowTail(
  flow: RefObject<HTMLElement | null>,
  followKey: string | null,
  keys: readonly string[],
): { atEnd: boolean; unseen: number; jumpToEnd(): void } {
  const [atEnd, setAtEnd] = useState(true);
  const atEndRef = useRef(true);
  // 末尾に付いていたときの最後の単位の鍵（これより後ろが「新しい発言」）
  const [baseline, setBaseline] = useState<string | null>(null);
  const lastKey = keys.at(-1) ?? null;

  useEffect(() => {
    const element = flow.current;
    if (element === null) return;
    const update = () => {
      const scroller = scrollerOf(element);
      // ページ全体のスクロールでは、流れの下端が画面の下端から離れているかで見る
      const value = scroller.self
        ? scroller.height() - scroller.top() - scroller.view() <= FOLLOW_SLACK_PX
        : element.getBoundingClientRect().bottom - window.innerHeight <= FOLLOW_SLACK_PX;
      atEndRef.current = value;
      setAtEnd(value);
    };
    element.addEventListener("scroll", update);
    window.addEventListener("scroll", update, { passive: true });
    return () => {
      element.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update);
    };
  }, [flow]);

  const jumpToEnd = useCallback(() => {
    const element = flow.current;
    if (element === null) return;
    if (getComputedStyle(element).overflowY === "auto") element.scrollTop = element.scrollHeight;
    else element.parentElement?.querySelector(":scope > .nd-chat-end")?.scrollIntoView?.({ block: "end" });
    atEndRef.current = true;
    setAtEnd(true);
  }, [flow]);

  // 開いたときと末尾が変わったとき、付いていれば末尾へ送る。付いていなければ送らない
  useEffect(() => {
    if (followKey === null) return;
    if (atEndRef.current) jumpToEnd();
  }, [followKey, jumpToEnd]);

  useEffect(() => {
    if (atEnd) setBaseline(lastKey);
  }, [atEnd, lastKey]);

  const at = baseline === null ? -1 : keys.indexOf(baseline);
  const unseen = atEnd || baseline === null || at < 0 ? 0 : keys.length - 1 - at;
  return { atEnd, unseen, jumpToEnd };
}

export type ConversationFlowProps = {
  label: string;
  items: readonly { key: string; node: ReactNode }[];
  // 古い分を前に足す。無ければ「古い分を読む」を出さない
  onLoadOlder: (() => void) | null;
  followKey: string | null;
  olderLabel?: string;
  dataState?: string | undefined;
  // 流れの下端に出す、新しい発言の数の文（無ければ出さない）
  unseenLabel?: (count: number) => string;
  // 流れの頭に出す注記（「これより前は、つながると読めます」など）
  head?: ReactNode;
};

/** 会話の流れの入れ物。末尾に付いているかを見て送り、「新しい発言 N 件」と「古い分を読む」を出し、前に足したとき位置を保つ */
export function ConversationFlow({ label, items, onLoadOlder, followKey, olderLabel, dataState, unseenLabel, head }: ConversationFlowProps) {
  const flowRef = useRef<HTMLOListElement>(null);
  const keys = useMemo(() => items.map((item) => item.key), [items]);
  const { unseen, jumpToEnd } = useFollowTail(flowRef, followKey, keys);
  // 古い分を前に足す前に、見えていた最初の単位（末尾から数えた位置）と、その単位の画面の上端からの距離を覚える。
  // 足した後に、その単位が同じ距離に戻るようにスクロールを直す（overflow-anchor と、画面の外の単位の高さの見積もりに頼らない）
  const anchor = useRef<{ fromEnd: number; offset: number; first: string | null } | null>(null);
  const firstKey = keys[0] ?? null;

  const loadOlder = () => {
    const element = flowRef.current;
    if (element !== null) {
      const scroller = scrollerOf(element);
      const edge = scroller.self ? element.getBoundingClientRect().top : 0;
      const children = [...element.children];
      const index = children.findIndex((child) => child.getBoundingClientRect().bottom > edge);
      const child = children[index];
      if (child !== undefined) anchor.current = { fromEnd: children.length - index, offset: child.getBoundingClientRect().top - edge, first: firstKey };
    }
    onLoadOlder?.();
  };

  // 足した単位が画面の外にあると、描画を省くために高さを見積もりで置くので、描き直しで高さが変わる。
  // 数フレームのあいだ、覚えた単位を同じ距離に保つ。利用者が自分でスクロールしたらやめる
  const settling = useRef<number | null>(null);
  useLayoutEffect(() => {
    const element = flowRef.current;
    const saved = anchor.current;
    if (element === null || saved === null || firstKey === saved.first) return;
    anchor.current = null;
    const scroller = scrollerOf(element);
    const edge = () => (scroller.self ? element.getBoundingClientRect().top : 0);
    const child = element.children[element.children.length - saved.fromEnd];
    if (child === undefined) return;
    const correct = () => {
      const gap = child.getBoundingClientRect().top - edge() - saved.offset;
      if (Math.abs(gap) >= 1) scroller.to(scroller.top() + gap);
    };
    correct();
    let frames = 0;
    let stopped = false;
    const stop = () => {
      stopped = true;
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchstart", stop);
      window.removeEventListener("keydown", stop);
    };
    window.addEventListener("wheel", stop, { passive: true });
    window.addEventListener("touchstart", stop, { passive: true });
    window.addEventListener("keydown", stop);
    const step = () => {
      if (stopped || frames >= 12) return stop();
      frames += 1;
      correct();
      settling.current = window.requestAnimationFrame(step);
    };
    settling.current = window.requestAnimationFrame(step);
  }, [firstKey]);
  useEffect(
    () => () => {
      if (settling.current !== null) window.cancelAnimationFrame(settling.current);
    },
    [],
  );

  return (
    <>
      {head}
      {onLoadOlder === null ? null : (
        <p className="nd-chat-older">
          <Button onClick={loadOlder}>{olderLabel ?? label}</Button>
        </p>
      )}
      {/* 自分でスクロールする幅では、押せる項目が無くてもキーボードで送れるようにする */}
      <ol ref={flowRef} tabIndex={0} aria-label={label} className="nd-chat-flow" data-state={dataState}>
        {items.map((item) => (
          <Fragment key={item.key}>{item.node}</Fragment>
        ))}
      </ol>
      <div role="status" className="nd-chat-unseen">
        {unseen > 0 && unseenLabel !== undefined ? <Button onClick={jumpToEnd}>{unseenLabel(unseen)}</Button> : null}
      </div>
      <div className="nd-chat-end" />
    </>
  );
}
