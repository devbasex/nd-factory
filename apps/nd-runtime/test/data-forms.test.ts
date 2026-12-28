import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TABLES } from "@nd-factory/contracts/tables";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { formDigest, formsText, storedForms } from "../scripts/build-data-forms.ts";
import { STATE_FORMS, UNCHECKED_STATE_FILES } from "../scripts/state-forms.ts";

// 保存する形の一覧（#3070）。データの形の番号の上げ忘れは、この一覧の差から見つける

const SRC = fileURLToPath(new URL("../src", import.meta.url));

describe("formDigest", () => {
  const base = z.object({ a: z.string(), b: z.int().optional() });

  it("項目を足す・消す・必須にする・値の範囲を変えると変わる", () => {
    const changed = [base.extend({ c: z.string().optional() }), base.omit({ b: true }), base.required(), base.extend({ a: z.string().max(3) })];
    expect(new Set([base, ...changed].map((schema) => formDigest(schema))).size).toBe(5);
  });

  it("項目を並べる順では変わらない", () => {
    expect(formDigest(z.object({ b: z.int(), a: z.string() }))).toBe(formDigest(z.object({ a: z.string(), b: z.int() })));
  });

  it("行を引く鍵の形が変わると変わる", () => {
    expect(formDigest(base, "^USER$")).not.toBe(formDigest(base, "^OWNER$"));
  });
});

describe("storedForms", () => {
  it("サービスのすべての行と、状態ディレクトリのファイルが載る", () => {
    const rows = Object.values(TABLES).flatMap(({ suffix, rows }) => rows.map(({ name }) => `${suffix}/${name}`));
    expect(Object.keys(storedForms()).sort()).toEqual([...rows, ...Object.keys(STATE_FORMS).map((file) => `nd-runtime/${file}`)].sort());
  });

  it("前の版も読む行は、書く形と読める形を分けて持つ", () => {
    const [v1, v2] = [1, 2].map((version) => ({ version, schema: z.object({ schema_version: z.literal(version) }) }));
    const rowOf = (writeVersion: number) => storedForms([{ suffix: "db-x", rows: [{ name: "row", skPattern: /^X$/, codec: { latest: v2!, previous: v1!, writeVersion } }] }], {})["db-x/row"]!;
    const [d1, d2] = [v1, v2].map((version) => formDigest(version!.schema, "^X$"));
    expect(rowOf(1)).toEqual({ written: d1, readable: [d2, d1] });
    expect(rowOf(2)).toEqual({ written: d2, readable: [d2, d1] });
  });
});

it("一覧の先頭の要約値は、どの形が変わっても変わる", () => {
  const head = (digest: string) => formsText({ a: { written: "1", readable: ["1"] }, b: { written: digest, readable: [digest] } }).split("\n")[1];
  expect(head("2")).not.toBe(head("3"));
});

it("状態ディレクトリの JSON のファイルを足したら、番号の対象にするかを決める", () => {
  const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".ts"));
  // 名前の定数（`const X_FILE = "x.json"`・`join("storage", "x.json")`）と、状態ディレクトリの直下をその場で指すもの。/ で始まるのはコンテナの中の絶対パス
  const named = /const [A-Z_]+ = (?:join\("([a-z-]+)", )?"([a-z][a-z-]*\.json)"|join\((?:paths\.)?(?:state)?[dD]ir, "([a-z-]+\.json)"\)/g;
  const found = sources.flatMap((path) => [...readFileSync(join(SRC, path), "utf8").matchAll(named)].map(([, dir, name, direct]) => direct ?? (dir === undefined ? name! : `${dir}/${name}`)));
  expect(new Set(found)).toEqual(new Set([...Object.keys(STATE_FORMS), ...Object.keys(UNCHECKED_STATE_FILES)]));
});
