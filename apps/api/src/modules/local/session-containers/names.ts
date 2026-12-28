import { sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { cond } from "@nd-factory/core/conditional-write";
import type { Handler } from "@nd-factory/core/dispatch";
import { type Change, changeHandler } from "./changes.ts";
import { STATE_MISMATCH, accepted } from "./rows.ts";

// 名前の変更の操作

// 名前（タイトル）を変える。マシンへの指示を残さず、世代も進めないので、止めたセッションとマシンがつながっていないセッションも変えられる。
// 名前は外せない（形が空の名前を断る）。削除の途中は断る。同じ名前の 2 回目は何も書かない
const rename: Change = (row, ctx, _machine, { name }) => {
  if (row.state === "deleting") return STATE_MISMATCH;
  if (name === undefined || row.name === name) return accepted(row);
  return accepted(row, [
    {
      table: "local",
      op: "update",
      key: sessionContainerKey(row),
      update: [{ kind: "set", path: "name", value: name }, { kind: "set", path: "updated_at", value: ctx.clock.iso() }, { kind: "increment", path: "version", by: 1 }],
      condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
      onConflict: "state_mismatch",
    },
  ]);
};

export const nameHandlers = (): Readonly<Record<string, Handler>> => ({
  "session_containers.rename": changeHandler(rename),
});
