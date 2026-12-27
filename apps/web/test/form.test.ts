// @vitest-environment jsdom
import { defineOperation, itemWith, okItem, type OperationDef } from "@nd-factory/contracts/operation";
import { operationByName, OPERATIONS } from "@nd-factory/contracts/operations";
import { idOf } from "@nd-factory/contracts/ids";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { checkFields, failureKindOf, focusFirstError } from "../src/screens/shared/form.ts";
import { errorsOf } from "../src/screens/shared/settings-parts.tsx";

// 入力欄の形を持つ作り物の操作。本番の操作と同じ defineOperation で組む
const REVIEW_FIELDS = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("approved") }),
  z.strictObject({ answer: z.literal("request_changes"), reason: z.string().min(1).max(10) }),
]);
const PROFILE_FIELDS = z.strictObject({
  name: z.string().min(1).max(5),
  code: z.string().min(3).max(8).optional(),
  tags: z.array(z.string()).min(1).max(2),
  email: z.email(),
});

const reviewAnswer = defineOperation({
  name: "fixture_reviews.answer",
  features: ["F1"],
  access: "write",
  delegationKind: "run",
  idempotencyKey: true,
  fields: REVIEW_FIELDS,
  item: itemWith(REVIEW_FIELDS, { review_id: idOf("apr"), idempotency_key: z.uuid() }),
  sameTarget: "item",
  result: okItem(z.strictObject({ review_id: idOf("apr") })),
  owner: "#28",
});
const profileUpdate = defineOperation({
  name: "fixture_profiles.update",
  features: ["F1"],
  access: "write",
  delegationKind: "run",
  fields: PROFILE_FIELDS,
  item: itemWith(PROFILE_FIELDS, { profile_id: idOf("usr") }),
  sameTarget: "item",
  result: okItem(z.strictObject({ profile_id: idOf("usr") })),
  owner: "#28",
});
const FIXTURES = new Map<string, OperationDef>([reviewAnswer, profileUpdate].map((op) => [op.name, op as OperationDef]));
const lookup = (name: string) => FIXTURES.get(name);

const VALID = { name: "abcde", tags: ["a"], email: "ops@example.com" };

describe("checkFields", () => {
  it("形に合う値は、検査した値を返す", () => {
    expect(checkFields("fixture_profiles.update", VALID, lookup)).toEqual({ ok: true, value: VALID });
    expect(checkFields("fixture_reviews.answer", { answer: "approved" }, lookup)).toEqual({ ok: true, value: { answer: "approved" } });
  });

  it("上限を 1 つ超える値と空の必須の欄は、その項目のキーを返す", () => {
    const r = checkFields("fixture_profiles.update", { name: "abcdef", tags: ["a", "b", "c"] }, lookup);
    expect(r).toEqual({
      ok: false,
      errors: {
        name: "fields.fixture_profiles_update.name.tooLong",
        tags: "fields.fixture_profiles_update.tags.tooMany",
        email: "fields.fixture_profiles_update.email.required",
      },
    });
  });

  it("形式の決まった欄の空文字は、設計の当て方の表のとおり invalid にする", () => {
    expect(checkFields("fixture_profiles.update", { ...VALID, email: "" }, lookup)).toEqual({
      ok: false,
      errors: { email: "fields.fixture_profiles_update.email.invalid" },
    });
  });

  it("上限と下限のちょうどは通る", () => {
    expect(checkFields("fixture_profiles.update", { ...VALID, name: "a", code: "abc", tags: ["a", "b"] }, lookup).ok).toBe(true);
    expect(checkFields("fixture_profiles.update", { ...VALID, code: "abcdefgh" }, lookup).ok).toBe(true);
  });

  it("欄の無い必須の項目・空の配列・下限の外は、それぞれのキーを返す", () => {
    const r = checkFields("fixture_profiles.update", { code: "ab", tags: [], email: "x" }, lookup);
    expect(r).toEqual({
      ok: false,
      errors: {
        name: "fields.fixture_profiles_update.name.required",
        code: "fields.fixture_profiles_update.code.tooShort",
        tags: "fields.fixture_profiles_update.tags.tooFew",
        email: "fields.fixture_profiles_update.email.invalid",
      },
    });
  });

  it("判別つきの union（差し戻しの理由）で例外にならず、理由欄のキーを返す", () => {
    const key = "fields.fixture_reviews_answer.reason.required";
    expect(checkFields("fixture_reviews.answer", { answer: "request_changes" }, lookup)).toEqual({ ok: false, errors: { reason: key } });
    expect(checkFields("fixture_reviews.answer", { answer: "request_changes", reason: "" }, lookup)).toEqual({ ok: false, errors: { reason: key } });
    expect(checkFields("fixture_reviews.answer", { answer: "request_changes", reason: "12345678901" }, lookup)).toEqual({
      ok: false,
      errors: { reason: "fields.fixture_reviews_answer.reason.tooLong" },
    });
  });

  it("判別の値が無いか外れていれば、判別の欄のキーを返す", () => {
    expect(checkFields("fixture_reviews.answer", {}, lookup)).toEqual({ ok: false, errors: { answer: "fields.fixture_reviews_answer.answer.required" } });
    expect(checkFields("fixture_reviews.answer", { answer: "maybe" }, lookup)).toEqual({ ok: false, errors: { answer: "fields.fixture_reviews_answer.answer.invalid" } });
  });

  it("入力欄に当たらない issue（知らない項目・値がオブジェクトでない）はフロントの誤りとして返す", () => {
    expect(checkFields("fixture_profiles.update", { ...VALID, extra: "x" }, lookup)).toEqual({ ok: false, screenError: true });
    expect(checkFields("fixture_profiles.update", "text", lookup)).toEqual({ ok: false, screenError: true });
  });

  it("入力欄の形を持たない操作と知らない操作は投げる", () => {
    const read = OPERATIONS.find((op) => op.fields === null);
    if (read === undefined) throw new Error("入力欄の形を持たない操作が無い");
    expect(() => checkFields(read.name, {})).toThrow(TypeError);
    expect(() => checkFields("nowhere.get", {})).toThrow(TypeError);
  });

  it("既定はスキーマの正本の操作の一覧を引く", () => {
    for (const op of OPERATIONS.filter((o) => o.fields !== null)) {
      expect(operationByName(op.name)).toBe(op);
      expect(() => checkFields(op.name, {})).not.toThrow();
    }
  });
});

