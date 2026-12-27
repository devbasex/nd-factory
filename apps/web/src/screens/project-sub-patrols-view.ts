import { type SubPatrolReading, subPatrolValue, type SubPatrolTimes, type SubPatrolValue } from "@nd-factory/contracts/rows/local/sub-patrols";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";

// サブリポジトリの巡回の値を、行と欄に出す形にする（docs/nd-factory/project-settings.md の「サブの巡回」）。文言と DOM は project-sub-patrols.tsx が持つ

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "sub_patrols.get" }>;
export type SubPatrols = Extract<ResultOf<GetOp>, { ok: true }>["item"];
export type SubPatrolRow = SubPatrols["repositories"][number];
export type SubPatrolChange = NonNullable<SubPatrolRow["change"]>;

type Chosen = Extract<SubPatrolValue, { readonly mode: "chosen" }>;
export type PatrolKind = Chosen["kinds"][number]["kind"];

/** 頻度の欄 1 つ。per は、欄の 1 が NDF の値でいくつに当たるか（秒で持つ間隔を、日か時間で見せる） */
type Frequency = { readonly trigger: string; readonly label: "every" | "merges" | "whole" | "lines"; readonly unit: "days" | "hours" | "pulls" | "lines"; readonly per: number };
const HOUR_SECONDS = 3_600;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const everyDays: Frequency = { trigger: "interval_seconds", label: "every", unit: "days", per: DAY_SECONDS };
/** 選べる種類と、種類ごとの頻度の欄。並びは欄に出す順 */
export const PATROL_KINDS: Readonly<Record<PatrolKind, readonly Frequency[]>> = {
  discover: [everyDays],
  debt: [
    { trigger: "merged_pulls", label: "merges", unit: "pulls", per: 1 },
    { trigger: "days", label: "every", unit: "days", per: 1 },
    { trigger: "audit_days", label: "whole", unit: "days", per: 1 },
  ],
  health: [{ trigger: "interval_seconds", label: "every", unit: "hours", per: HOUR_SECONDS }],
  stocktake: [everyDays],
  docs: [{ trigger: "changed_lines", label: "lines", unit: "lines", per: 1 }],
};
export const KIND_NAMES = Object.keys(PATROL_KINDS) as PatrolKind[];
/** 選べる種類の名前か。NDF が足した知らない種類は偽 */
export const isPatrolKind = (kind: string): kind is PatrolKind => Object.hasOwn(PATROL_KINDS, kind);

const ACTIVE: ReadonlySet<SubPatrolChange["state"]> = new Set(["pending", "handed", "open", "merged"]);
/** 変更中か。偽なら、Pull Request にできなかった変更 */
export const isChanging = ({ state }: SubPatrolChange): boolean => ACTIVE.has(state);
/** PC がまだ Pull Request にしていないか */
export const isWaiting = (change: SubPatrolChange | null): boolean => change?.state === "pending" || change?.state === "handed";

// 項目の並びをそろえる。すぐ保存の部品は、保存した値と読み直した値を JSON の文字で比べる
const ordered = (value: SubPatrolReading): SubPatrolReading =>
  value.mode === "chosen" ? { mode: value.mode, kinds: value.kinds.map(({ kind, frequency }) => ({ kind, frequency: frequency.map(({ trigger, every }) => ({ trigger, every })) })) } : { mode: value.mode };

/** 次の変更のもとにする値。変更中ならその値、重なって書けなかったなら宛て先の値、ほかは今の値。読めていなければ undefined */
export function seenPatrol({ value, change }: SubPatrolRow): SubPatrolReading | undefined {
  const seen = change !== null && isChanging(change) ? change.value : (change?.current ?? value);
  return seen === null ? undefined : ordered(seen);
}

/** 書ける値なら、それ。まだ選んでいないか、NDF が足した知らない語があれば null */
export const writablePatrol = (value: SubPatrolReading): SubPatrolValue | null => subPatrolValue.safeParse(value).data ?? null;

/** この欄で表せず、保存すると消える種類と頻度の語 */
export function unknownWords(value: SubPatrolReading): string[] {
  if (value.mode !== "chosen") return [];
  return value.kinds.flatMap(({ kind, frequency }) => {
    if (!isPatrolKind(kind)) return [kind];
    const known = new Set(PATROL_KINDS[kind].map(({ trigger }) => trigger));
    return frequency.flatMap(({ trigger }) => (known.has(trigger) ? [] : [`${kind}.${trigger}`]));
  });
}

// ---- 欄の書きかけ ----

