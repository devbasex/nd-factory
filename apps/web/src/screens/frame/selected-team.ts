import { useCallback, useEffect, useState } from "react";
import { type ScreenDevice, STATE_TARGET } from "../../app/device-view.ts";

/** 設定の「チーム」でチームを替えたときに、ヘッダーで選ぶチーム。「すべてのチーム」のままなら替えない（セッションの一覧が急に絞られるため） */
export const headerAfterSettings = (selected: string | null, opened: string): string | null => (selected === null ? null : opened);

/** ヘッダーでチームを選んだときに、設定の「チーム」が移る先。「すべてのチーム」か、開いているチームを選んだなら移らない（null） */
export const settingsAfterHeader = (picked: string | null, opened: string): string | null => (picked === null || picked === opened ? null : picked);

// ヘッダーで選んだチーム。見え方だけの選びなので、URL でなく端末に残す（web-routes.md の「ナビゲーション」）。
// null は「すべてのチーム」。端末のデータを使えないときは、開いている間だけ覚える
export function useSelectedTeam(device: ScreenDevice | null): readonly [string | null, (teamId: string | null) => void] {
  // undefined は、この画面でまだ選んでいない
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [stored, setStored] = useState<string | null>(null);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    void device.readSnapshot("selected-team", STATE_TARGET).then(
      (found) => {
        const value = found.kind === "value" ? (found.value as { team_id?: unknown } | null) : null;
        if (alive && typeof value?.team_id === "string") setStored(value.team_id);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [device]);
  useEffect(() => {
    if (device !== null && picked !== undefined) void device.remember("selected-team", { team_id: picked });
  }, [device, picked]);
  const select = useCallback((teamId: string | null) => setPicked(teamId), []);
  return [picked === undefined ? stored : picked, select];
}
