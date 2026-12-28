import { createContext, useLayoutEffect, useRef, useState } from "react";
import { type DockKind, type DockPanelId, dockKindOfPanel, type EditorPanelId, type HostedKindId, isEditorPanelId, isTerminalPanelId, type TerminalPanelId } from "../../ui/panels.ts";
import type { DockPanels } from "./dock-places.ts";

// パネルの中身の描き先（docs/nd-factory/detail/panel-layout.md の「入れた版と境目のキーボード」）。中身は React の portal でこの要素へ描き、
// 描き先の要素だけを枠か Dockview のパネルへ付け替える。幅を跨いで並べ方が替わっても、中身の部品を作り直さない（会話の状態とフォーカスを保つ）

type HostId = DockPanelId | EditorPanelId | TerminalPanelId;

// チャットのタブと文書のパネルは、パネルの中に直に描くので描き先を持たない（screens/frame/panel-layout.tsx の ChatSlot・DocumentSlot）
export type PanelHosts = Readonly<Record<HostedKindId, HTMLElement>> & {
  // 会話の横のパネルとファイルとターミナルのタブの描き先。ファイルとターミナルのタブと承認待ちの詳細と実行の詳細はパネルごとに、初めて求めたときに作る
  dock: (id: HostId) => HTMLElement;
};

/** パネルの種類ごとの描き先。枠が 1 度だけ作る */
export function usePanelHosts(): PanelHosts {
  const [hosts] = useState(() => {
    const hostOf = (kind: HostedKindId | DockKind | "editor" | "terminal") => {
      const host = document.createElement("div");
      // 描き先は並べ方に箱を足さない（ui/styles/panels.css の .nd-slot）
      host.className = "nd-slot";
      host.dataset["panelHost"] = kind;
      return host;
    };
    const docks = new Map<HostId, HTMLElement>();
    const dock = (id: HostId) => {
      const host = docks.get(id) ?? hostOf(isEditorPanelId(id) ? "editor" : isTerminalPanelId(id) ? "terminal" : dockKindOfPanel(id));
      docks.set(id, host);
      return host;
    };
    const fixed = { side: hostOf("side"), session: hostOf("session"), approvals: hostOf("approvals"), documents: hostOf("documents"), page: hostOf("page"), progress: dock("progress"), scenarios: dock("scenarios"), settings: hostOf("settings"), help: hostOf("help") };
    return { ...fixed, dock };
  });
  return hosts;
}

/**
 * 1 つずつ出す幅で、開いているターミナルの描き先を会話の中に付ける口。onShown は、付けた描き先に中身を描かせる。
 * 中身は枠が描き続けるので、幅を跨いでも端末を作り直さない
 */
export const TerminalHostContext = createContext<{ readonly hostOf: (id: TerminalPanelId) => HTMLElement; readonly onShown: (id: TerminalPanelId) => void } | null>(null);

// 描き先を付け替える間に外れたフォーカス。付け替えた後に、同じ要素へ戻す（幅を跨ぐと、描き先が配置の中と外か、配置の形の間を移る）
const leftFocus = new WeakMap<HTMLElement, HTMLElement>();

/** 描き先を、この部品の位置へ付ける。onPlaced は、付けた後に 1 度呼ぶ */
export function HostSlot({ host, onPlaced }: { host: HTMLElement; onPlaced?: () => void }) {
  const place = useRef<HTMLDivElement>(null);
  const placed = useRef(onPlaced);
  useLayoutEffect(() => {
    const focused = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement : (leftFocus.get(host) ?? null);
    leftFocus.delete(host);
    place.current!.append(host);
    if (focused !== null && focused !== document.activeElement && host.contains(focused) && (document.activeElement === document.body || document.activeElement === null)) {
      focused.focus({ preventScroll: true });
    }
    // Dockview はパネルの中身の欄をフォーカスできる欄にする。中身の押せない所を押したときに、今のとおりフォーカスを動かさない
    place.current!.closest(".dv-content-container")?.removeAttribute("tabindex");
    placed.current?.();
    return () => {
      // この位置が外れて描き先が文書から外れる前に、中のフォーカスを覚える
      if (document.activeElement instanceof HTMLElement && host.contains(document.activeElement)) leftFocus.set(host, document.activeElement);
    };
  }, [host]);
  return <div className="nd-slot" ref={place} />;
}

/**
 * 会話の横のパネルの描き先と、それぞれが出している場所（screens/frame/dock-places.ts）。会話の部品が、自分の会話を指すパネルの中身を描く。
 * パネルの配置で描く幅だけ渡し、ほかの幅では null（URL が指すパネルを 1 つ、会話の中に描く）
 */
export const DockPanelsContext = createContext<(DockPanels & { hosts: PanelHosts }) | null>(null);
