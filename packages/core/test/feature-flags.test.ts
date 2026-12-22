import { describe, expect, it } from "vitest";
import { decideFlag, type FlagSettings } from "../src/feature-flags.ts";

const FLAG = "notice.web_push";
const values = (entries: Record<string, unknown>) => new Map(Object.entries(entries));

describe("decideFlag（利用者 → 全体 → 既定値の順）", () => {
  it("利用者の段の値が、全体の値より先に効く", () => {
    expect(decideFlag(FLAG, { user: values({ [FLAG]: true }), global: values({ [FLAG]: false }) })).toBe(true);
    expect(decideFlag(FLAG, { user: values({ [FLAG]: false }), global: values({ [FLAG]: true }) })).toBe(false);
  });

  it("利用者の段に値が無ければ、全体の値で決まる", () => {
    expect(decideFlag(FLAG, { user: values({}), global: values({ [FLAG]: true }) })).toBe(true);
    expect(decideFlag(FLAG, { global: values({ [FLAG]: true }) })).toBe(true);
  });

  it("どの段にも値が無ければ、既定値の Off", () => {
    expect(decideFlag(FLAG, { user: values({}), global: values({}) })).toBe(false);
    expect(decideFlag(FLAG, {})).toBe(false);
  });

  it("導入の段は、ほかのどの段にも値が無いときだけ効く", () => {
    const introduction = values({ [FLAG]: true });
    expect(decideFlag(FLAG, { global: values({}), introduction })).toBe(true);
    expect(decideFlag(FLAG, { global: values({ [FLAG]: false }), introduction })).toBe(false);
  });

  it("値を読めなかったとき（null）は Off", () => {
    expect(decideFlag(FLAG, null)).toBe(false);
  });

  it("定義に無い名前は、どの段で On でも Off", () => {
    const on: FlagSettings = { user: values({ "no.such_flag": true }), global: values({ "no.such_flag": true }) };
    expect(decideFlag("no.such_flag", on)).toBe(false);
  });

  it("真偽でない値は、その段に値が無いのと同じに扱う", () => {
    expect(decideFlag(FLAG, { user: values({ [FLAG]: "yes" }), global: values({ [FLAG]: true }) })).toBe(true);
    expect(decideFlag(FLAG, { user: values({ [FLAG]: 1 }) })).toBe(false);
  });

  it("チームの段は利用者の段の後、全体の段の前に見る（形だけを空けた段）", () => {
    expect(decideFlag(FLAG, { team: values({ [FLAG]: true }), global: values({ [FLAG]: false }) })).toBe(true);
    expect(decideFlag(FLAG, { user: values({ [FLAG]: false }), team: values({ [FLAG]: true }) })).toBe(false);
  });
});
