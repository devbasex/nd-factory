import { PC_CAUSES, PC_DIAGNOSIS_END, PC_DIAGNOSIS_START } from "@nd-factory/contracts/pc-diagnosis";
import { describe, expect, it } from "vitest";
import { readDiagnosis } from "../src/screens/shared/pc-diagnosis-paste.ts";

const block = (body: string) => `${PC_DIAGNOSIS_START}\n${body}\n${PC_DIAGNOSIS_END}`;

describe("readDiagnosis", () => {
  it("範囲の外の行を落とし、2 回分なら後の方を取る", () => {
    expect(readDiagnosis(`taro@taro-pc % diagnose\n${block("1 回目")}\ntaro@taro-pc % diagnose\n${block("2 回目")}\ntaro@taro-pc %`)).toBe(block("2 回目"));
  });

  it("番号だけなら原因の文を足す。小文字と全角でも読む", () => {
    const { cause } = PC_CAUSES.find(({ code }) => code === "PC-21")!;
    for (const text of ["PC-21", " pc-21\n", "ＰＣ－２１"]) expect(readDiagnosis(text)).toBe(`原因の番号: PC-21 ${cause}`);
  });

  it("範囲が欠けた文・知らない番号・番号の前後に別の文があるものは読まない", () => {
    for (const text of ["", `${PC_DIAGNOSIS_START}\n途中まで`, `途中から\n${PC_DIAGNOSIS_END}`, "PC-98", "taro@taro-pc PC-21"]) expect(readDiagnosis(text)).toBeNull();
  });
});
