import { describe, expect, it } from "vitest";
import { dataFormFile, releaseDataForms } from "../src/data-form.ts";

// データの形の番号（#3070）。作り物の番号で確かめる

const numbers = (writes: number, from: number, to: number) => ({ writes, reads: { from, to } });
const FORM = { ...numbers(5, 2, 6), ndf: numbers(2, 1, 3) };

describe("releaseDataForms", () => {
  it("NDF の配布物の番号が取り込んだものと同じなら、1 つの番号を返す", () => {
    expect(releaseDataForms({ summary: "説明", ...numbers(2, 1, 3) }, FORM)).toEqual(numbers(5, 2, 6));
  });

  it.each([numbers(3, 1, 3), numbers(2, 2, 3), numbers(2, 1, 4)])("取り込んでいない番号なら投げる（%j）", (ndf) => {
    expect(() => releaseDataForms(ndf, FORM)).toThrow(/data-form\.json の ndf を合わせ/);
  });

  it("番号の形でないファイルは投げる", () => {
    expect(() => releaseDataForms({ writes: "2" }, FORM)).toThrow();
  });
});

it("自分で読めない形を書く番号は受けない", () => {
  expect(dataFormFile.safeParse(FORM).success).toBe(true);
  for (const wrong of [numbers(7, 2, 6), numbers(1, 2, 6)]) {
    expect(dataFormFile.safeParse({ ...FORM, ...wrong }).success).toBe(false);
    expect(dataFormFile.safeParse({ ...FORM, ndf: wrong }).success).toBe(false);
  }
});
