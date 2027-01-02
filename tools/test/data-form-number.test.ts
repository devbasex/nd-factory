import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { type DataFormState, NUMBER_FILE } from "../checks/src/data-form-check.ts";
import { nextNumbers, numbersText } from "../checks/src/data-form-number.ts";

// データの形の番号の決め直し（#4192）。git を通した流れは data-form-number.integration.test.ts が見る

const numbers = (writes: number, from: number, to: number) => ({ writes, reads: { from, to } });
const state = (number: ReturnType<typeof numbers>, user: DataFormState["forms"][string], ndf = numbers(1, 1, 1)): DataFormState => ({ ...number, ndf, forms: { "db-users/user": user } });
const only = (digest: string) => ({ written: digest, readable: [digest] });

describe("nextNumbers", () => {
  const base = state(numbers(5, 2, 5), only("a"));

  it("形が同じなら main の番号のままにし、作業場所の番号が遅れていれば main にそろえる", () => {
    expect(nextNumbers(base, base, null)).toMatchObject(numbers(5, 2, 5));
    expect(nextNumbers(base, state(numbers(4, 2, 4), only("a")), null)).toMatchObject(numbers(5, 2, 5));
  });

  it("書く形も読める形も変われば、どちらも main の番号 + 1 にし、もう一度打っても変わらない", () => {
    const once = nextNumbers(base, state(numbers(5, 2, 5), only("b")), null);
    expect(once).toMatchObject(numbers(6, 2, 6));
    expect(nextNumbers(base, { ...once, forms: { "db-users/user": only("b") } }, null)).toEqual(once);
  });

  it("行の版を上げる順では、変わった番号だけを上げる", () => {
    const reading = { written: "a", readable: ["b", "a"] };
    expect(nextNumbers(base, state(numbers(5, 2, 5), reading), null)).toMatchObject(numbers(5, 2, 6));
    expect(nextNumbers(state(numbers(5, 2, 6), reading), state(numbers(5, 2, 6), { written: "b", readable: ["b", "a"] }), null)).toMatchObject(numbers(6, 2, 6));
  });

  it("書く形だけが変わって writes が読める範囲を超えるときは、reads.to も合わせる", () => {
    const writesB = state(numbers(5, 2, 5), { written: "b", readable: ["b", "a"] });
    expect(nextNumbers(writesB, state(numbers(5, 2, 5), { written: "a", readable: ["b", "a"] }), null)).toMatchObject(numbers(6, 2, 6));
  });

  it("NDF の記録の番号が上がれば、1 つの番号も上げる", () => {
    expect(nextNumbers(base, state(numbers(5, 2, 5), only("a"), numbers(2, 1, 2)), null)).toEqual({ ...numbers(6, 2, 6), ndf: numbers(2, 1, 2) });
  });

  it("一覧に表れない変更のために上げた番号は、マージ先が先に同じ番号を使っても上げ直す", () => {
    const merge = { fork: state(numbers(4, 2, 4), only("a")), own: state(numbers(5, 2, 5), only("a")), theirs: base };
    expect(nextNumbers(base, base, merge)).toMatchObject(numbers(6, 2, 6));
  });

  describe("reads.from", () => {
    const wide = (from: number) => state(numbers(9, from, 9), { written: "c", readable: ["c", "b"] });
    const dropped = (from: number) => state(numbers(9, from, 9), only("c"));

    it("書く人が決めた値を残し、上げ忘れは埋めずに検査へ任せる", () => {
      expect(nextNumbers(wide(2), dropped(7), null)).toMatchObject(numbers(9, 7, 9));
      expect(nextNumbers(wide(2), dropped(2), null)).toMatchObject(numbers(9, 2, 9));
    });

    it("マージの途中も書く人が決めた値を残し、マージ先が先に越えていればもう 1 つ上げる", () => {
      expect(nextNumbers(wide(6), dropped(6), { fork: wide(2), own: dropped(8), theirs: wide(6) })).toMatchObject(numbers(9, 8, 9));
      expect(nextNumbers(wide(6), dropped(6), { fork: wide(2), own: dropped(4), theirs: wide(6) })).toMatchObject(numbers(9, 7, 9));
    });
  });
});

it("今の番号のファイルと同じ書き方で書く", () => {
  const text = readFileSync(new URL(`../../${NUMBER_FILE}`, import.meta.url), "utf8");
  expect(numbersText(JSON.parse(text))).toBe(text);
});

it("npm run generate が、形の一覧を作り直した後に番号を決め直し、マージで作り直すファイルにも挙げてある", () => {
  const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const commands = (JSON.parse(read("package.json")) as { scripts: { generate: string } }).scripts.generate.split(" && ");
  const forms = commands.indexOf("node apps/nd-runtime/scripts/build-data-forms.ts write");
  expect(forms).toBeGreaterThanOrEqual(0);
  expect(commands.indexOf("node tools/checks/src/data-form-number.ts")).toBeGreaterThan(forms);
  const { regenerate } = (JSON.parse(read(".ndf/project.json")) as { workflow: { regenerate: { paths: string[]; command: string }[] } }).workflow;
  expect(regenerate.find(({ command }) => command === "npm run generate")?.paths).toContain(NUMBER_FILE);
});
