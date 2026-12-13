import { sprintCodec } from "@nd-factory/contracts/rows/sprints";
import type { StopSprints } from "../projects/index.ts";
import { loadAll, loadProject, projectPk } from "../projects/rows.ts";
import { changeSprint } from "./rows.ts";
import { canceled, isCancelable } from "./state.ts";

// 割り当てを移すプロジェクトの、動いていないレーンを取り消す。動いているレーンは止める口が無いので残す（#576）。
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
      (read) => [...read.lanes.values()].filter((l) => isCancelable(l.row)).map((l) => canceled(l.row, now)),
      { endReason: "project_transferred", ...(log === undefined ? {} : { log }) },
    );
  }
};
