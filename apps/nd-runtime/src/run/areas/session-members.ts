import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

/** チームのメンバーの一覧をハートビートで求め、動いているセッションに置く（docs/nd-factory/detail/session-claude.md の「チームのメンバーの一覧」） */
export function createArea({ sessions: { manager } }: RunContext): RunArea {
  return {
    heartbeat: () => ({ session_members: manager.membersAsk() }),
    // 項目が無いのは、変わっていないか、API が読めなかった回である。覚えた一覧を残し、置けていないものだけを試し直す
    heard: ({ session_members }, heard) => manager.placeSessionMembers(session_members ?? [], heard),
  };
}
