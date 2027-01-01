import { Component, Fragment, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { onTouched } from "../sw/kept-scroll.ts";
import { keepOnSwitch, keptView } from "../sw/kept-view.ts";
import { Button } from "../ui/button.tsx";
import { PANEL_BODY } from "../ui/panel-body.ts";
import { keepClearOfToasts } from "../ui/toast-place.ts";

// 会話の流れの入れ物。R17 が使う

// 末尾から 48 px 以内なら、流れの末尾に付いているとみなす
const FOLLOW_SLACK_PX = 48;

// edge と bottom は、見えている所の上端と下端の、窓の上端からの位置
type Scroller = { top(): number; height(): number; view(): number; to(top: number): void; edge(): number; bottom(): number; self: boolean };

// 流れが自分でスクロールするときは流れの中を、パネルの配置ではパネルの中の欄を、ほかではページをスクロールの対象にする。
// パネルの中の欄は、ページと同じく下に固定した領域を中に持つので、ページと同じに扱う（self は偽）
function scrollerOf(flow: HTMLElement): Scroller {
  if (getComputedStyle(flow).overflowY === "auto") {
    const edges = { edge: () => flow.getBoundingClientRect().top, bottom: () => flow.getBoundingClientRect().bottom };
    return { self: true, top: () => flow.scrollTop, height: () => flow.scrollHeight, view: () => flow.clientHeight, to: (top) => void (flow.scrollTop = top), ...edges };
  }
  const box = flow.closest<HTMLElement>(PANEL_BODY);
  if (box !== null) {
    const edges = { edge: () => box.getBoundingClientRect().top, bottom: () => box.getBoundingClientRect().bottom };
    return { self: false, top: () => box.scrollTop, height: () => box.scrollHeight, view: () => box.clientHeight, to: (top) => void (box.scrollTop = top), ...edges };
  }
  const root = document.scrollingElement ?? document.documentElement;
  return { self: false, top: () => root.scrollTop, height: () => root.scrollHeight, view: () => window.innerHeight, to: (top) => window.scrollTo?.(0, top), edge: () => 0, bottom: () => window.innerHeight };
}

// 描き直す直前の見え方を take で覚え、描き直した直後に、take の返した関数で戻す（関数の部品には、描き直す直前に測る口が無い）
class KeepPlace extends Component<{ watch: unknown; take: () => () => void }> {
  override getSnapshotBeforeUpdate(before: { watch: unknown }): (() => void) | null {
    return before.watch === this.props.watch ? null : this.props.take();
  }
  override componentDidUpdate(_props: unknown, _state: unknown, restore: (() => void) | null): void {
    restore?.();
  }
  override render(): null {
    return null;
  }
}

// フレームごとに step を呼ぶ。step が false を返すか、limit フレームを過ぎたら終わる（ended）。利用者が自分でスクロールしたとき（user）と、
// 新しく始めたりページを離れたりして前のものをやめたとき（replaced）も止め、done に止まった理由を渡す
type FramesEnd = "ended" | "user" | "replaced";
type RunFrames = (step: () => boolean, limit: number, done?: (end: FramesEnd) => void) => void;
function useFrames(): RunFrames {
  const stopRef = useRef<() => void>(() => {});
  useEffect(() => () => stopRef.current(), []);
  return useCallback((step, limit, done) => {
    stopRef.current();
    let frame = 0;
    const finish = (end: FramesEnd) => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("wheel", byInput);
      window.removeEventListener("touchstart", byInput);
      window.removeEventListener("keydown", byInput);
      stopRef.current = () => {};
      done?.(end);
    };
    const byInput = () => finish("user");
    stopRef.current = () => finish("replaced");
    window.addEventListener("wheel", byInput, { passive: true });
    window.addEventListener("touchstart", byInput, { passive: true });
    window.addEventListener("keydown", byInput);
    let frames = 0;
    const next = () => {
      frames += 1;
      if (!step() || frames > limit) finish("ended");
      else frame = window.requestAnimationFrame(next);
    };
    next();
  }, []);
}

