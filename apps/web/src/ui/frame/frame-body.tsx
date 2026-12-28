import type { ReactNode } from "react";
import type { RoutedKind } from "../panels.ts";

// パネルとタブの本文の欄。本文の上の帯（banner）と、読み飛ばしの行き先（#main）は、URL が指す欄（owner）だけが持つ
export function FrameBody({ owner, banner, panel, children }: { owner: boolean; banner: ReactNode; panel?: RoutedKind; children: ReactNode }) {
  return (
    <div className="nd-body">
      {owner ? banner : null}
      <main id={owner ? "main" : undefined} tabIndex={-1} data-panel-main={panel}>
        {children}
      </main>
    </div>
  );
}
