import type { FieldsShape, OperationDef } from "@nd-factory/contracts/operation";
import { operationByName } from "@nd-factory/contracts/operations";
import { z } from "zod";
import type { MessageKey } from "../../i18n/translate.ts";

// 入力欄の値を、操作の定義が持つ入力欄の形（fields）で検査し、外れた入力欄ごとに文言のキーを返す（#28 の設計の決定 4）。
// 上限の値は操作の定義だけに置き、ここにも翻訳のファイルにも写さない

type FailureKind = "required" | "tooLong" | "tooShort" | "tooMany" | "tooFew" | "invalid";

export type FieldErrors = Readonly<Record<string, MessageKey>>;

export type FieldsCheck = { ok: true; value: unknown } | { ok: false; errors: FieldErrors } | { ok: false; screenError: true };

// zod の issue の種類を外れ方へ当てる。zod 4 の issue は入力の値を持たないので、外れた項目の値（value）を呼び手から受ける
/** @internal */
export function failureKindOf(issue: z.core.$ZodIssue, value: unknown): FailureKind {
  const empty = value === undefined || value === "";
  switch (issue.code) {
    case "invalid_type":
      return empty ? "required" : "invalid";
    case "invalid_union":
      // 判別つきの union の判別の値が無いときも、必須の欄の空として扱う
      return empty ? "required" : "invalid";
    case "too_big":
      if (issue.origin === "string") return "tooLong";
      if (issue.origin === "array") return "tooMany";
      return "invalid";
    case "too_small":
      if (issue.origin === "string") return value === "" && Number(issue.minimum) === 1 ? "required" : "tooShort";
      if (issue.origin === "array") return "tooFew";
      return "invalid";
    default:
      return "invalid";
  }
}

// 入力欄の名前の集合。判別つきの union は、どの枝の項目も入力欄に数える
function fieldNamesOf(fields: FieldsShape): ReadonlySet<string> {
  const objects = fields instanceof z.ZodDiscriminatedUnion ? (fields.options as readonly z.ZodObject[]) : [fields as z.ZodObject];
  return new Set(objects.flatMap((o) => Object.keys(o.shape)));
}

// 文言のキーは fields.<操作の名前の . を _ にしたもの>.<項目>.<外れ方>。キーの有無は翻訳のファイルの検査が見る
function fieldKey(operation: string, field: string, kind: FailureKind): MessageKey {
  return `fields.${operation.replaceAll(".", "_")}.${field}.${kind}` as MessageKey;
}

const valueAt = (values: unknown, field: string): unknown =>
  typeof values === "object" && values !== null ? (values as Record<string, unknown>)[field] : undefined;

// 操作の fields で検査する。外れた入力欄ごとに最初の外れのキーを返し、issue の path が入力欄に当たらなければフロントの誤りとして返す。
// lookup は操作を引く関数で、既定はスキーマの正本の操作の一覧
export function checkFields(
  operation: string,
  values: unknown,
  lookup: (name: string) => OperationDef | undefined = operationByName,
): FieldsCheck {
  const fields = lookup(operation)?.fields ?? null;
  if (fields === null) throw new TypeError(`入力欄の形を持たない操作: ${operation}`);
  const parsed = fields.safeParse(values);
  if (parsed.success) return { ok: true, value: parsed.data };
  const names = fieldNamesOf(fields);
  const errors: Record<string, MessageKey> = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if (typeof field !== "string" || !names.has(field)) return { ok: false, screenError: true };
    errors[field] ??= fieldKey(operation, field, failureKindOf(issue, valueAt(values, field)));
  }
  return { ok: false, errors };
}

// 検査の結果を、欄ごとの文言にする。外れが無ければ null。フロントの誤りは空（どの欄にも文言を出さないが、null ではないので送らない）
export function fieldErrorsOf(checked: FieldsCheck): FieldErrors | null {
  if (checked.ok) return null;
  return "errors" in checked ? checked.errors : {};
}

// 外れた最初の入力欄（フォームの並び順）へフォーカスを移す。文言は入力欄の aria-describedby で読ませる
/** @internal */
export function focusFirstError(form: HTMLFormElement, errors: FieldErrors): void {
  for (const element of Array.from(form.elements)) {
    const name = element.getAttribute("name");
    if (name !== null && Object.hasOwn(errors, name) && element instanceof HTMLElement) {
      element.focus();
      return;
    }
  }
}
