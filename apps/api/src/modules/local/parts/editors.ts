import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { editorInstructions, type EditorMachine, hasPendingEditors, sessionEditorsHandlers } from "../editors.ts";

type MachineRoutes = {
  // セッションのエディター（editors.ts）。nd ランタイム用のチケットを作って 1 回だけ渡す。行ごとに自分で書く
  readonly editorInstructions: (db: Db, machine: EditorMachine, nowMs: number) => Promise<SessionEditorInstruction[]>;
  readonly hasPendingEditors: typeof hasPendingEditors;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  editorInstructions: (db, machine, nowMs) => editorInstructions(deps.editors, db, machine, nowMs, deps.log),
  hasPendingEditors,
});

export const handlers = (deps: LocalDeps) => sessionEditorsHandlers(deps);

export const TARGETLESS_OPERATIONS = ["session_editors.open", "session_editors.close", "session_editors.extend"] as const;