// 画像や開閉で単位の高さが変わると、送った先がずれる。数フレームのあいだ見て、中身の高さが変わったときだけ correct で決めた位置に戻す。
// 中身の高さが同じなのに位置が変わっていれば、スクロールバーなどで利用者が送っているので、やめる
type Hold = (scroller: Scroller, correct: () => void) => void;
const HOLD_FRAMES = 12;
function holdWith(run: RunFrames): Hold {
  return (scroller, correct) => {
    let last: { top: number; height: number } | null = null;
    run(() => {
      const height = scroller.height();
      if (last !== null && last.height === height && Math.abs(last.top - scroller.top()) > 1) return false;
      if (last === null || last.height !== height) correct();
      last = { top: scroller.top(), height: scroller.height() };
      return true;
    }, HOLD_FRAMES);
  };
}

// 末尾に付いている間に届いた分へは、残りの距離の一部ずつ、なめらかに送る。残りが見えている高さを超えるときは、一度に送る
const GLIDE_RATE = 0.2;
const GLIDE_FRAMES = 60;

// ページ全体のスクロールで、末尾へ送るときに画面の下端へ合わせる印（流れの後ろに置く）
const endOf = (flow: HTMLElement): Element | null | undefined => flow.parentElement?.querySelector(":scope > .nd-chat-end");

// ページ全体のスクロールで、印を下に固定した領域のすぐ上に合わせるまでに、あと送る距離
function gapToEnd(flow: HTMLElement, bottom: number): number {
  const end = endOf(flow);
  if (end === null || end === undefined) return 0;
  const margin = Number.parseFloat(getComputedStyle(end).scrollMarginBottom) || 0;
  return end.getBoundingClientRect().bottom + margin - bottom;
}

// 末尾に付いていたときに見えていた項目の鍵と、そのうち数える最後の項目の鍵（無ければ null）
type Seen = { keys: ReadonlySet<string>; last: string | null };

/** 末尾から離れている間に届いた発言の数。uncounted の行は位置が動くので、数えず、数え始める位置にも使わない（#3592） */
function unseenCount(items: ConversationFlowProps["items"], seen: Seen | null): number {
  if (seen === null) return 0;
  const at = items.findIndex((item) => item.key === seen.last);
  if (seen.last !== null && at < 0) return 0;
  return items.slice(at + 1).filter((item) => item.uncounted !== true && !seen.keys.has(item.key)).length;
}

