import type { OsNotifier } from "./os-notice.ts";
import { DETACH_LOCK } from "./detach-record.ts";
import { type RestDeps, stopMachine } from "./pc-stops.ts";
import { removeCarryWaits } from "./session-carry-wait.ts";
import { lockOwnerAlive } from "./state.ts";

// 登録を解除された PC を止める（docs/nd-factory/pc-stop.md の「無くした・壊れた PC」の「後で見つかったとき」）。
// すべてのセッションを強制で止め、止めた印を残す。未保存の変更が残っているかもしれないので、PC のデータは消さない

export const DELETED_HINT = "このPC の登録は解除されています。セッションを止め、何も起動しません。残っている変更を確認してから nd-factory のものを削除するには、ターミナルで nd-runtime detach を実行してください";

const TRIES = 3;
const RETRY_MS = 10_000;

/** 止める。Docker を呼べなければ少し待って試し直す。`notify` は、解除を初めて知ったときだけ渡す */
export async function stopDeletedMachine(deps: RestDeps, notify?: OsNotifier): Promise<void> {
  // 切り離している間は、PC が自分で登録を解除した。残りはそちらが消す
  if (await lockOwnerAlive(deps.dir, DETACH_LOCK)) return;
  // 要求を送れないので、再開用のコピーは送れない。待たずに止める
  await removeCarryWaits(deps.dir);
  void notify?.("nd-factory", DELETED_HINT).catch(() => undefined);
  for (let i = 0; i < TRIES; i += 1) {
    if (i > 0) await deps.wait(RETRY_MS);
    if ((await stopMachine(deps, { force: true, from: "front" })) === 0) return;
  }
}
