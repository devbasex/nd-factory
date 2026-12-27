import { NDF_PC_PLACE, type NdfPcFileScope, type NdfSettingDefinition, type NdfSettingRule } from "@nd-factory/contracts/rows/local";
import { isNdfSettingWritable, sameNdfValue } from "@nd-factory/core/ndf-setting";
import type { ListRow, OneItem } from "../app/operations.ts";
import type { Translator } from "../i18n/translate.ts";
import type { SessionFeed } from "./local/session-feed.ts";
import { isThemeTalk } from "./shared/theme-talk.ts";

// ndf設定（R23）の、見る場所の一覧と、行の組み立て。効いている値と決めたスコープは NDF の答えのまま使う

type Reading = ListRow<"ndf_settings.list">;
type Value = Reading["values"][number];
type ScopeValue = Pick<Value, "value" | "omitted">;
export type Changes = OneItem<"ndf_setting_changes.get">;
export type Change = Changes["changes"][number];
export type Pull = Changes["pulls"][number];

/** フロントで選べるスコープ。並べる順であって、優先順位ではない。コンテナのスコープは NDF が廃止したので選ばせない（#1196） */
export const SCOPES = ["user", "pc", "repo"] as const;
/** 廃止したコンテナのスコープ。NDF が答える語 */
const RETIRED_SCOPE = "container";
export type Scope = (typeof SCOPES)[number];

export type NdfPlace = {
  // URL の ?place= の値（<マシンの ID>/<リポジトリ>。リポジトリを選ばないときは <マシンの ID>/pc）
  readonly id: string;
  readonly machineId: string;
  readonly machineName: string;
  // 値を読む所（セッションのコンテナか「PC だけ」）。利用者には見せない（#1374）
  readonly container: string;
  readonly kind: "repository" | "pc";
  // リポジトリの名前。「PC だけ」は空
  readonly name: string;
  // repo の値を読むセッションの様子。running は動いている、stopped は止まっている（最後に届いた値を出す）、none は無い
  readonly session: "running" | "stopped" | "none";
  // このリポジトリの、このマシンのセッション。最後に開いたセッションから最初の場所を選ぶのに使う
  readonly sessionIds: readonly string[];
  // リポジトリの変更の宛て先。相談のセッションしか無いときと、セッションの無いときと、「PC だけ」には無い
  readonly repository: { readonly projectId: string; readonly name: string } | null;
  // PC がオンラインで、読む所が動いている（今の値を読める）
  readonly live: boolean;
};

type FeedContainer = SessionFeed["containers"][number];
/** repo の値を読むセッションの順。動いているもの、テーマの相談でないものを先にする */
const readerRank = (c: FeedContainer): number => (c.state === "running" ? 0 : 2) + (isThemeTalk(c) ? 1 : 0);

/** 選べる見る場所。マシンごとに、見えるリポジトリと「PC だけ」の順に並べる。コンテナは選ばせず、リポジトリのセッションから裏で読む（#1374） */
export function placesOf({ machines, containers, repositories }: Pick<SessionFeed, "machines" | "containers" | "repositories">): readonly NdfPlace[] {
  // 大文字と小文字だけが違う名前は、同じリポジトリ
  const names = new Map<string, string>();
  for (const name of [...repositories.map((r) => r.github_repo), ...containers.map((c) => c.repository)]) if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  const sorted = [...names.values()].sort((a, b) => a.localeCompare(b));
  return machines.flatMap((machine) => {
    const online = machine.state === "online" && !machine.paused;
    const base = { machineId: machine.machine_id, machineName: machine.name };
    const own = containers.filter((c) => c.machine_id === machine.machine_id);
    const repos = sorted.map((name): NdfPlace => {
      const sessions = own.filter((c) => c.repository.toLowerCase() === name.toLowerCase());
      const reader = [...sessions].sort((a, b) => readerRank(a) - readerRank(b))[0];
      const session = reader === undefined ? "none" : reader.state === "running" ? "running" : "stopped";
      return {
        ...base,
        id: `${machine.machine_id}/${name}`,
        // セッションが無ければ、ユーザーと所有PC の値だけを「PC だけ」から読む
        container: reader?.session_id ?? NDF_PC_PLACE,
        kind: "repository",
        name,
        session,
        sessionIds: sessions.map((c) => c.session_id),
        repository: reader === undefined || isThemeTalk(reader) ? null : { projectId: reader.project_id, name },
        live: online && session !== "stopped",
      };
    });
    const pc: NdfPlace = { ...base, id: `${machine.machine_id}/${NDF_PC_PLACE}`, container: NDF_PC_PLACE, kind: "pc", name: "", session: "none", sessionIds: [], repository: null, live: online };
    return [...repos, pc];
  });
}