/** 末尾に付いているかを scroll の事象で保ち、付いていない間に届いた発言を数える */
function useFollowTail(
  flow: RefObject<HTMLElement | null>,
  dock: RefObject<HTMLElement | null>,
  followKey: string | null,
  items: ConversationFlowProps["items"],
  run: RunFrames,
  hold: Hold,
  atEndRef: RefObject<boolean>,
  headFirst: boolean,
): { atEnd: boolean; unseen: number; jumpToEnd(): void } {
  const [atEnd, setAtEnd] = useState(true);
  // 渡された ref は、前に描いた流れの値を持っていることがある
  useEffect(() => void (atEndRef.current = true), [atEndRef]);
  const seen = useRef<Seen | null>(null);
  // 下に固定した領域の、送り直しを済ませた高さ。ResizeObserver が無ければ null のまま
  const dockHeight = useRef<number | null>(null);
  // なめらかに送っている間は真。送っている途中の位置で、末尾から離れたとみなさない
  const gliding = useRef(false);
  // 発言がまだ無く、流れの上に読むものがある間は真。末尾へ送らず、末尾から離れたともみなさない（最初の発言が届いたら末尾へ送る）
  const headHeld = useRef(false);
  useLayoutEffect(() => void (headHeld.current = headFirst && followKey === null), [headFirst, followKey]);

  useEffect(() => {
    const element = flow.current;
    if (element === null) return;
    const update = () => {
      if (gliding.current || headHeld.current) return;
      // 固定の領域の高さが変わった直後は、利用者が送ったのではない。末尾から離れたとみなさず、下の送り直しに任せる
      if (dockHeight.current !== null && dockHeight.current !== dock.current?.offsetHeight) return;
      const scroller = scrollerOf(element);
      // ページ全体のスクロールでは、流れの下端が、下に固定した領域の上端から離れているかで見る
      const edge = dock.current?.getBoundingClientRect().top ?? scroller.bottom();
      const value = scroller.self
        ? scroller.height() - scroller.top() - scroller.view() <= FOLLOW_SLACK_PX
        : element.getBoundingClientRect().bottom - edge <= FOLLOW_SLACK_PX;
      atEndRef.current = value;
      setAtEnd(value);
    };
    // パネルの中の欄の scroll は泡立たないので、ページの scroll と合わせて捕まえる側で受ける
    element.addEventListener("scroll", update);
    window.addEventListener("scroll", update, { passive: true, capture: true });
    return () => {
      element.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update, { capture: true });
    };
  }, [flow, dock, atEndRef]);

  // 末尾へ一度に送る
  const toEnd = useCallback(
    (element: HTMLElement, scroller: Scroller) => {
      if (scroller.self) scroller.to(scroller.height());
      else endOf(element)?.scrollIntoView?.({ block: "end" });
      atEndRef.current = true;
      setAtEnd(true);
    },
    [atEndRef],
  );

  const jumpToEnd = useCallback(() => {
    const element = flow.current;
    if (element === null) return;
    const scroller = scrollerOf(element);
    hold(scroller, () => toEnd(element, scroller));
  }, [flow, hold, toEnd]);

  // 届いた分へ、残りが見えている高さまでなら、フレームごとに残りの一部ずつ送る。利用者がスクロールしたら、そこで任せる
  const glideToEnd = useCallback(() => {
    const element = flow.current;
    if (element === null) return;
    const scroller = scrollerOf(element);
    const left = () => (scroller.self ? scroller.height() - scroller.top() - scroller.view() : gapToEnd(element, scroller.bottom()));
    if (left() > scroller.view()) return jumpToEnd();
    gliding.current = true;
    run(
      () => {
        const gap = left();
        if (gap <= 1) return false;
        const before = scroller.top();
        scroller.to(before + Math.max(1, Math.ceil(gap * GLIDE_RATE)));
        // もう送れない（ページの下端に着いた）
        return scroller.top() !== before;
      },
      GLIDE_FRAMES,
      (end) => {
        gliding.current = false;
        // 回数の上限で終わったときは、残りを一度に送る
        if (end === "ended") toEnd(element, scroller);
      },
    );
  }, [flow, run, jumpToEnd, toEnd]);

  // 開いたときは末尾へ一度に送り、その後に末尾が変わったときは、付いていればなめらかに送る。付いていなければ送らない
  const opened = useRef(false);
  useEffect(() => {
    if (followKey === null) return;
    if (atEndRef.current) (opened.current ? glideToEnd : jumpToEnd)();
    opened.current = true;
  }, [followKey, jumpToEnd, glideToEnd, atEndRef]);

  // 入力欄が伸びると流れの末尾が隠れるので、付いていれば送り直す
  useEffect(() => {
    const element = dock.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      dockHeight.current = element.offsetHeight;
      // なめらかに送っている間は、送る先を毎フレーム測り直すので任せる
      if (atEndRef.current && !gliding.current && !headHeld.current) jumpToEnd();
    });
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [dock, jumpToEnd, atEndRef]);

  useEffect(() => {
    if (atEnd) seen.current = { keys: new Set(items.map((item) => item.key)), last: items.findLast((item) => item.uncounted !== true)?.key ?? null };
  }, [atEnd, items]);

  const unseen = atEnd ? 0 : unseenCount(items, seen.current);
  return { atEnd, unseen, jumpToEnd };
}

export type ConversationFlowProps = {
  label: string;
  // mark は、読み直しても変わらない中身の指紋。uncounted は、届いた発言でない行（送った文の行など）で、「新しい発言」に数えない
  items: readonly { key: string; node: ReactNode; mark?: () => string; uncounted?: boolean }[];
  // 古い分を前に足す。無ければ「古い分を読む」を出さない。ahead は、押したのでなく、上端に近づいたための読み足しか
  onLoadOlder: ((ahead?: boolean) => void) | null;
  followKey: string | null;
  olderLabel?: string;
  dataState?: string | undefined;
  // 流れの下端に出す、新しい発言の数の文（無ければ出さない）
  unseenLabel?: (count: number) => string;
  // 末尾へ戻るボタンの読み上げの名前
  toEndLabel: string;
  // 発言がまだ無い間、末尾へ送らずに、流れの上に置いたもの（最初の 1 件の案内など）を先頭から見せる
  headFirst?: boolean;
  // 末尾に付いているか。流れの外の読み出しが見るときに渡す
  atEndRef?: RefObject<boolean>;
  // 流れの末尾より新しい分を読んでいない間に、流れの下端に出すボタン。押すと末尾へ送り、onLatest を呼ぶ
  behind?: { label: string; onLatest: () => void } | null;
  // 変わると流れの幅が変わる値（会話から開くパネルの開閉）。変わっても、読んでいた位置を保つ
  layoutKey?: string | null;
  // 流れのすぐ下に出すもの
  children?: ReactNode;
  // 画面の下に固定する領域（入力欄など）
  dock?: ReactNode;
};

