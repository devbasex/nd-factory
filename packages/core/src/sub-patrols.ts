import type { NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { type SubPatrolReading, subPatrolReading, type SubPatrolValue } from "@nd-factory/contracts/rows/local/sub-patrols";
import { z } from "zod";
import { isNdfSettingOpen } from "./ndf-setting.ts";

// サブリポジトリごとの巡回の値と、NDF の設定 `queue.sub_patrols`（サブリポジトリの owner/name → 値）との変換
// （docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）。NDF の形を知るのは、ここだけにする

export const SUB_PATROLS_KEY = "queue.sub_patrols";
/** サブリポジトリの clone の個人設定に付けた、前の印 */
export const OLD_SUB_REPOSITORY_KEY = "queue.sub_repository";
const SAME_AS_MAIN = "same_as_main";

/** この設定で動く版の NDF か。`keys` は NDF が知るキー。前の印も知っている版（12.18.0・12.19.0）は、まだ印でサブリポジトリを見分けるので数えない */
export const takesSubPatrols = (keys: ReadonlySet<string>): boolean => keys.has(SUB_PATROLS_KEY) && !keys.has(OLD_SUB_REPOSITORY_KEY);

/** この PC の NDF の定義で、巡回の値を書いてよいか。一般の ndf設定の入力で断る「オブジェクトの値」だけを許し、ほかの守りは同じに当てる */
export function subPatrolsWritable(definitions: readonly NdfSettingDefinition[]): boolean {
  return takesSubPatrols(new Set(definitions.map(({ key }) => key))) && isNdfSettingOpen(definitions.find(({ key }) => key === SUB_PATROLS_KEY), "repo");
}

type Written = SubPatrolValue | Exclude<SubPatrolReading, { readonly mode: "unset" }>;

// 1 つのサブリポジトリの値。`same_as_main` か、巡回する種類 → 頻度の項目 → 値。種類が 1 つも無ければ巡回しない
const ndfValue = z.union([z.literal(SAME_AS_MAIN), z.record(z.string(), z.record(z.string(), z.number()))]);
const ndfValues = z.record(z.string(), z.unknown());

function readingOf(raw: unknown): SubPatrolReading | null {
  if (raw === undefined) return { mode: "unset" };
  const value = ndfValue.safeParse(raw).data;
  if (value === undefined) return null;
  if (value === SAME_AS_MAIN) return { mode: "same_as_main" };
  const kinds = Object.entries(value).map(([kind, frequency]) => ({ kind, frequency: Object.entries(frequency).map(([trigger, every]) => ({ trigger, every })) }));
  return kinds.length === 0 ? { mode: "none" } : subPatrolReading.safeParse({ mode: "chosen", kinds }).data ?? null;
}

/** NDF に書く形。まだ選んでいない（unset）は、書いていないことなので形を持たない */
export function ndfSubPatrolOf(value: Written): unknown {
  if (value.mode === "same_as_main") return SAME_AS_MAIN;
  return value.mode === "none" ? {} : Object.fromEntries(value.kinds.map(({ kind, frequency }) => [kind, Object.fromEntries(frequency.map(({ trigger, every }) => [trigger, every]))]));
}

// NDF は、リポジトリの名前の大文字と小文字を区別しない
const isSameRepository = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** `queue.sub_patrols` の値から、サブリポジトリ `repository` の値を読む。設定が無ければ（null）まだ選んでいない。知らない形なら null */
export function readSubPatrol(values: unknown, repository: string): SubPatrolReading | null {
  if (values === null) return { mode: "unset" };
  const known = ndfValues.safeParse(values).data;
  return known === undefined ? null : readingOf(Object.entries(known).find(([name]) => isSameRepository(name, repository))?.[1]);
}

/** `queue.sub_patrols` の値のうち、サブリポジトリ `repository` の値だけを `value` に替える。ほかのサブリポジトリの値は、知らない形でもそのまま残す */
export function withSubPatrol(values: unknown, repository: string, value: Written): Record<string, unknown> {
  const others = values === null ? {} : ndfValues.parse(values);
  const written = Object.keys(others).find((name) => isSameRepository(name, repository));
  return { ...others, [written ?? repository]: ndfSubPatrolOf(value) };
}

/** 2 つの値が同じか。種類と契機の並びは見ない */
export function isSameSubPatrol(a: SubPatrolReading | SubPatrolValue, b: SubPatrolReading | SubPatrolValue): boolean {
  if (a.mode !== "chosen" || b.mode !== "chosen") return a.mode === b.mode;
  const words = ({ kinds }: Extract<SubPatrolReading | SubPatrolValue, { readonly mode: "chosen" }>): string[] => kinds.flatMap(({ kind, frequency }) => [kind, ...frequency.map(({ trigger, every }) => `${kind} ${trigger} ${every}`)]).sort();
  return JSON.stringify(words(a)) === JSON.stringify(words(b));
}

/** NDF の形で表せる値か。同じ種類か同じ契機を 2 回書いた値は、片方が消えるので表せない */
export function isSubPatrolWritten(value: SubPatrolValue): boolean {
  const read = readingOf(ndfSubPatrolOf(value));
  return read !== null && isSameSubPatrol(read, value);
}