// 設定のページが使う取り出し。外れが無ければ null、フロントの誤りは空の errors（null にしないので送らない）
describe("errorsOf", () => {
  it("形に合えば errors は null で、空の欄を落とした値を返す", () => {
    expect(errorsOf("teams.update", { name: "acme" })).toEqual({ values: { name: "acme" }, errors: null });
    expect(errorsOf("teams.update", { name: "" })).toEqual({ values: {}, errors: { name: "fields.teams_update.name.required" } });
  });

  it("入力欄に当たらない issue は、空の errors を返す", () => {
    expect(errorsOf("teams.update", { name: "acme", extra: "x" }).errors).toEqual({});
  });
});

describe("failureKindOf", () => {
  const issueOf = (schema: z.ZodType, value: unknown) => {
    const r = schema.safeParse(value);
    if (r.success) throw new Error("通ってしまった");
    const [issue] = r.error.issues;
    if (issue === undefined) throw new Error("issue が無い");
    return { issue, value };
  };

  it("zod の issue の種類を外れ方に当てる", () => {
    const cases: [z.ZodType, unknown, string][] = [
      [z.string(), undefined, "required"],
      [z.string().max(2), "abc", "tooLong"],
      [z.string().min(2), "a", "tooShort"],
      [z.string().min(1), "", "required"],
      [z.array(z.string()).max(1), ["a", "b"], "tooMany"],
      [z.array(z.string()).min(1), [], "tooFew"],
      [z.email(), "x", "invalid"],
      [z.enum(["a", "b"]), "c", "invalid"],
      [z.string(), 3, "invalid"],
    ];
    for (const [schema, value, kind] of cases) {
      const { issue } = issueOf(schema, value);
      expect(failureKindOf(issue, value), JSON.stringify(value)).toBe(kind);
    }
  });

  it("下限が 1 より大きい空文字は tooShort", () => {
    const { issue } = issueOf(z.string().min(3), "");
    expect(failureKindOf(issue, "")).toBe("tooShort");
  });

  it("知らない issue は invalid", () => {
    expect(failureKindOf({ code: "custom", path: [], message: "x", input: "v" } as z.core.$ZodIssue, "v")).toBe("invalid");
  });
});

describe("focusFirstError", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("外れた最初の入力欄（フォームの並び順）へフォーカスを移す", () => {
    document.body.innerHTML = '<form><input name="name"><input name="tags"><textarea name="reason"></textarea></form>';
    const form = document.querySelector("form");
    if (form === null) throw new Error("フォームが無い");
    focusFirstError(form, { reason: "fields.x.reason.required", tags: "fields.x.tags.tooMany" } as never);
    expect(document.activeElement?.getAttribute("name")).toBe("tags");
  });

  it("外れが無いか、外れた欄がフォームに無ければフォーカスを動かさない", () => {
    document.body.innerHTML = '<form><input name="name"></form><button id="b">b</button>';
    const form = document.querySelector("form");
    const button = document.querySelector<HTMLButtonElement>("#b");
    if (form === null || button === null) throw new Error("要素が無い");
    button.focus();
    focusFirstError(form, {});
    focusFirstError(form, { other: "fields.x.other.required" } as never);
    expect(document.activeElement).toBe(button);
  });
});
