import { createContext, useMemo, useRef, useState } from "react";
import type { RouteId } from "../../routes/route-table.ts";

// チャットモードとミッションモード（docs/nd-factory/mission-mode.md の「切り替え」）。端末ごとの見え方だけの値で秘密を含まないので、
// 左ペインの開閉と同じく localStorage に置き、サインアウトでも消さない。覚えるのは切り替えを押したときだけで、既定はチャットモード

export type Mode = "chat" | "mission";

/** @internal */
export const MODE_KEY = "nd-mode";

type ModeStorage = Pick<Storage, "getItem" | "setItem">;

/** 覚えたモード。無い・読めない・知らない値はチャットモードにする @internal */
export function savedMode(storage: () => ModeStorage): Mode {
  try {
    return storage().getItem(MODE_KEY) === "mission" ? "mission" : "chat";
  } catch {
    return "chat";
  }
}

function save(storage: () => ModeStorage, mode: Mode): void {
  try {
    storage().setItem(MODE_KEY, mode);
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}

/** 会話（R17）は、どちらのモードでもチャットモードの枠で開く。会話を読む画面を 2 つ作らないため */
export const frameModeOf = (mode: Mode, route: RouteId): Mode => (route === "R17" ? "chat" : mode);

export type ModeChoice = {
  mode: Mode;
  // 切り替えを押したときだけ呼ぶ。端末に覚える
  setMode: (mode: Mode) => void;
  // ミッションモードの枠で最後に開いた画面（path と後ろの値）。会話からミッションモードへ戻すときに開く。開いている間だけ覚える
  lastMission: { current: string | null };
};

export const ModeContext = createContext<ModeChoice>({ mode: "chat", setMode: () => {}, lastMission: { current: null } });

const browserStorage = () => window.localStorage;

export function useMode(storage: () => ModeStorage = browserStorage): ModeChoice {
  const [mode, setState] = useState(() => savedMode(storage));
  const lastMission = useRef<string | null>(null);
  return useMemo(
    () => ({
      mode,
      setMode: (next: Mode) => {
        setState(next);
        save(storage, next);
      },
      lastMission,
    }),
    [mode, storage],
  );
}
