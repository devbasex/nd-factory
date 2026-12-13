import { type PlanRow, PLANS } from "@nd-factory/contracts/data";
import { readRow, rowReplaceOf, type Stored } from "@nd-factory/contracts/row-codec";
import { usageMonthCodec, type UsageMonthRow } from "@nd-factory/contracts/rows/teams";
import type { Clock } from "./clock.ts";
import { putIfAbsent, replaceIfVersion, rowToCreate, type TransactItem } from "./conditional-write.ts";
import type { Row, StoredRow } from "./db.ts";
import type { Id } from "./ids.ts";

// 使える量の判定（docs/nd-factory/detail/sprints.md の「決めたことと理由」、I8・I15）。プランの名前で分けず、プランの行の値だけで決める。
// 金額は通貨つきの最小単位の整数で、違う通貨の値どうしを比べない（換算しない）

export type Money = NonNullable<PlanRow["monthly_cap"]>;
export type Place = PlanRow["places"][number];
export type Inference = PlanRow["inference"][number];

// 判定の時点。始める（スプリントを始める）・割り当てる（レーンを動かす場所へ割り当てる）・区間の境（次の区間を起こす）
export type UsageMoment = "start" | "assign" | "segment_boundary";

export type UsageInput = {
  readonly moment: UsageMoment;
  readonly place: Place;
  // サービスが推論の手段を持たない手元のマシンでは null（照らさない）
  readonly inference: Inference | null;
  // チームの今月の使った額
  readonly used: Money;
  // チームの持ち主が決めた月の上限額。決めていなければ null（プランの行の既定を使う）
  readonly cap: Money | null;
  // 同時に動くレーンの数
  readonly runningLanes: number;
};

export type UsageReason = "monthly_cap_reached" | "place_not_allowed" | "inference_not_allowed" | "concurrency_full" | "currency_mismatch";

// waitable は待てば解けるか（上限額を変えるか月が替わる・動いているレーンが終わる）
export type UsageVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: UsageReason; readonly waitable: boolean };

const ALLOWED: UsageVerdict = Object.freeze({ allowed: true });

function deny(reason: UsageReason, waitable: boolean): UsageVerdict {
  return { allowed: false, reason, waitable };
}

// 上限額に当たるか。上限額はチームが決めた値、無ければプランの行の既定。どちらも無ければ照らさない
function capVerdict(input: UsageInput, plan: PlanRow, waitable: boolean): UsageVerdict {
  const cap = input.cap ?? plan.monthly_cap;
  if (cap === null) return ALLOWED;
  if (cap.currency !== input.used.currency) return deny("currency_mismatch", false);
  return input.used.amount_minor >= cap.amount_minor ? deny("monthly_cap_reached", waitable) : ALLOWED;
}

export function judgeUsage(input: UsageInput, plan: PlanRow): UsageVerdict {
  switch (input.moment) {
    case "start":
      if (!plan.places.includes(input.place)) return deny("place_not_allowed", false);
      if (input.inference !== null && !plan.inference.includes(input.inference)) return deny("inference_not_allowed", false);
      // 始める時点では、待っても解けない（持ち主が上限額を変えるまで始めない）
      return capVerdict(input, plan, false);
    case "assign":
      // 上限なしの行（concurrency が null）は照らさない
      if (plan.concurrency !== null && input.runningLanes >= plan.concurrency) return deny("concurrency_full", true);
      return ALLOWED;
    case "segment_boundary":
      return capVerdict(input, plan, true);
  }
}

function planNamed(name: string): PlanRow {
  const plan = PLANS.find((p) => p.name === name);
  if (plan === undefined) throw new RangeError("料金プランの行が無い");
  return plan;
}

// チームの行が持つプランの名前で判定する
export const judgeTeamUsage = (input: UsageInput, planName: string): UsageVerdict => judgeUsage(input, planNamed(planName));

// 同時に動くレーンの数の上限。上限なしなら null。並んだ割り当てが同じ 1 枠を取らないよう、呼び手は枠の書き込みの条件に使う
export const laneLimitOf = (planName: string): number | null => planNamed(planName).concurrency;

// 読んだ行に保存してあった列の値（readRow の stored と同じ。列が無ければ absent）
function storedColumn(raw: StoredRow, column: string): Stored {
  return Object.hasOwn(raw, column) && raw[column] !== undefined ? { kind: "value", value: raw[column] } : { kind: "absent" };
}

// 書いた行（putIfAbsent・replaceIfVersion の item）を読み手の見る形にする。書き手の誤りでなければ通る
function usageRowOf(written: Row | undefined): UsageMonthRow {
  const read = readRow(usageMonthCodec, written);
  if (!read.ok) throw new RangeError(`組んだ月の使った量の行を読めない（${read.reason}）`);
  return read.row;
}

export type UsageAddResult = { readonly ok: true; readonly item: TransactItem; readonly row: UsageMonthRow } | { readonly ok: false; readonly onConflict: "state_mismatch" };

// チームの月の使った量の行（db-teams の TEAM#<チーム> / USAGE#<UTC の年月>）へ費用を足した行全体を組む（docs/nd-factory/detail/core.md の行の書き手の決定 5）。
// current はハンドラーがその月の行を強い整合で読み、行の版の読み手で今の形にした値（無ければ null）。
// 行が無ければ足した行の putIfAbsent、あれば読んだ行に保存してあった version と incarnation を条件にした replaceIfVersion で、どちらも onConflict: "rebuild"
// （並んだ加算に外れたら dispatch がハンドラーを呼び直し、読み直して足し直す）。通貨が違えば書き込みを組まずに state_mismatch（換算しない）。
// row は足した後の行で、使える量の判定に使う（確定した値と同じ）
export function usageAddItem(current: { readonly raw: StoredRow; readonly row: UsageMonthRow } | null, team: Id<"team">, cost: Money, clock: Clock): UsageAddResult {
  if (!Number.isInteger(cost.amount_minor) || cost.amount_minor < 0) throw new RangeError("費用は 0 以上の整数の最小単位");
  if (current === null) {
    // 読んだ行が無いときだけ時計から年月を決める。読みと組みの間に月が替わって前の月の行が作られていても、putIfAbsent が外れ、組み直しで読み直す
    const month = clock.iso().slice(0, 7);
    const item = putIfAbsent({
      table: "teams",
      item: rowToCreate(usageMonthCodec, { team_id: team, month, used_amount_minor: cost.amount_minor, used_currency: cost.currency, version: 1 }),
      onConflict: "rebuild",
    });
    return { ok: true, item, row: usageRowOf(item.item) };
  }
  const read = current.row;
  // 年月は読んだ行のものを使う（読んだ後に月が替わっても、読んだ行の鍵の行へ足す。時計から取り直すと読んだ行と別の月の行を組む）
  if (read.team_id !== team) throw new RangeError("読んだ行がこのチームの行でない");
  if (read.used_currency !== cost.currency) return { ok: false, onConflict: "state_mismatch" };
  const next: UsageMonthRow = { ...read, used_amount_minor: read.used_amount_minor + cost.amount_minor };
  const item = replaceIfVersion({
    table: "teams",
    item: rowReplaceOf(usageMonthCodec, current.raw, next) as Row,
    version: read.version,
    incarnation: read.incarnation,
    expect: { version: storedColumn(current.raw, "version"), incarnation: storedColumn(current.raw, "incarnation") },
    onConflict: "rebuild",
  });
  return { ok: true, item, row: usageRowOf(item.item) };
}
