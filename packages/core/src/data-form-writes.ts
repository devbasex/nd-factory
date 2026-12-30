import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import { readRow, type RowCodec } from "@nd-factory/contracts/row-codec";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { replaceRead, writeAtomically } from "./conditional-write.ts";
import type { Db } from "./db.ts";
import type { Logger } from "./log.ts";

// 新しい形で行を書いてよいかの決まり（docs/nd-factory/release-channels.md の「データの形を変える順」「1 組だけの仕事が書く形」）。
// stableReads には、どの関数でも stableReadsTo(process.env) を渡す（stable がまだ無い間は制限なし）

/** 書く形を替える途中の行の種類。form は新しい形で書き始めたデータの形の番号、stable は今の stable が読める形の書き手 */
export type FormChange<L> = { readonly form: number; readonly next: RowCodec<L>; readonly stable: RowCodec<L> };

export type FormDeps = { readonly db: Db; readonly stableReads: number; readonly log?: Logger };

// 利用者の行の番号を上げる書き込みが、並んだ書き手に先を越されて外れたときの、読み直しを含む回数
const RAISE_ATTEMPTS = 3;

/** チームで共有する行の書き手。今の stable が読めない間は、stable が読める形で書く */
export function sharedRowCodec<L>(change: FormChange<L>, stableReads: number): RowCodec<L> {
  return change.form <= stableReads ? change.next : change.stable;
}

/**
 * 本人だけの行の書き手。API・定期の仕事・通知の送信・WebSocket のどれも、行を書く前にこれで選ぶ。
 * dev の人は先に番号を上げて新しい形で書く。上げられなければ、共有する行と同じ制限で書く。
 * 利用者の行の version が上がりうるので、同じ処理で利用者の行も書き換えるなら、その行を読む前に呼ぶ
 */
export async function ownRowCodec<L>(deps: FormDeps, userId: string, change: FormChange<L>): Promise<RowCodec<L>> {
  return (await mayWriteOwnForm(deps, userId, change.form)) ? change.next : change.stable;
}

/** 本人だけの行を、番号 form の形で書いてよいか。行の版を変えずに形を替えるとき（欄を別の行へ分けるなど）は、書き手の代わりにこれで選ぶ */
export async function mayWriteOwnForm(deps: FormDeps, userId: string, form: number): Promise<boolean> {
  return (await raiseDataForm(deps, userId, form)) || form <= deps.stableReads;
}

/** 番号が form 以上になったか。読んだ行のままであることを条件に書くので、並んだ書き手がチャンネルを替えるか番号を上げれば読み直す */
async function raiseDataForm({ db, log }: FormDeps, userId: string, form: number): Promise<boolean> {
  const to = DATA_FORMS.writes;
  if (form > to) throw new RangeError(`データの形の番号 ${form} は、今のコードが書く番号 ${to} を超えている`);
  for (let attempt = 0; attempt < RAISE_ATTEMPTS; attempt += 1) {
    const raw = await db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true);
    if (raw === null) return false;
    const read = readRow(userCodec, raw);
    if (!read.ok) throw new Error(`利用者の行の形が合わない: ${read.reason}`);
    const { release_channel = "dev", data_form = 0 } = read.row;
    if (data_form >= form) return true;
    if (release_channel !== "dev") return false;
    const write = replaceRead({ table: "users", codec: userCodec, read: { ...read, raw }, next: { ...read.row, data_form: to }, onConflict: "rebuild" });
    if ((await writeAtomically(db, [write], log)).ok) return true;
  }
  return false;
}
