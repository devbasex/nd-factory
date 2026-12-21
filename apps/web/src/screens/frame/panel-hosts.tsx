import { createContext, useLayoutEffect, useRef, useState } from "react";
import type { PanelKindId } from "../../ui/panels.ts";

// パネルの中身の描き先（docs/nd-factory/panel-layout.md の「入れた版と境目のキーボード」）。中身は React の portal でこの要素へ描き、
// 描き先の要素だけを枠か Dockview のパネルへ付け替える。幅が 1024 px を跨いで並べ方が替わっても、中身の部品を作り直さない（会話の状態とフォーカスを保つ）

export type PanelHosts = Readonly<Record<PanelKindId, HTMLElement>>;

/** パネルの種類ごとの描き先。枠が 1 度だけ作る */
export function usePanelHosts(): PanelHosts {
  const [hosts] = useState(() => {
    const hostOf = (kind: PanelKindId) => {
      const host = document.createElement("div");
      // 描き先は並べ方に箱を足さない（ui/ui.css の .nd-slot）
      host.className = "nd-slot";
      host.dataset["panelHost"] = kind;
      return host;
    };
    return { session: hostOf("session"), chat: hostOf("chat"), side: hostOf("side") };
  });
  return hosts;
}

/** 描き先を、この部品の位置へ付ける。onPlaced は、付けた後に 1 度呼ぶ */
export function HostSlot({ host, onPlaced }: { host: HTMLElement; onPlaced?: () => void }) {
  const place = useRef<HTMLDivElement>(null);
  const placed = useRef(onPlaced);
  useLayoutEffect(() => {
    place.current!.append(host);
    // Dockview はパネルの中身の欄をフォーカスできる欄にする。中身の押せない所を押したときに、今のとおりフォーカスを動かさない
    place.current!.closest(".dv-content-container")?.removeAttribute("tabindex");
    placed.current?.();
  }, [host]);
  return <div className="nd-slot" ref={place} />;
}

/** 補助パネルの描き先。パネルの配置で描く幅（1024 px 以上）だけ渡し、ほかの幅では null（補助パネルを会話の中に描く） */
export const SidePanelHostContext = createContext<HTMLElement | null>(null);