// 流れの上端までが、見えている高さのこの倍より近づいたら、古い分を読み足す（上へ送る先を先に読んでおく）
const OLDER_AHEAD_SCREENS = 2;

/**
 * 上へ送って流れの上端に近づいたら、古い分を読み足す。足した後もまだ近ければ（読んだ分が画面の数スクロール分に足りなければ）続けて読む。
 * 同じ並び（最初の単位の鍵と単位の数）では 1 度しか頼まない。読めなかったときに頼み続けないためで、読み直しは「古い分を読む」で行う
 */
function useLoadAhead(flow: RefObject<HTMLElement | null>, firstKey: string | null, count: number, load: (() => void) | null): void {
  const latest = useRef<{ mark: string; load: (() => void) | null }>({ mark: "", load: null });
  latest.current = { mark: firstKey === null ? "" : `${count}:${firstKey}`, load };
  const asked = useRef<string | null>(null);
  const check = useCallback(() => {
    const element = flow.current;
    const { mark, load: run } = latest.current;
    if (element === null || run === null || mark === "" || asked.current === mark) return;
    const box = element.getBoundingClientRect();
    // 描かれていない（隠れている）流れは、上端までの距離を測れない
    if (box.height === 0) return;
    const scroller = scrollerOf(element);
    const above = scroller.self ? scroller.top() : scroller.edge() - box.top;
    if (above > scroller.view() * OLDER_AHEAD_SCREENS) return;
    asked.current = mark;
    run();
  }, [flow]);
  useEffect(() => {
    const element = flow.current;
    if (element === null) return;
    element.addEventListener("scroll", check, { passive: true });
    window.addEventListener("scroll", check, { passive: true, capture: true });
    return () => {
      element.removeEventListener("scroll", check);
      window.removeEventListener("scroll", check, { capture: true });
    };
  }, [flow, check]);
  // 開いたときと、前か後ろに足されたとき。足した分の位置を戻した後に測る
  const ready = load !== null;
  useEffect(check, [check, firstKey, count, ready]);
}

// 位置を保つ単位の探し方と、画面の上端からの距離
type Anchor = { find(flow: HTMLElement): Element | undefined; offset: number };

// 幅が変わると長い発言は途中で折り返しが変わるので、発言より細かい段落などで位置を覚える
const PARTS = "p, li, pre, tr, h2, h3, h4, .nd-plain, .nd-tool-card";

// 見えている所の上端。ページでは上に固定した見出しの下（ページの scroll-padding）、ほかではスクロールする欄の上端
function viewTop(flow: HTMLElement): number {
  const scroller = scrollerOf(flow);
  return scroller.edge() === 0 ? Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0 : scroller.edge();
}

// 見えている範囲で始まる最初の部分。上に固定した見出しの下から探す
function visiblePart(flow: HTMLElement): Element | undefined {
  const top = viewTop(flow);
  const bottom = scrollerOf(flow).bottom();
  const shown = [...flow.children].filter((child) => {
    const box = child.getBoundingClientRect();
    return box.bottom > top && box.top < bottom;
  });
  const starts = (element: Element) => {
    const at = element.getBoundingClientRect();
    return at.height > 0 && at.top >= top && at.top < bottom;
  };
  return shown.flatMap((child) => [...child.querySelectorAll(PARTS)]).find(starts) ?? shown[0];
}

