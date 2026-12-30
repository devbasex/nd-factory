// 読み取りの結果。対象が無い（none）と、読み取りに失敗した（unreadable）を分け、「分からない」を「無い」と読まない
// （docs/nd-factory/refusal-rules.md の決まり 2）

export type Reading<T> = { readonly kind: "found"; readonly value: T } | { readonly kind: "none" } | { readonly kind: "unreadable"; readonly error: unknown };

/** `read` の結果。null と undefined は対象が無いとし、投げたら読めないとする */
export async function readingOf<T>(read: () => Promise<T | null | undefined>): Promise<Reading<T>> {
  try {
    const value = await read();
    return value === null || value === undefined ? { kind: "none" } : { kind: "found", value };
  } catch (error) {
    return { kind: "unreadable", error };
  }
}

/** 無いと確かめられたとき（none）だけ偽。読めないときは、あるものとして読みに行かせる */
export const mayExist = (reading: Reading<unknown>): boolean => reading.kind !== "none";
