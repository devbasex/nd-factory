import type { GuideMode } from "@nd-factory/contracts/values";
import type { Locale } from "./locales.ts";
import { en, ja } from "./messages.generated.ts";

// 翻訳の引き当て。キーの型は原文の日本語の翻訳のファイルから作り、無いキーは型検査で落ちる

type Leaves<T> = {
  [K in keyof T & string]: T[K] extends string ? K : `${K}.${Leaves<T[K]>}`;
}[keyof T & string];

// 複数の形の接尾辞は引き当てが選ぶので、呼ぶ側のキーからは落とす
type WithoutPlural<K extends string> = K extends `${infer Base}_${"zero" | "one" | "two" | "few" | "many" | "other"}`
  ? Base
  : K;

// beginner の区切りは、同じキーに重ねるビギナーモードの文なので、呼ぶ側のキーにしない
export type MessageKey = WithoutPlural<Leaves<Omit<typeof ja, "beginner">>>;

/** 説明を持つ専門の語。表は翻訳のファイルの terms */
export type TermId = keyof typeof ja.terms;
export const TERM_IDS = Object.keys(ja.terms) as TermId[];

export type Translator = (key: MessageKey, params?: Record<string, string | number>) => string;

const MESSAGES: Record<Locale, unknown> = { ja, en };

function lookup(messages: unknown, key: string): string | undefined {
  let node = messages;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, part)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === "string" ? node : undefined;
}

const TERM_PARAM = "term_";
const pairedTerm = (messages: unknown, name: string): string | undefined => (name.startsWith(TERM_PARAM) ? lookup(messages, `terms.${name.slice(TERM_PARAM.length)}.paired`) : undefined);

// 理由のコードの文のキー。表に無いコードは汎用の文にし、コードの文字列をそのまま出さない
export function reasonKey(code: string): MessageKey {
  return (Object.hasOwn(ja.errors.reason, code) ? `errors.reason.${code}` : "errors.reason.unknown") as MessageKey;
}

// 料金プランの名前の文のキー。表に無ければ null
export function planKey(plan: string): MessageKey | null {
  return Object.hasOwn(ja.plans, plan) ? (`plans.${plan}` as MessageKey) : null;
}

// 送る列に入る操作の名前の文のキー。表に無い操作は汎用の文にし、操作の名前をそのまま出さない
export function operationKey(operation: string): MessageKey {
  const name = operation.replaceAll(".", "_");
  return `operations.${Object.hasOwn(ja.operations, name) ? name : "unknown"}` as MessageKey;
}

// 操作の入力欄の名前の文のキー。表に無い欄は null にし、欄の名前をそのまま出さない
export function fieldLabelKey(operation: string, field: string): MessageKey | null {
  const name = operation.replaceAll(".", "_");
  const fields: Record<string, { label?: unknown }> | undefined = Object.hasOwn(ja.fields, name) ? (ja.fields as Record<string, Record<string, { label?: unknown }>>)[name] : undefined;
  return fields !== undefined && Object.hasOwn(fields, field) && typeof fields[field]?.label === "string" ? (`fields.${name}.${field}.label` as MessageKey) : null;
}

// シークレットの登録で選ぶツールの、案内の文のキー。一覧にあるツールの文がそろっていることは、テストが照らす
export function secretToolKey(id: string, part: "how" | "scope" | "reason"): MessageKey {
  return `screens.secrets.tools.items.${id}.${part}` as MessageKey;
}

// ビギナーモードでは、beginner の区切りに同じキーがあればその文を、無ければ今の文を引く（docs/nd-factory/beginner-mode.md の「変わるもの」）。
// 文の {{term_<語>}} には、並べて書く言い方を差し込む
export function createTranslator(locale: Locale, guideMode: GuideMode = "standard"): Translator {
  const messages = MESSAGES[locale];
  const layers = guideMode === "beginner" ? [(messages as { beginner?: unknown }).beginner, messages] : [messages];
  const plurals = new Intl.PluralRules(locale);
  return (key, params = {}) => {
    const count = params["count"];
    const forms = typeof count === "number" ? [`${key}_${plurals.select(count)}`, `${key}_other`, key] : [key];
    const text = layers.flatMap((layer) => forms.map((form) => lookup(layer, form))).find((found) => found !== undefined) ?? key;
    return text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => String(params[name] ?? pairedTerm(messages, name) ?? whole));
  };
}