// 新しい版への切り替えをまたいで残す、読んでいた発言。番号と鍵は読み直すと変わるので、中身の指紋（mark）と末尾から数えた位置で探す。
// open は、その発言の中の開閉するボタンの、開いていたか
type KeptPlace = { mark: string; fromEnd: number; offset: number; open: boolean[] };

const toggles = (item: Element) => [...item.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];

// 同じ指紋の発言のうち、末尾から数えた位置が最も近いもの。無ければ -1
function indexOfPlace(items: ConversationFlowProps["items"], place: KeptPlace): number {
  const expected = items.length - place.fromEnd;
  return items.reduce((best, item, i) => (item.mark?.() === place.mark && (best < 0 || Math.abs(i - expected) < Math.abs(best - expected)) ? i : best), -1);
}

// 切り替えの前に読んでいた発言へ戻す。読んだ範囲に無ければ、古い分を読み足して探す。利用者が触れたらやめる
function useKeptPlace(flow: RefObject<HTMLElement | null>, atEndRef: RefObject<boolean>, items: ConversationFlowProps["items"], loadOlder: (() => void) | null, settle: (saved: Anchor) => void): void {
  const latest = useRef(items);
  latest.current = items;
  useEffect(
    () =>
      keepOnSwitch("conversation", (): KeptPlace | null => {
        const children = [...(flow.current?.children ?? [])];
        const top = flow.current === null ? 0 : viewTop(flow.current);
        const index = children.findIndex((child) => child.getBoundingClientRect().bottom > top);
        const [child, item] = [children[index], latest.current[index]];
        if (atEndRef.current || child === undefined || item?.mark === undefined) return null;
        // 位置は、スクロールする所の上端からの距離で覚える（settle と同じ）
        const offset = child.getBoundingClientRect().top - scrollerOf(flow.current!).edge();
        return { mark: item.mark(), fromEnd: children.length - index, offset, open: toggles(child).map((button) => button.ariaExpanded === "true") };
      }),
    [flow, atEndRef],
  );
  const [kept] = useState(() => keptView<KeptPlace>("conversation"));
  const place = useRef(kept);
  useEffect(() => (kept === null ? undefined : onTouched(() => (place.current = null))), [kept]);
  // 戻す発言の数だけ読んでも見つからないとき、さらに読み足した回数。間に増えた発言の分だけ、末尾からの位置がずれる
  const extra = useRef(0);
  useEffect(() => {
    const want = place.current;
    const element = flow.current;
    if (want === null || element === null || items.length === 0) return;
    // 読んだ数が足りない間は、同じ文の別の発言を取り違えないよう、探さずに読み足す
    let index = items.length < want.fromEnd && loadOlder !== null ? -1 : indexOfPlace(items, want);
    if (index < 0) {
      if (items.length >= want.fromEnd) extra.current += 1;
      if (loadOlder !== null && extra.current < 2) return loadOlder();
      // 指紋が変わった（発言の続きが届いた）か、サーバーに無い。末尾からの位置で戻す
      index = Math.max(0, items.length - want.fromEnd);
    }
    place.current = null;
    atEndRef.current = false;
    const child = element.children[index];
    if (child === undefined) return;
    // 開くと中に新しいボタンが出るので、上から順に 1 つずつ開く
    want.open.forEach((open, i) => {
      const button = toggles(child)[i];
      if (open && button?.ariaExpanded === "false") flushSync(() => button.click());
    });
    settle({ find: () => child, offset: want.offset });
    // 読み足した分が届く（items が変わる）たびに探し直す
  }, [items.length, items[0]?.key]);
}

