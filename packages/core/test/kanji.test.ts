import { kidsStage } from "@nd-factory/contracts/values";
import { describe, expect, it } from "vitest";
import { readingParts, readingProblems } from "../src/kanji/readings.ts";
import { schoolGradeOf, stageFitsGrade, stageOfGrade } from "../src/kanji/school-grade.ts";
import { GRADE_KANJI, JOYO_KANJI, STAGE_KANJI } from "../src/kanji/tables.ts";

// キッズモードの漢字の表・学年の計算・読みの形の検査（docs/nd-factory/kids-mode.md）

describe("漢字の表", () => {
  it("学年ごとの字の数が、学年別漢字配当表と同じで、重なりが無い", () => {
    expect(GRADE_KANJI.map((kanji) => new Set(kanji).size)).toEqual([80, 160, 200, 202, 193, 191]);
    expect(new Set(GRADE_KANJI.join("")).size).toBe(1026);
  });

  it("常用漢字表が 2,136 字で、小学校の字をすべて含む", () => {
    const joyo = new Set(JOYO_KANJI);
    expect([[...JOYO_KANJI].length, joyo.size]).toEqual([2136, 2136]);
    expect([...GRADE_KANJI.join("")].filter((kanji) => !joyo.has(kanji))).toEqual([]);
  });

  it("段の表は、その学年までに習う字を積み上げる", () => {
    expect(Object.fromEntries(Object.entries(STAGE_KANJI).map(([stage, kanji]) => [stage, kanji.size]))).toEqual({
      g2: 240,
      g3: 440,
      g4: 642,
      g5: 835,
      g6: 1026,
      junior_first: 1026,
      junior_familiar: 2136,
    });
  });
});

describe("学年の計算", () => {
  const DECEMBER = new Date("2026-12-15T00:00:00Z");

  it.each([
    [2018, 5, 2, "g2"],
    [2019, 3, 2, "g2"],
    [2015, 6, 5, "g5"],
    [2013, 2, 8, "junior_first"],
  ])("%i 年 %i 月生まれは、2026 年 12 月に学年 %i・段 %s", (year, month, grade, stage) => {
    const found = schoolGradeOf({ year, month }, DECEMBER);
    expect(found).toBe(grade);
    expect(found && stageOfGrade(found)).toBe(stage);
  });

  it("選べる段は、学年から決まる段の 1 つ上か下まで", () => {
    const fits = (grade: Parameters<typeof stageFitsGrade>[1]) => kidsStage.options.filter((stage) => stageFitsGrade(stage, grade));
    expect(fits(2)).toEqual(["g2", "g3"]);
    expect(fits(5)).toEqual(["g4", "g5", "g6"]);
    expect(fits(9)).toEqual(["g6", "junior_first", "junior_familiar"]);
  });

  it("小学 2 年に満たない子は、対象の外", () => {
    expect(schoolGradeOf({ year: 2019, month: 4 }, DECEMBER)).toBeNull();
  });

  it("中学を卒業した後の年度は、日本の時刻の 4 月 1 日から対象の外", () => {
    const birth = { year: 2011, month: 5 };
    expect(schoolGradeOf(birth, new Date("2027-03-31T14:59:59Z"))).toBe(9);
    expect(schoolGradeOf(birth, new Date("2027-03-31T15:00:00Z"))).toBeNull();
  });
});

describe("読みの形", () => {
  it("読みの付いた語と、そのほかの文に分ける", () => {
    expect(readingParts("この{作品|さくひん}で{遊|あそ}ぶ")).toEqual([
      { text: "この", reading: null },
      { text: "作品", reading: "さくひん" },
      { text: "で", reading: null },
      { text: "遊", reading: "あそ" },
      { text: "ぶ", reading: null },
    ]);
  });

  it("表に無い字に読みがあり、読みがひらがなとカタカナだけなら、問題は無い", () => {
    expect(readingProblems("{遊戯|ゆうぎ}の{頁|ページ}を見る。{{name}}さん、人々、〇年生", STAGE_KANJI.g2)).toEqual([]);
  });

  it.each(["yuugi", "ゆう戯", "ゆう ぎ", ""])("読みが「%s」なら見つける", (reading) => {
    expect(readingProblems(`{遊戯|${reading}}`, STAGE_KANJI.g2)).toEqual([{ kind: "not_kana", text: "遊戯", reading }]);
  });

  it("段の表に無い字が読みなしで残っていれば見つける。習った字は見つけない", () => {
    const text = "友だちと遊ぶ";
    expect(readingProblems(text, STAGE_KANJI.g2)).toEqual([{ kind: "missing_reading", kanji: "遊" }]);
    expect(readingProblems(text, STAGE_KANJI.g3)).toEqual([]);
  });

  it("形の崩れた読みと、常用漢字表に無い字（基本の面の外の字も）を、読みなしとして見つける", () => {
    expect(readingProblems("{鬱|うつ と𠮷", STAGE_KANJI.g6)).toEqual([
      { kind: "missing_reading", kanji: "鬱" },
      { kind: "missing_reading", kanji: "𠮷" },
    ]);
  });
});
