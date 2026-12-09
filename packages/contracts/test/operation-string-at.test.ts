import { describe, expect, it } from "vitest";
import {
  afterTargetIdOf,
  projectOf,
  resultItemFieldOf,
  resultMatchesRow,
  rowIdOf,
} from "../src/operation.ts";

// stringAt（非公開）と resultItemFieldOf の「配列でないオブジェクトか」の判定の振る舞いを、公開の入口から固定する
const NOT_RECORDS: readonly unknown[] = [
  null,
  undefined,
  "x",
  1,
  0,
  true,
  false,
  [],
  ["a"],
  () => "x",
];

describe("rowIdOf / projectOf（stringAt）", () => {
  it("配列でないオブジェクトの文字列の項目を返す", () => {
    expect(rowIdOf({ row_id: "r1" }, "row_id")).toBe("r1");
    expect(projectOf({ project_id: "p1" })).toBe("p1");
    expect(rowIdOf({ row_id: "" }, "row_id")).toBe("");
  });

  it("field が null なら値に関わらず null", () => {
    expect(rowIdOf({ row_id: "r1" }, null)).toBeNull();
  });

  it("項目が文字列でなければ null", () => {
    for (const v of [1, null, undefined, true, {}, ["a"]]) {
      expect(rowIdOf({ row_id: v }, "row_id")).toBeNull();
    }
    expect(rowIdOf({}, "row_id")).toBeNull();
  });

  it("配列・null・プリミティブ・関数からは取らない", () => {
    for (const v of NOT_RECORDS) {
      expect(rowIdOf(v, "row_id")).toBeNull();
      expect(projectOf(v)).toBeNull();
    }
    const arr = Object.assign(["a"], { project_id: "p1" });
    expect(projectOf(arr)).toBeNull();
    const fn = Object.assign(() => 1, { project_id: "p1" });
    expect(projectOf(fn)).toBeNull();
  });

  it("配列でないオブジェクトなら継承した項目やクラスのインスタンスも読む", () => {
    expect(projectOf(Object.create({ project_id: "inherited" }))).toBe(
      "inherited",
    );
    expect(
      projectOf(Object.assign(Object.create(null), { project_id: "p" })),
    ).toBe("p");
    expect(rowIdOf(new Date(0), "toString")).toBeNull();
    class Row {
      row_id = "c1";
    }
    expect(rowIdOf(new Row(), "row_id")).toBe("c1");
    expect(rowIdOf(new String("abc"), "0")).toBe("a");
  });
});

describe("resultItemFieldOf", () => {
  it("結果の item の文字列の項目を返す", () => {
    expect(resultItemFieldOf({ item: { id: "x" } }, "id")).toBe("x");
  });

  it("結果が配列でないオブジェクトでなければ null", () => {
    for (const v of NOT_RECORDS) expect(resultItemFieldOf(v, "id")).toBeNull();
    expect(
      resultItemFieldOf(Object.assign([], { item: { id: "x" } }), "id"),
    ).toBeNull();
  });

  it("item が配列でないオブジェクトでなければ null", () => {
    for (const v of NOT_RECORDS)
      expect(resultItemFieldOf({ item: v }, "id")).toBeNull();
    expect(
      resultItemFieldOf({ item: Object.assign([], { id: "x" }) }, "id"),
    ).toBeNull();
    expect(resultItemFieldOf({}, "id")).toBeNull();
  });

  it("item の項目が文字列でなければ null", () => {
    expect(resultItemFieldOf({ item: { id: 1 } }, "id")).toBeNull();
    expect(resultItemFieldOf({ item: { id: null } }, "id")).toBeNull();
  });

  it("結果の item を継承した項目からも読む", () => {
    expect(resultItemFieldOf(Object.create({ item: { id: "y" } }), "id")).toBe(
      "y",
    );
  });
});

describe("afterTargetIdOf", () => {
  it("item の側はアイテムの項目を読む", () => {
    expect(
      afterTargetIdOf(
        { side: "item", field: "id" },
        { id: "a" },
        { item: { id: "b" } },
      ),
    ).toBe("a");
    expect(
      afterTargetIdOf({ side: "item", field: "id" }, ["a"], {
        item: { id: "b" },
      }),
    ).toBeNull();
  });

  it("result の側は結果の item の項目を読む", () => {
    expect(
      afterTargetIdOf(
        { side: "result", field: "id" },
        { id: "a" },
        { item: { id: "b" } },
      ),
    ).toBe("b");
    expect(
      afterTargetIdOf({ side: "result", field: "id" }, { id: "a" }, [
        { item: { id: "b" } },
      ]),
    ).toBeNull();
  });
});

describe("resultMatchesRow", () => {
  const row = { row_id: "r1", project_id: "p1" };

  it("結果の item が行と同じ値なら真、違えば偽", () => {
    expect(
      resultMatchesRow(
        { item: { row_id: "r1", project_id: "p1" } },
        row,
        "row_id",
      ),
    ).toBe(true);
    expect(
      resultMatchesRow(
        { item: { row_id: "r2", project_id: "p1" } },
        row,
        "row_id",
      ),
    ).toBe(false);
    expect(
      resultMatchesRow(
        { item: { row_id: "r1", project_id: "p2" } },
        row,
        "row_id",
      ),
    ).toBe(false);
  });

  it("結果の形が読めなければ照らさずに真", () => {
    for (const v of NOT_RECORDS)
      expect(resultMatchesRow(v, row, "row_id")).toBe(true);
    expect(resultMatchesRow({ item: [{ row_id: "r2" }] }, row, "row_id")).toBe(
      true,
    );
  });

  it("行が配列なら行の側の値は null として照らす", () => {
    expect(resultMatchesRow({ item: { row_id: "r1" } }, [row], "row_id")).toBe(
      false,
    );
    expect(resultMatchesRow({ item: {} }, [row], "row_id")).toBe(true);
  });
});
