import { z } from "zod";

// 上限に当たったときの数の形（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」）。
// 失敗の結果（item-failure.ts）・要求全体の誤り（reasons.ts）・断った結果（refusal.ts）が、同じ形を使う

const amount = z.number().nonnegative();

// 今の値と上限。percent は上限に対する割合で、上限はいつも 100
export const overLimit = z.strictObject({ now: amount, limit: amount, unit: z.enum(["items", "bytes", "MB", "GB", "percent"]) });

// 待っても通らない上限（理由の表で ground が capacity のもの）で断ったときの、今の値・上限・減らし方。
// 減らし方の split は分けて送る、remove は使わないものを削除する、stop は使っていないものを止めるか閉じる、shrink は中身を小さくする、raise は使った分を減らせないので上限を上げる
export const capacity = overLimit.extend({ reduce: z.enum(["split", "remove", "stop", "shrink", "raise"]) });

export type Capacity = z.infer<typeof capacity>;

type CapacityRule = { readonly reduce: Capacity["reduce"]; readonly units: readonly [Capacity["unit"], ...Capacity["unit"][]] };

// 理由の表で ground が capacity の理由と、表の終わりの 2 つの断る所ごとの、減らし方と、今の値・上限を出す単位。行の無い理由は packages/contracts/test/refusal.test.ts が落とす。
// 今の値は、足す前に断る上限では今ある数（上限と同じか、上限を下げた後なら超える）、送られたものか読んだものを見て断る上限では、その数か大きさ（上限を超える）にする。
// 全部を数える前に断る所では、分かっている下限を出す。実際の値はそれより大きいことがある
export const CAPACITY_RULES = {
  too_many_items: { reduce: "split", units: ["items"] },
  allowed_domain_limit: { reduce: "remove", units: ["items"] },
  local_browser_limit: { reduce: "remove", units: ["items"] },
  machine_limit_reached: { reduce: "remove", units: ["items"] },
  mfa_method_limit: { reduce: "remove", units: ["items"] },
  developer_mode_limit: { reduce: "stop", units: ["items"] },
  // 今の値は、上限を超えた所までに数えたリポジトリの数（下限）
  github_repositories_too_many: { reduce: "remove", units: ["items"] },
  plugin_limit: { reduce: "remove", units: ["items"] },
  // 大きさの上限はバイト、ファイルと中身の数の上限は件で出す。設定のファイルの数は、上限を超えた所で読むのをやめるので下限になる。
  // GitHub が木を途中で切ったときは全部の数が分からないので、上限は GitHub が返した件数、今の値はそれより 1 多い数（下限）にする
  plugin_too_large: { reduce: "shrink", units: ["bytes", "items"] },
  connector_tools_too_large: { reduce: "remove", units: ["bytes"] },
  too_many_projects: { reduce: "remove", units: ["items"] },
  too_many_secrets: { reduce: "remove", units: ["items"] },
  account_group_limit: { reduce: "remove", units: ["items"] },
  value_too_long: { reduce: "shrink", units: ["bytes"] },
  // 書き込みの数でなく、所属するチームの数と、1 回の退会で抜けられるチームの数で出す
  too_many_teams: { reduce: "remove", units: ["items"] },
  session_containers_full: { reduce: "remove", units: ["items"] },
  terminal_limit: { reduce: "stop", units: ["items"] },
  document_too_large: { reduce: "shrink", units: ["bytes"] },
  // 金額は通貨と離せないので、上限額に対する使った額の割合で出す（端数は切り捨て、上限額が 0 なら 100）
  monthly_cap_reached: { reduce: "raise", units: ["percent"] },
  // ここから下は理由の表に無い。どちらも too_many_changes を結果か進みの中で返すが、減らし方が違うので、断る所ごとに分ける
  // 設定の取り込み。今の値は、案に入れた変更と、上限で確かめずに残した変更を足した数
  setting_import_changes: { reduce: "split", units: ["items"] },
  // つながっている PC の切り離し。今の値は、PC に残っている変更の数
  machine_detach_changes: { reduce: "remove", units: ["items"] },
} as const satisfies Readonly<Record<string, CapacityRule>>;

export type CapacityCode = keyof typeof CAPACITY_RULES;
export type CapacityUnit<C extends CapacityCode> = (typeof CAPACITY_RULES)[C]["units"][number];

/** 断るときに返す、今の値・上限・減らし方。減らし方と単位は表から引く。単位が 2 つある理由だけ、初めの単位でないときに unit を渡す */
export function capacityFor<C extends CapacityCode>(code: C, now: number, limit: number, unit: CapacityUnit<C> = CAPACITY_RULES[code].units[0]): Capacity {
  return { now, limit, unit, reduce: CAPACITY_RULES[code].reduce };
}