/** 会話の流れの入れ物。末尾に付いているかを見て送り、「新しい発言 N 件」と「古い分を読む」を出し、前に足したとき位置を保つ */
export function ConversationFlow({ label, items, onLoadOlder, followKey, olderLabel, dataState, unseenLabel, toEndLabel, atEndRef: sharedAtEnd, headFirst = false, behind = null, layoutKey = null, children, dock }: ConversationFlowProps) {
  const flowRef = useRef<HTMLOListElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  useEffect(() => (dockRef.current === null ? undefined : keepClearOfToasts(dockRef.current)), []);
  const run = useFrames();
  const hold = useMemo(() => holdWith(run), [run]);
  const keys = useMemo(() => items.map((item) => item.key), [items]);
  const ownAtEnd = useRef(true);
  const atEndRef = sharedAtEnd ?? ownAtEnd;
  const { atEnd, unseen, jumpToEnd } = useFollowTail(flowRef, dockRef, followKey, items, run, hold, atEndRef, headFirst);
  const firstKey = keys[0] ?? null;
  // 古い分を前に足すと決めたか。足した分を描き直す直前に、見えていた最初の単位（末尾から数えた位置）と、その単位の画面の上端からの距離を測り、
  // 描き直した直後に、その単位が同じ距離に戻るようにスクロールを直す（overflow-anchor と、画面の外の単位の高さの見積もりに頼らない）。
  // 頼んだときでなく描き直す直前に測るのは、上へ送って読み足す間も、利用者が送り続けるため
  const olderAsked = useRef(false);
  const loadOlder = (ahead: boolean) => {
    olderAsked.current = true;
    onLoadOlder?.(ahead);
  };
  useLoadAhead(flowRef, firstKey, keys.length, onLoadOlder === null ? null : () => loadOlder(true));

  // 足した後に、覚えた単位を同じ距離に保つ
  const settle = useCallback((saved: Anchor) => {
    const element = flowRef.current;
    if (element === null) return;
    const scroller = scrollerOf(element);
    const edge = () => scroller.edge();
    const child = saved.find(element);
    if (child === undefined) return;
    const correct = () => {
      const gap = child.getBoundingClientRect().top - edge() - saved.offset;
      if (Math.abs(gap) >= 1) scroller.to(scroller.top() + gap);
    };
    hold(scroller, correct);
  }, [hold]);
  const takeOlder = () => {
    const element = flowRef.current;
    if (!olderAsked.current || element === null) return () => {};
    olderAsked.current = false;
    const edge = scrollerOf(element).edge();
    const children = [...element.children];
    const index = children.findIndex((child) => child.getBoundingClientRect().bottom > edge);
    const child = children[index];
    if (child === undefined) return () => {};
    const fromEnd = children.length - index;
    const saved: Anchor = { find: (flow) => flow.children[flow.children.length - fromEnd], offset: child.getBoundingClientRect().top - edge };
    return () => settle(saved);
  };
  useKeptPlace(flowRef, atEndRef, items, onLoadOlder, settle);
  // 末尾に付いていれば末尾のまま、離れていれば、見えていた部分を同じ高さに保つ
  const take = () => {
    if (atEndRef.current) return jumpToEnd;
    const part = flowRef.current === null ? undefined : visiblePart(flowRef.current);
    if (part === undefined) return () => {};
    // settle と同じく、スクロールする所の上端からの距離で覚える
    const offset = part.getBoundingClientRect().top - scrollerOf(flowRef.current!).edge();
    return () => settle({ find: () => part, offset });
  };
  const toLatest = () => {
    jumpToEnd();
    behind?.onLatest();
  };

  return (
    <>
      <KeepPlace watch={layoutKey} take={take} />
      <KeepPlace watch={firstKey} take={takeOlder} />
      {onLoadOlder === null ? null : (
        <p className="nd-chat-older">
          <Button onClick={() => loadOlder(false)}>{olderLabel ?? label}</Button>
        </p>
      )}
      {/* 自分でスクロールする幅では、押せる項目が無くてもキーボードで送れるようにする */}
      <ol ref={flowRef} tabIndex={0} aria-label={label} className="nd-chat-flow" data-state={dataState}>
        {items.map((item) => (
          <Fragment key={item.key}>{item.node}</Fragment>
        ))}
      </ol>
      {children}
      <div ref={dockRef} className="nd-chat-dock">
        <div className="nd-chat-jump">
          <div role="status">
            {behind !== null ? <Button onClick={toLatest}>{behind.label}</Button> : unseen > 0 && unseenLabel !== undefined ? <Button onClick={jumpToEnd}>{unseenLabel(unseen)}</Button> : null}
          </div>
          {atEnd || unseen > 0 || behind !== null ? null : (
            <Button aria-label={toEndLabel} onClick={jumpToEnd}>
              ↓
            </Button>
          )}
        </div>
        {dock}
      </div>
      <div className="nd-chat-end" />
    </>
  );
}
