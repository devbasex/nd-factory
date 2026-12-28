import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { type DataFormState, dataFormFindings, FORMS_FILE, missedBumps, NUMBER_FILE } from "../checks/src/data-form-check.ts";
import type { GitRun } from "../checks/src/e2e-scope.ts";

// データの形の番号の上げ忘れの検査（#3070）。偽の git だけを使い、子プロセスを起こさない

const numbers = (writes: number, from: number, to: number) => ({ writes, reads: { from, to } });
const NDF = numbers(1, 1, 1);
const state = (number: ReturnType<typeof numbers>, forms: DataFormState["forms"], ndf = NDF): DataFormState => ({ ...number, ndf, forms });
const only = (digest: string) => ({ written: digest, readable: [digest] });

const BEFORE = state(numbers(3, 1, 3), { "db-users/user": only("a"), "nd-runtime/state.json": only("s") });

describe("missedBumps", () => {
  it("形が同じなら、番号を上げなくてよい", () => {
    expect(missedBumps(BEFORE, BEFORE)).toEqual([]);
  });

  it.each(["db-users/user", "nd-runtime/state.json"])("%s の形を変えて番号を上げないと、上げ忘れにする", (name) => {
    const forms = { ...BEFORE.forms, [name]: only("changed") };
    const missed = missedBumps(BEFORE, state(numbers(3, 1, 3), forms));
    expect(missed.map((line) => line.split(" ")[0])).toEqual(["writes", "reads.to"]);
    for (const line of missed) expect(line).toContain(name);
    expect(missedBumps(BEFORE, state(numbers(4, 1, 4), forms))).toEqual([]);
  });

  it("新しい種類の行を足したときも上げる", () => {
    const forms = { ...BEFORE.forms, "db-users/plugin": only("p") };
    expect(missedBumps(BEFORE, state(numbers(3, 1, 3), forms))).toHaveLength(2);
    expect(missedBumps(BEFORE, state(numbers(4, 1, 4), forms))).toEqual([]);
  });

  it("行の版を上げる順（読めるようにする → 書く → 古い形を外す）では、変わった番号だけを求める", () => {
    const reading = { ...BEFORE.forms, "db-users/user": { written: "a", readable: ["b", "a"] } };
    const writing = { ...BEFORE.forms, "db-users/user": { written: "b", readable: ["b", "a"] } };
    const done = { ...BEFORE.forms, "db-users/user": only("b") };
    const step1 = state(numbers(3, 1, 4), reading);
    const step2 = state(numbers(4, 1, 4), writing);
    expect(missedBumps(BEFORE, step1)).toEqual([]);
    expect(missedBumps(BEFORE, state(numbers(3, 1, 3), reading))).toEqual([expect.stringMatching(/^reads\.to /)]);
    expect(missedBumps(step1, step2)).toEqual([]);
    expect(missedBumps(step1, state(numbers(3, 1, 4), writing))).toEqual([expect.stringMatching(/^writes /)]);
    expect(missedBumps(step2, state(numbers(4, 4, 4), done))).toEqual([]);
    expect(missedBumps(step2, state(numbers(4, 1, 4), done))).toEqual([expect.stringMatching(/^reads\.from /)]);
  });

  it("NDF の記録の番号が上がったら、1 つの番号も上げる", () => {
    const ndf = numbers(2, 1, 2);
    expect(missedBumps(BEFORE, state(numbers(3, 1, 3), BEFORE.forms, ndf))).toEqual([expect.stringContaining("NDF の記録"), expect.stringContaining("NDF の記録")]);
    expect(missedBumps(BEFORE, state(numbers(4, 1, 4), BEFORE.forms, ndf))).toEqual([]);
  });

  it("番号は、形を元に戻すときも下げない", () => {
    expect(missedBumps(BEFORE, state(numbers(2, 1, 2), { ...BEFORE.forms, "db-users/user": only("old") }))).toEqual([expect.stringContaining("下がっている"), expect.stringContaining("下がっている")]);
  });
});

describe("dataFormFindings", () => {
  const files = ({ forms, ...number }: DataFormState) => ({ [NUMBER_FILE]: JSON.stringify(number), [FORMS_FILE]: JSON.stringify({ digest: "x", forms }) });
  /** 基点 b・先端 h・分岐点 f の偽の git */
  const repo =
    (commits: Record<string, Record<string, string>>): GitRun =>
    (args) => {
      if (args.join(" ") === "merge-base b h") return { status: 0, stdout: "f\n" };
      if (args[0] === "ls-tree") return { status: 0, stdout: commits[args[2]!]?.[NUMBER_FILE] === undefined ? "" : `${NUMBER_FILE}\n` };
      const [at = "", path = ""] = (args[1] ?? "").split(":");
      const stdout = commits[at]?.[path];
      return stdout === undefined ? { status: 128, stdout: "" } : { status: 0, stdout };
    };

  const changed = { ...BEFORE, forms: { ...BEFORE.forms, "db-users/user": only("b") } };

  it("分岐点と先端を比べる", () => {
    expect(dataFormFindings(repo({ f: files(BEFORE), h: files(changed) }), "b", "h")).toHaveLength(2);
    expect(dataFormFindings(repo({ f: files(BEFORE), h: files(BEFORE) }), "b", "h")).toEqual([]);
  });

  it("番号の仕組みがまだ無い分岐点とは比べない", () => {
    expect(dataFormFindings(repo({ f: {}, h: files(changed) }), "b", "h")).toEqual([]);
  });

  it("先端の番号か形の一覧を読めなければ、通さずに投げる", () => {
    expect(() => dataFormFindings(repo({ f: files(BEFORE), h: {} }), "b", "h")).toThrow(/先端に無い/);
    expect(() => dataFormFindings(repo({ f: files(BEFORE), h: { [NUMBER_FILE]: files(BEFORE)[NUMBER_FILE]! } }), "b", "h")).toThrow(/読めない/);
  });
});

it("Pull Request の CI が、上げ忘れの検査を打つ", () => {
  type Step = { run?: string; if?: string; env?: Record<string, string>; "continue-on-error"?: unknown };
  const ci = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  const step = ci.jobs["check-static"]?.steps.find(({ run }) => run === 'node tools/checks/src/data-form-check.ts "$DIFF_BASE" "$DIFF_HEAD"');
  expect(step?.if).toBe("${{ github.event_name == 'pull_request' }}");
  expect(step?.env).toEqual({ DIFF_BASE: "${{ github.event.pull_request.base.sha }}", DIFF_HEAD: "${{ github.event.pull_request.head.sha }}" });
  expect(step).not.toHaveProperty("continue-on-error");
});