export type PatrolDraft = {
  /** まだ選んでいなければ null */
  readonly mode: SubPatrolValue["mode"] | null;
  readonly kinds: readonly PatrolKind[];
  /** 頻度の欄（frequencyKey）の文。空なら NDF の既定に任せる */
  readonly texts: Readonly<Record<string, string>>;
};
export const frequencyKey = (kind: PatrolKind, trigger: string): string => `${kind}.${trigger}`;

const textOf = (every: number, per: number): string => String(every / per);
// 欄ごとの、もとの値
const writtenOf = (value: SubPatrolReading): ReadonlyMap<string, number> =>
  new Map(value.mode === "chosen" ? value.kinds.flatMap(({ kind, frequency }) => (isPatrolKind(kind) ? frequency.map(({ trigger, every }) => [frequencyKey(kind, trigger), every] as const) : [])) : []);

export function patrolDraftOf(value: SubPatrolReading): PatrolDraft {
  const written = writtenOf(value);
  const fields = KIND_NAMES.flatMap((kind) => PATROL_KINDS[kind].map(({ trigger, per }) => ({ key: frequencyKey(kind, trigger), per })));
  return {
    mode: value.mode === "unset" ? null : value.mode,
    kinds: value.mode === "chosen" ? KIND_NAMES.filter((kind) => value.kinds.some((one) => one.kind === kind)) : [],
    texts: Object.fromEntries(fields.flatMap(({ key, per }) => (written.has(key) ? [[key, textOf(written.get(key)!, per)]] : []))),
  };
}

/** 種類の選択を入れ替える。並びは欄に出す順のまま */
export const withKind = (draft: PatrolDraft, kind: PatrolKind): PatrolDraft => ({ ...draft, kinds: KIND_NAMES.filter((one) => draft.kinds.includes(one) !== (one === kind)) });

export type DraftResult = { readonly value: SubPatrolValue } | { readonly problem: "noKind" } | { readonly problem: "frequency"; readonly keys: ReadonlySet<string> };

/** 欄の書きかけから、送る値を作る。範囲は操作の形（subPatrolValue）だけが持つ。from は開いたときの値で、直していない欄はその値のまま送る */
export function patrolOfDraft({ mode, kinds, texts }: PatrolDraft & { readonly mode: SubPatrolValue["mode"] }, from: SubPatrolReading): DraftResult {
  if (mode !== "chosen") return { value: { mode } };
  if (kinds.length === 0) return { problem: "noKind" };
  const written = writtenOf(from);
  const numberOf = (key: string, per: number): number | null => {
    const text = (texts[key] ?? "").normalize("NFKC").trim();
    const before = written.get(key);
    if (before !== undefined && text === textOf(before, per)) return before;
    return text === "" ? null : Number(text) * per;
  };
  const made = kinds.map((kind) => ({
    kind,
    frequency: PATROL_KINDS[kind].flatMap(({ trigger, per }) => {
      const every = numberOf(frequencyKey(kind, trigger), per);
      return every === null ? [] : [{ trigger, every }];
    }),
  }));
  const parsed = subPatrolValue.safeParse({ mode, kinds: made });
  if (parsed.success) return { value: parsed.data };
  const keys = parsed.error.issues.flatMap(({ path: [, kindAt, , triggerAt] }) => {
    const wrong = made[kindAt as number];
    const field = wrong?.frequency[triggerAt as number];
    return wrong === undefined || field === undefined ? [] : [frequencyKey(wrong.kind, field.trigger)];
  });
  return { problem: "frequency", keys: new Set(keys) };
}

// ---- 次の巡回の時期 ----

/** 1 つの種類の次の時期。due は時期が来ている、at はいちばん早い日時、left は量で決まる残り。どれか 1 つに当たると始まる */
export type NextPatrol = { readonly kind: string; readonly due: boolean; readonly at: string | null; readonly left: readonly { readonly trigger: string; readonly count: number }[] };

/** 種類ごとの次の時期を、早く来る順に並べる。時期の分からない種類は出さない。量で決まるものは、いつ来るか分からないので日時の後に置く */
export function nextPatrols(times: SubPatrolTimes, nowMs: number): NextPatrol[] {
  const rank = ({ due, at }: NextPatrol): number => (due ? 0 : at === null ? Number.POSITIVE_INFINITY : Date.parse(at));
  return times
    .map(({ kind, triggers }): NextPatrol => {
      const at = triggers.flatMap((one) => one.at ?? []).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
      const left = triggers.flatMap(({ trigger, left: count }) => (count === null ? [] : [{ trigger, count }]));
      return { kind, at, left, due: (at !== null && Date.parse(at) <= nowMs) || left.some(({ count }) => count === 0) };
    })
    .filter(({ at, left }) => at !== null || left.length > 0)
    .sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
}
