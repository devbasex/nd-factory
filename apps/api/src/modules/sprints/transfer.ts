import { sprintCodec } from "@nd-factory/contracts/rows/sprints";
import type { StopSprints } from "../projects/index.ts";
import { loadAll, loadProject, projectPk } from "../projects/rows.ts";
import { changeSprint } from "./rows.ts";
import { canceling } from "./state.ts";

// 割り当てを移すプロジェクトの、終わっていないレーンを取り消す。動いているレーンはマシンに止めさせ、止まったと届いてから取り消しになる。
// 何度呼んでも同じ結果になり、外れた分は定期の処理の次の回が続ける
export const stopTransferSprints: StopSprints = async (db, at, now, log) => {
  const open = (await loadAll(db, sprintCodec, projectPk(at.project_id), "SPRINT#", "sprints")).filter((s) => s.row.ended_at === undefined);
  // 一覧を読んだ後も同じ移しの途中なら、一覧のスプリントはどれも移しの前に始まっている（移す間は始められない）。
  // 違えば、移しが終わった後に始まったスプリントかもしれないので、何も止めない
  if ((await loadProject(db, at.project_id))?.row.transfer_in_progress !== at.transfer_id) return;
  for (const { row } of open) {
    await changeSprint(
      db,
      row,
      now,
      (read) => canceling([...read.lanes.values()].map((l) => l.row), "project_transferred", now),
      { endReason: "project_transferred", ...(log === undefined ? {} : { log }) },
    );
  }
};
