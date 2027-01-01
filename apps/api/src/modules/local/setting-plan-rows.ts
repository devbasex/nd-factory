import { itemFailureOf } from "@nd-factory/contracts/reasons";
import { type SettingPlanChange, settingPlanCodec, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { SecretRow } from "@nd-factory/contracts/rows/secrets";
import { toolLabelOf } from "@nd-factory/contracts/secret-tools";
import type { Clock } from "@nd-factory/core/clock";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Loaded } from "../projects/rows.ts";

// 設定の案の行の書き込みと、断りと会話への文の、案の種類によらない部品

export const failedWith = (code: Parameters<typeof itemFailureOf>[0]): HandlerOutput => ({ result: itemFailureOf(code), writes: [] });

/** 番号の変更を、確定したものにする */
export const withApplied = (row: SettingPlanRow, index: number, over: Pick<SettingPlanChange, "change"> & Partial<Pick<SettingPlanChange, "names">>): SettingPlanRow => ({
  ...row,
  changes: row.changes.map((entry, i) => (i === index ? { ...entry, state: "applied", ...over } : entry)),
});

/** 読んだ案の行を置き換える書き込み */
export const markWrite = (read: Loaded<SettingPlanRow>, next: SettingPlanRow, clock: Clock): TransactItem =>
  replaceRead({ table: "local", codec: settingPlanCodec, read, next: { ...next, updated_at: clock.iso() }, onConflict: "state_mismatch" });

/** 会話への文でのシークレットの呼び方。名前と種類だけで、値も用途も書かない */
export const secretPhrase = ({ name, tool, kind }: Pick<SecretRow, "name" | "tool" | "kind">): string => {
  const label = toolLabelOf({ name, tool });
  return `シークレット「${name}」（${label === null ? "" : `${label}。`}${kind === "env" ? "環境変数" : "ファイル"}）`;
};
