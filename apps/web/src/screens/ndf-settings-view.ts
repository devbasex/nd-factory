import { NDF_PC_PLACE } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../app/operations.ts";
import type { Translator } from "../i18n/translate.ts";
import type { SessionFeed } from "./local/session-feed.ts";

// ndf設定（R23）の、見る場所の一覧と、行の組み立て。効いている値と決めたスコープは NDF の答えのまま使う

type Reading = ListRow<"ndf_settings.list">;
type Value = Reading["values"][number];
type ScopeValue = Pick<Value, "value" | "omitted">;

/** 画面で選べるスコープ。並べる順であって、優先順位ではない */
export const SCOPES = ["user", "pc", "container", "repo"] as const;
export type Scope = (typeof SCOPES)[number];

export type NdfPlace = {
  // URL の ?place= の値（<マシンの ID>/<見る場所>）
  readonly id: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly container: string;
  readonly kind: "session" | "dev" | "pc";
  readonly name: string;
  // PC がオンラインで、コンテナが動いている（今の値を読める）
  readonly live: boolean;
};

/** 選べる見る場所。マシンごとに、セッション・開発コンテナ・「PC だけ」の順に並べる */
export function placesOf({ machines, containers, rows }: Pick<SessionFeed, "machines" | "containers" | "rows">): readonly NdfPlace[] {
  return machines.flatMap((machine) => {
    const online = machine.state === "online" && !machine.paused;
    const place = (container: string, kind: NdfPlace["kind"], name: string, live: boolean): NdfPlace => ({ id: `${machine.machine_id}/${container}`, machineId: machine.machine_id, machineName: machine.name, container, kind, name, live: online && live });
    const own = containers.filter((c) => c.machine_id === machine.machine_id);
    const sessions = own.map((c) => {
      const title = c.name ?? rows.find((row) => row.row.machine_id === c.machine_id && row.row.container_id === c.session_id)?.name;
      return place(c.session_id, "session", title === undefined ? c.repository : `${title}（${c.repository}）`, c.state === "running");
    });
    const listed = new Set<string>([NDF_PC_PLACE, ...own.map((c) => c.session_id)]);
    const dev = (machine.places ?? [])
      .filter((p) => !listed.has(p.container_id) && !p.container_id.startsWith("ses_") && p.state !== "removed")
      .map((p) => place(p.container_id, "dev", p.container_name ?? p.container_id, p.state === "running"));
    return [...sessions, ...dev, place(NDF_PC_PLACE, "pc", "", true)];
  });
}

/** 最初に出す場所。最後に開いたセッション、無ければ一覧の先頭 */
export const defaultPlace = (places: readonly NdfPlace[], last: string | null): NdfPlace | null => places.find((p) => p.id === last) ?? places[0] ?? null;

export type SettingRow = Value & {
  readonly description: string;
  readonly unit: string | null;
  readonly pending: boolean;
  // 4 つのスコープのうち、値の無いもの。allowed は、置けるスコープか
  readonly empty: readonly { readonly scope: Scope; readonly allowed: boolean }[];
};

/** 画面の 1 行ずつ。値の並びは NDF の答えの順のまま */
export function rowsOfReading({ values, definitions }: Pick<Reading, "values" | "definitions">, locale: string): readonly SettingRow[] {
  const byKey = new Map((definitions ?? []).map((d) => [d.key, d]));
  return values.map((value) => {
    const definition = byKey.get(value.key);
    const set = new Set([value.scope, ...value.unused.map((u) => u.scope), ...value.merged]);
    const empty = definition === undefined ? [] : SCOPES.filter((scope) => !set.has(scope)).map((scope) => ({ scope, allowed: definition.scopes.includes(scope) }));
    const description = (locale === "en" ? definition?.description_en : null) ?? definition?.description ?? "";
    return { ...value, description, unit: definition?.unit ?? null, pending: definition?.pending ?? false, empty };
  });
}

/** そのスコープに書いてある値。無ければ null。重ねた値では、スコープごとの中身が分からないので、決めたスコープだけを見る */
export const valueOfScope = (row: SettingRow, scope: Scope): ScopeValue | null => (row.scope === scope ? row : (row.unused.find((u) => u.scope === scope) ?? null));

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

/** 値の表示。文字はそのまま、数は桁を区切って単位を添え、配列とオブジェクトは JSON のまま出す */
export function valueText(t: Translator, { value, omitted }: ScopeValue, unit: string | null): string {
  if (value === null) return t(omitted === "too_large" ? "settings.ndf.tooLarge" : "settings.ndf.hidden");
  const parsed: unknown = JSON.parse(value);
  if (parsed === null) return t("settings.ndf.none");
  if (typeof parsed === "boolean") return t(parsed ? "settings.ndf.on" : "settings.ndf.off");
  const text = typeof parsed === "string" ? parsed : typeof parsed === "number" ? parsed.toLocaleString("en-US", { maximumFractionDigits: 10 }) : value;
  return unit === null || typeof parsed === "object" ? text : t("settings.ndf.withUnit", { value: text, unit });
}
