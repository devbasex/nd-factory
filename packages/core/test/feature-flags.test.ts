import { FEATURE_FLAG_NAMES } from "@nd-factory/contracts/feature-flags";
import type * as FlagDefinitionsModule from "../../contracts/src/feature-flags.generated.ts";
import { describe, expect, it, vi } from "vitest";
import { decideFlag, type FlagSettings } from "../src/feature-flags.ts";

// 先に要るトグル（requires）を持つ定義は今は無いので、仕組みを確かめるために、定義の 1 つに足す
vi.mock("../../contracts/src/feature-flags.generated.ts", async (importOriginal) => {
  const { FLAG_DEFINITIONS } = await importOriginal<typeof FlagDefinitionsModule>();
  return { FLAG_DEFINITIONS: { ...FLAG_DEFINITIONS, "guide.beginner_mode": { ...FLAG_DEFINITIONS["guide.beginner_mode"], requires: "guide.safety_check" } } };
});

const FLAG = "notice.web_push";
const values = (entries: Record<string, unknown>) => new Map(Object.entries(entries));

describe("decideFlag（利用者 → 全体 → 既定値の順）", () => {
  it("利用者の段の値が、全体の値より先に効く", () => {
    expect(decideFlag(FLAG, { user: values({ [FLAG]: true }), global: values({ [FLAG]: false }) })).toBe(true);
    expect(decideFlag(FLAG, { user: values({ [FLAG]: false }), global: values({ [FLAG]: true }) })).toBe(false);
  });

  it("利用者の段に値が無ければ、全体の値で決まる", () => {
    expect(decideFlag(FLAG, { user: values({}), global: values({ [FLAG]: false }) })).toBe(false);
    expect(decideFlag(FLAG, { global: values({ [FLAG]: false }) })).toBe(false);
  });

  it("どの段にも値が無ければ、定義の既定値にする。まだ通して使えないフラグだけが Off", () => {
    expect(FEATURE_FLAG_NAMES.filter((name) => !decideFlag(name, { user: undefined, team: undefined, global: undefined }))).toEqual(["connectors", "connectors.notion", "local_environment", "session_pause", "problem_report", "guide.beginner_mode", "stopped_session_reading", "mfa", "change_marks", "connectors.custom", "connectors.hubspot", "development_start"]);
  });

  it("値を読めなかったとき（null）は、既定値が On でも Off", () => {
    expect(decideFlag(FLAG, null)).toBe(false);
  });

  it("定義に無い名前は、どの段で On でも Off", () => {
    const on: FlagSettings = { user: values({ "no.such_flag": true }), global: values({ "no.such_flag": true }) };
    expect(decideFlag("no.such_flag", on)).toBe(false);
  });

  it("真偽でない値は、その段に値が無いのと同じに扱う", () => {
    expect(decideFlag(FLAG, { user: values({ [FLAG]: "yes" }), global: values({ [FLAG]: false }) })).toBe(false);
    expect(decideFlag(FLAG, { user: values({ [FLAG]: 0 }) })).toBe(true);
  });

  it("先に要るトグルが Off の間は、On にした値があっても Off", () => {
    const [dependent, safety] = ["guide.beginner_mode", "guide.safety_check"];
    expect(decideFlag(dependent, { global: values({ [dependent]: true }) })).toBe(true);
    expect(decideFlag(dependent, { global: values({ [dependent]: true, [safety]: false }) })).toBe(false);
    expect(decideFlag(dependent, { user: values({ [safety]: false }), global: values({ [dependent]: true }) })).toBe(false);
  });

  it("チームの段は利用者の段の後、全体の段の前に見る（形だけを空けた段）", () => {
    expect(decideFlag(FLAG, { team: values({ [FLAG]: true }), global: values({ [FLAG]: false }) })).toBe(true);
    expect(decideFlag(FLAG, { user: values({ [FLAG]: false }), team: values({ [FLAG]: true }) })).toBe(false);
  });
});
