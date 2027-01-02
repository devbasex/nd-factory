import { lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MfaGoal } from "../screens/shared/mfa-dialog-state.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { routeClientOf } from "./operations.ts";
import { useScreenIo } from "./screen-io.ts";
import { type MfaSummary, type MfaTasks, MfaTasksContext, type StepUp, StepUpContext } from "./step-up.ts";

// 本人の確認のダイアログを、どのページからも開けるようにする（docs/nd-factory/mfa.md の「フロント」）。
// 下のページの書きかけを残すよう、ログインの間に 1 つだけ置く。フィーチャートグル mfa が On の人が開いたときだけ読み込む
const MfaDialog = lazy(async () => ({ default: (await import("../screens/mfa-dialog.tsx")).MfaDialog }));

type Task = { readonly id: number; readonly goal: MfaGoal; readonly settle: ((isDone: boolean) => void)[] };

export function MfaProvider({ deps, state, online, isOn, children }: { deps: AppDeps; state: ReadyState; online: boolean; isOn: boolean; children: ReactNode }) {
  const [client] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  const [task, setTask] = useState<Task | null>(null);
  const now = useRef<Task | null>(null);
  const count = useRef(0);
  const [last, keep] = useState<MfaSummary | null>(null);

  const open = useCallback((goal: MfaGoal): Promise<boolean> => {
    const shown = now.current;
    // 続けて断られた操作は、1 回の確認で一緒に通す。登録などの途中には、重ねて開かない
    if (shown !== null && (shown.goal.kind !== "confirm" || goal.kind !== "confirm")) return Promise.resolve(false);
    return new Promise((resolve) => {
      if (shown !== null) return void shown.settle.push(resolve);
      count.current += 1;
      now.current = { id: count.current, goal, settle: [resolve] };
      setTask(now.current);
    });
  }, []);
  const end = useCallback((isDone: boolean) => {
    const ended = now.current;
    now.current = null;
    setTask(null);
    for (const settle of ended?.settle ?? []) settle(isDone);
  }, []);
  // 開いている間にトグルが Off になったら、やめたのと同じに扱う
  useEffect(() => {
    if (!isOn) end(false);
  }, [isOn, end]);

  const stepUp = useCallback<StepUp>((asked) => open({ kind: "confirm", ...asked }), [open]);
  const tasks = useMemo<MfaTasks>(() => ({ register: (method, methods) => open({ kind: "register", method, methods }), renewCodes: (methods) => open({ kind: "renew", methods }), last, keep }), [open, last]);
  return (
    <StepUpContext value={isOn ? stepUp : null}>
      <MfaTasksContext value={isOn ? tasks : null}>
        {children}
        {task === null || !isOn ? null : (
          <Suspense fallback={null}>
            <MfaDialog key={task.id} goal={task.goal} client={client} io={io} online={online} onEnd={end} />
          </Suspense>
        )}
      </MfaTasksContext>
    </StepUpContext>
  );
}