/** 最初に出す場所。最後に開いたセッションのリポジトリ、無ければ動いているセッションのある場所、それも無ければ一覧の先頭 */
export const defaultPlace = (places: readonly NdfPlace[], last: { readonly machineId: string; readonly sessionId: string } | null): NdfPlace | null =>
  places.find((p) => p.machineId === last?.machineId && p.sessionIds.includes(last.sessionId)) ?? places.find((p) => p.session === "running") ?? places[0] ?? null;

/** 選んだ所有PC とリポジトリ。スコープを行き来しても保つ。null はまだ選んでいない（初めの場所を使う） */
export type NdfPick = { readonly machineId: string | null; readonly repository: string | null };

/** 選べるリポジトリの名前。一覧の順のまま */
export const repositoryNamesOf = (places: readonly NdfPlace[]): readonly string[] => [...new Set(places.filter((p) => p.kind === "repository").map((p) => p.name))];

/** リポジトリの値を読む所有PC の候補。そのリポジトリのセッションがある PC、無ければすべての PC */
export function readersOf(places: readonly NdfPlace[], repository: string): readonly NdfPlace[] {
  const all = places.filter((p) => p.kind === "repository" && p.name === repository);
  const withSession = all.filter((p) => p.session !== "none");
  return withSession.length === 0 ? all : withSession;
}

/**
 * スコープに要る場所（#1571）。所有PC は「PC だけ」、リポジトリはそのリポジトリと値を読む所有PC で、ユーザーには場所が要らない。
 * 選んだものが候補に無ければ、リポジトリは動いているセッションのあるもの、所有PC は動いているセッションのある PC を選ぶ
 */
export function placeOfScope(places: readonly NdfPlace[], scope: Exclude<Scope, "user">, { machineId, repository }: NdfPick): NdfPlace | null {
  if (scope === "pc") return places.find((p) => p.kind === "pc" && p.machineId === machineId) ?? places.find((p) => p.kind === "pc") ?? null;
  const names = repositoryNamesOf(places);
  const name = names.find((n) => n === repository) ?? places.find((p) => p.kind === "repository" && p.session === "running")?.name ?? names[0];
  if (name === undefined) return null;
  const readers = readersOf(places, name);
  return readers.find((p) => p.machineId === machineId) ?? readers.find((p) => p.session === "running") ?? readers[0] ?? null;
}

