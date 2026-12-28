import { lazy, Suspense } from "react";
import { Loading } from "../../ui/loading.tsx";
import type { TerminalScreenProps } from "./terminal-screen.tsx";

// ターミナルパネルに置く端末の表示。xterm.js と追加の部品は、初めて描くときに読む。まだどのページからも呼ばない（つなぐのは #2978）

const TerminalScreen = lazy(async () => ({ default: (await import("./terminal-screen.tsx")).TerminalScreen }));

/** @internal */
export function TerminalDisplay(props: TerminalScreenProps) {
  return (
    <Suspense fallback={<Loading />}>
      <TerminalScreen {...props} />
    </Suspense>
  );
}
