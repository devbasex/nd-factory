import type { NdfSettingDefinition, NdfSettingRule, NdfWritableScope } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { redact } from "./redact.ts";

// ndf設定のキーを、フロントから変えられるか（docs/nd-factory/detail/ndf-settings.md の「守り」）。フロント・API・nd ランタイムが同じ規則で断る。
// フロントでも動くよう node: の組み込みを読まない

export type NdfSettingRefusal = "ndf_setting_not_allowed" | "ndf_setting_invalid";

/** 変えてよい区分。知らない区分を足されても、黙って書けるようにしない */
const WRITABLE_CLASS = "normal";

/** 値の形のほかの守りを通るキーか。値がオブジェクトのキーも通すので、一般の入力では isNdfSettingWritable を使う */
export function isNdfSettingOpen(definition: NdfSettingDefinition | undefined, scope: NdfWritableScope): definition is NdfSettingDefinition {
  return definition !== undefined && definition.class === WRITABLE_CLASS && definition.settable === true && definition.managed === undefined && !definition.pending && definition.scopes.includes(scope);
}

/** そのスコープで、このキーをフロントから変えられるか。定義に無いキーと、1 つの欄で表せない形のキーは変えられない */
export function isNdfSettingWritable(definition: NdfSettingDefinition | undefined, scope: NdfWritableScope): definition is NdfSettingDefinition & { rule: NdfSettingRule } {
  return isNdfSettingOpen(definition, scope) && definition.rule !== undefined;
}

/** 断る理由。書いてよければ null。`value` は値の JSON の文字列で、null は削除 */
export function ndfSettingRefusal(definition: NdfSettingDefinition | undefined, scope: NdfWritableScope, value: string | null): NdfSettingRefusal | null {
  if (!isNdfSettingWritable(definition, scope)) return "ndf_setting_not_allowed";
  if (value === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return "ndf_setting_invalid";
  }
  // 秘密の形に当たる値は、伏せると変わる
  return redact(parsed) === parsed && z.fromJSONSchema(definition.rule).safeParse(parsed).success ? null : "ndf_setting_invalid";
}

/** 値の JSON の文字列 2 つが、同じ値か（フロントで見ていた値と今の値を比べる。書き方の違いを見ない） */
export function sameNdfValue(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}
