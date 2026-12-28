import type { Handler } from "@nd-factory/core/dispatch";
import { supportsFeature } from "../../machines/features.ts";
import type { LocalDeps } from "../deps.ts";
import { keepInputs } from "../inputs.ts";
import { type PauseKind, pausePatch, pauseStart } from "../session-pauses.ts";
import { whenFlagOn } from "../../saas/index.ts";
import { type Change, changeHandler } from "./changes.ts";
import { STATE_MISMATCH, accepted, patched, refuse } from "./rows.ts";

// 一時停止とその再開の操作

// 一時停止と、そこからの再開（docs/nd-factory/session-pause.md）。停止と違って区切らず、つないでいるエディターとターミナルも切らない。
// 残っている渡す前の入力は、一時停止の間に期限を過ぎて消えないよう、添えた画像ごと期限を延ばす
const pauseOrUnpause = (deps: LocalDeps, kind: PauseKind): Change => async (row, ctx, machine) => {
  const start = pauseStart(row, kind);
  if (start === "same") return accepted(row);
  if (start === "refused") return STATE_MISMATCH;
  if (!supportsFeature(machine, "pause")) return refuse(409, "runtime_outdated");
  const patch = pausePatch(row, kind, ctx.clock.iso());
  return accepted({ ...row, ...patch }, [patched(row, patch, ctx.clock.iso()), ...(kind === "pause" ? await keepInputs(ctx.db, deps.images, row, ctx.clock.epochMs()) : [])]);
};

const whenPauseOn = (deps: LocalDeps, kind: PauseKind): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "session_pause", changeHandler(pauseOrUnpause(deps, kind)));

export const pauseHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.pause": whenPauseOn(deps, "pause"),
  "session_containers.unpause": whenPauseOn(deps, "unpause"),
});
