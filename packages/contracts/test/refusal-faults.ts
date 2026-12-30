import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReasonDef } from "../src/reasons.ts";

// 断った・待たせた・減らした結果が、理由の表のとおりかを見る（docs/nd-factory/refusal-rules.md の決まり 3）

export type ReasonRow = { readonly code: string; readonly ground?: ReasonDef["ground"] };
type Written = { readonly result: string; readonly reason: string };

const RULE = "docs/nd-factory/refusal-rules.md#断ってよい理由";

/** 理由の表の行と、書いてある結果の、決まりに反する所と直し方 */
export function refusalFaults(table: readonly ReasonRow[], results: readonly Written[]): string[] {
  const grounds = new Map(table.map(({ code, ground }) => [code, ground]));
  return [
    ...table.filter(({ ground }) => ground === undefined).map(({ code }) => `${code}: ground が無い。${RULE} のどれに当たるかを、理由の行に書く`),
    ...results.flatMap(({ result, reason }) => {
      if (!grounds.has(reason)) return [`${reason}: 理由の表に無い。packages/contracts/src/reasons.ts か操作の reasons に、${RULE} のどれに当たるか（ground）を付けて足す`];
      return result === "refused" && grounds.get(reason) === "wait" ? [`${reason}: 待てば通る理由（ground が wait）で断っている。held で待たせる（${RULE}）`] : [];
    }),
  ];
}

const FORM = /^(?:refused|held|reduced)$/;

/** 契約の見本の中の、断った・待たせた・減らした結果。共通の形は next を必ず持つので、next の無い操作ごとの形は見ない */
export function refusalsInExamples(value: unknown): Written[] {
  if (value === null || typeof value !== "object") return [];
  const { result, reason, next } = value as Record<string, unknown>;
  const own = typeof result === "string" && FORM.test(result) && typeof reason === "string" && next !== undefined ? [{ result, reason }] : [];
  return [...own, ...Object.values(value).flatMap(refusalsInExamples)];
}

/** コードに文字のまま書いた、共通の形の結果。変数で渡す理由は、型（RefusalCause）が見る */
export const refusalsInSource = (text: string): Written[] =>
  [...text.matchAll(/\{([^{}]*)\}/g)].flatMap(([, body = ""]) => {
    const result = /\bresult: "(refused|held|reduced)"/.exec(body)?.[1];
    const reason = /\breason: "([a-z0-9_]+)"/.exec(body)?.[1];
    return result === undefined || reason === undefined || !/\bnext\b/.test(body) ? [] : [{ result, reason }];
  });

/** リポジトリの根からの置き場の下の、TypeScript のファイルの中身 */
export function sourceFilesOf(folder: string): string[] {
  const root = fileURLToPath(new URL(`../../../${folder}/`, import.meta.url));
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => readFileSync(`${root}${path}`, "utf8"));
}