/** NDF の版の比べ。数の並びで比べ、版の分からないものを古いものとする @internal */
export function compareNdfVersion(a: string | null, b: string | null): number {
  const parts = (version: string | null): number[] => (version ?? "").split(/[^0-9]+/).filter((part) => part !== "").map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? -1) - (y[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** ユーザーのスコープで使う読み取り。定義の届いたもののうち、NDF がいちばん新しいもの。同じ版なら新しく読んだもの。無ければ null（#1571） */
export function newestReading<R extends Pick<Reading, "ndf_version" | "definitions" | "read_at">>(readings: readonly R[]): R | null {
  const known = readings.filter((r) => r.definitions !== null);
  return [...known].sort((a, b) => compareNdfVersion(b.ndf_version, a.ndf_version) || Date.parse(b.read_at) - Date.parse(a.read_at))[0] ?? null;
}

export type SettingRow = Value & {
  readonly description: string;
  readonly unit: string | null;
  readonly pending: boolean;
  // その場所の NDF の定義。定義に無いキーは undefined
  readonly definition: NdfSettingDefinition | undefined;
  // 選べるスコープのうち、値の無いもの。allowed は、置けるスコープか
  readonly empty: readonly { readonly scope: Scope; readonly allowed: boolean }[];
};

/** フロントの 1 行ずつ。値の並びは NDF の答えの順のまま */
export function rowsOfReading({ values, definitions }: Pick<Reading, "values" | "definitions">, locale: string): readonly SettingRow[] {
  const byKey = new Map((definitions ?? []).map((d) => [d.key, d]));
  return values.map((value) => {
    const definition = byKey.get(value.key);
    const set = new Set([value.scope, ...value.unused.map((u) => u.scope), ...value.merged]);
    const empty = definition === undefined ? [] : SCOPES.filter((scope) => !set.has(scope)).map((scope) => ({ scope, allowed: definition.scopes.includes(scope) }));
    const description = (locale === "en" ? definition?.description_en : null) ?? definition?.description ?? "";
    return { ...value, description, unit: definition?.unit ?? null, pending: definition?.pending ?? false, definition, empty };
  });
}

/** そのスコープに書いてある値。無ければ null。重ねた値では、スコープごとの中身が分からないので、決めたスコープだけを見る */
export const valueOfScope = (row: SettingRow, scope: Scope | "default"): ScopeValue | null => (row.scope === scope ? row : (row.unused.find((u) => u.scope === scope) ?? null));

/** ユーザーの値。nd-factory の正本から引く。正本を読めないとき（つながらない端末）は、PC に届いた写しから引く */
export const userValueOf = (row: SettingRow, changes: Pick<Changes, "user_values"> | null): string | null =>
  changes === null ? (valueOfScope(row, "user")?.value ?? null) : (changes.user_values.find((v) => v.key === row.key)?.value ?? null);

/** まとまりの見出しは、キーの最初の語をそのまま使う */
export function groupsOf(rows: readonly SettingRow[]): readonly { readonly group: string; readonly rows: readonly SettingRow[] }[] {
  const groups = new Map<string, SettingRow[]>();
  for (const row of rows) {
    const group = row.key.split(".")[0] ?? row.key;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  return [...groups].map(([group, members]) => ({ group, rows: members }));
}

export function matchesQuery(row: SettingRow, query: string): boolean {
  const text = `${row.key} ${row.description}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

type Unknown = Reading["unknown"][number];
/**
 * この NDF が使わないキーを、知らないキーと、廃止したコンテナのスコープに残っている値に分ける。
 * どちらも NDF は使わない。残っている値は移さず、所有PC かリポジトリに書き直すよう案内する（#1196）
 */
export function unusedKeysOf(unknown: readonly Unknown[]): { readonly unknown: readonly Unknown[]; readonly retired: readonly Unknown[] } {
  return { unknown: unknown.filter((u) => u.scope !== RETIRED_SCOPE), retired: unknown.filter((u) => u.scope === RETIRED_SCOPE) };
}

/** 値の表示。文字はそのまま、数は桁を区切って単位を添え、配列とオブジェクトは JSON のまま出す */
export function valueText(t: Translator, { value, omitted }: ScopeValue, unit: string | null): string {
  if (value === null) return t(omitted === "too_large" ? "settings.ndf.tooLarge" : "settings.ndf.hidden");
  const parsed: unknown = JSON.parse(value);
  if (parsed === null) return t("settings.ndf.none");
  if (typeof parsed === "boolean") return t(parsed ? "settings.ndf.on" : "settings.ndf.off");
  const text = typeof parsed === "string" ? parsed : typeof parsed === "number" ? parsed.toLocaleString("en-US", { maximumFractionDigits: 10 }) : value;
  return unit === null || typeof parsed === "object" ? text : t("settings.ndf.withUnit", { value: text, unit });
}

// ---- 変更 ----

/** 見ている場所に関わる変更だけにする。ほかのリポジトリの変更は、この場所の値に関わらない。ユーザーのスコープでは、ユーザーの変更だけにする */
export const changesAt = (all: Changes, { repository }: Pick<NdfPlace, "repository">, scope: Scope): Changes => ({
  ...all,
  changes: scope === "user" ? all.changes.filter((c) => c.scope === "user") : all.changes,
  // フロントと入れ替わりの途中の、前の API の応答には無い
  pulls: scope === "user" ? [] : ((all.pulls as Changes["pulls"] | undefined) ?? []).filter((p) => p.repository.toLowerCase() === repository?.name.toLowerCase()),
});

/** このスコープの値をフロントから変えられない理由。変えられれば null */
export type Blocked = "unknown" | "notAllowed" | "noRepository" | "managed" | "pending" | "runtime" | "runtimeRepository" | "class" | "form";
/** `writable` は、PC の nd ランタイムがリポジトリの変更を受け取れる版か（まだ分からなければ null） */
export function blockedOf({ definition }: Pick<SettingRow, "definition">, scope: Scope, { repository }: Pick<NdfPlace, "repository">, writable: Pick<Changes, "repository_writable"> | null): Blocked | null {
  if (definition === undefined) return "unknown";
  if (definition.managed !== undefined) return "managed";
  if (!definition.scopes.includes(scope)) return "notAllowed";
  // キーの性質の理由を、見る場所と今だけの理由より先に返す。場所を替えても版を上げても変えられないキーに、それを案内しない
  if (definition.pending) return "pending";
  if (definition.class !== "normal") return "class";
  if (definition.settable !== undefined && !isNdfSettingWritable(definition, scope)) return "form";
  if (scope === "repo" && repository === null) return "noRepository";
  // 書けるかを送らない、前の nd ランタイムが読んだ定義
  if (definition.settable === undefined) return "runtime";
  return scope === "repo" && writable?.repository_writable === false ? "runtimeRepository" : null;
}

/**
 * 変えられない理由の種類。now は今だけの理由（版が古いなど）、place は見る場所を替えれば変えられる理由、key はキーの性質。
 * 「設定可能な項目だけ」の絞り込みは、now のキーを残す。外すと一覧が空になり、何を設定できるのか分からなくなる
 */
const BLOCKED_KINDS: Readonly<Record<Blocked, "now" | "place" | "key">> = {
  runtime: "now",
  runtimeRepository: "now",
  noRepository: "place",
  unknown: "key",
  notAllowed: "key",
  managed: "key",
  pending: "key",
  class: "key",
  form: "key",
};

/** 選んだスコープで設定可能な行と、設定可能な行が 1 つも無いときの、見る場所の理由。どのキーにも定義がまだ届いていなければ、見分けられないので全部残す */
export function settableRows(rows: readonly SettingRow[], scope: Scope, place: Pick<NdfPlace, "repository">): { readonly settable: readonly SettingRow[]; readonly placeReason: Blocked | null } {
  if (rows.every((row) => row.definition === undefined)) return { settable: rows, placeReason: null };
  const judged = rows.map((row) => ({ row, blocked: blockedOf(row, scope, place, null) }));
  return {
    settable: judged.filter(({ blocked }) => blocked === null || BLOCKED_KINDS[blocked] === "now").map(({ row }) => row),
    placeReason: judged.find(({ blocked }) => blocked !== null && BLOCKED_KINDS[blocked] === "place")?.blocked ?? null,
  };
}

/** 選んで決める値の、選択肢の JSON。書いて決める値なら null */
export function choicesOf(rule: NdfSettingRule): readonly string[] | null {
  if (rule.enum !== undefined) return rule.enum.map((value) => JSON.stringify(value));
  return rule.type === "boolean" ? ["true", "false"] : null;
}

/** 欄に出す文。値が無ければ空 */
export function draftOf(rule: NdfSettingRule, value: string | null): string {
  if (value === null || choicesOf(rule) !== null) return value ?? "";
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === "string" ? parsed : String(parsed);
}

/** 欄の文が表す値の JSON。空か、数でなければ null */
export function jsonOfDraft(rule: NdfSettingRule, draft: string): string | null {
  if (draft.trim() === "") return null;
  if (choicesOf(rule) !== null) return draft;
  if (rule.type === "string") return JSON.stringify(draft);
  const number = Number(draft);
  return Number.isFinite(number) ? JSON.stringify(number) : null;
}

/** 数の範囲の文。範囲が無ければ空 */
export function rangeText(t: Translator, { minimum, exclusiveMinimum, maximum, exclusiveMaximum }: NdfSettingRule): string {
  const parts = [
    minimum === undefined ? null : t("settings.ndf.edit.range.min", { value: minimum }),
    exclusiveMinimum === undefined ? null : t("settings.ndf.edit.range.over", { value: exclusiveMinimum }),
    // 実数の上限は、範囲として読めない
    maximum === undefined || maximum > Number.MAX_SAFE_INTEGER ? null : t("settings.ndf.edit.range.max", { value: maximum }),
    exclusiveMaximum === undefined ? null : t("settings.ndf.edit.range.under", { value: exclusiveMaximum }),
  ];
  return parts.filter((part) => part !== null).join(t("settings.ndf.edit.range.and"));
}

/** 変更の今の様子。waiting は、見ている場所でまだ読み直していない */
export type ChangeStatus = "waiting" | "done" | "conflict" | "failed" | "withdrawn" | "expired";
export function statusOf({ state, delivered, updated_at }: Change, receivedAt: string): ChangeStatus {
  if (state === "pending" || state === "handed") return "waiting";
  if (state !== "applied") return state;
  const appliedAt = delivered === null ? updated_at : delivered.here_at;
  return appliedAt !== null && Date.parse(appliedAt) <= Date.parse(receivedAt) ? "done" : "waiting";
}

/** このスコープで、このキーの値を決めている変更。取り下げたものは除く（一覧は新しい順） */
export const latestChange = ({ changes }: Changes, scope: Scope, key: string): Change | undefined => changes.find((c) => c.scope === scope && c.key === key && c.state !== "withdrawn");

/** 変更を送るときに、見ていた値とする今の値。ユーザーは nd-factory、所有PC は PC のファイルが正本 */
export function currentOf(row: SettingRow, scope: NdfPcFileScope, changes: Changes, receivedAt: string): string | null {
  if (scope === "user") return changes.user_values.find((v) => v.key === row.key)?.value ?? null;
  const latest = latestChange(changes, scope, row.key);
  // ファイルへは書いたが、この場所の値をまだ読み直していない
  if (latest?.state === "applied" && statusOf(latest, receivedAt) === "waiting") return latest.value;
  return valueOfScope(row, scope)?.value ?? null;
}

// ---- リポジトリの変更 ----

/** リポジトリの変更の様子。waiting は、PC がまだ Pull Request にしていない */
export type PullStatus = "waiting" | Exclude<Pull["state"], "pending" | "handed">;
export const pullStatusOf = ({ state }: Pull): PullStatus => (state === "pending" || state === "handed" ? "waiting" : state);

/** このキーを変えた、最後の Pull Request の変更。取り下げたものは除く（一覧は新しい順） */
export const latestPull = ({ pulls }: Changes, key: string): Pull | undefined => pulls.find((p) => p.state !== "withdrawn" && p.changes.some((c) => c.key === key));
const isActive = (pull: Pull): boolean => ["waiting", "open"].includes(pullStatusOf(pull));

/** 次の変更のもとにする今の値。Pull Request にしている途中か開いている変更があればその値、無ければ見ている場所のファイルの値 */
export function repositoryValueOf(row: SettingRow, { pulls }: Changes): string | null {
  const change = pulls.filter(isActive).flatMap((p) => p.changes).find((c) => c.key === row.key);
  return change === undefined ? (valueOfScope(row, "repo")?.value ?? null) : change.value;
}

/** まだ Pull Request にしていない変更。キーごとに、変えた後の値（null は削除）と、見ていた値 */
export type Drafts = Readonly<Record<string, { readonly value: string | null; readonly expected: string | null }>>;
/** 変更を加える。見ていた値に戻したら外す */
export function withDraft(drafts: Drafts, key: string, value: string | null, expected: string | null): Drafts {
  const { [key]: _before, ...rest } = drafts;
  return sameNdfValue(value, expected) ? rest : { ...rest, [key]: { value, expected } };
}
