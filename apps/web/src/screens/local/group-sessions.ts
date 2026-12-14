import type { ListRow } from "../../app/operations.ts";

// R2 の「手元のマシン」と R14 の集めている置き場の、マシン → 置き場 → セッションのまとめ方（docs/nd-factory/detail/local-conversation.md の「画面の置き方」）。
// 1 つの置き場に複数のオーガナイザーがあっても並び、別の置き場の同じ名前のラッパーは別の行になる

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;

// 置き場の ID の短い形の字数
const SHORT_ID = 12;

export type SessionData = {
  key: string;
  row: SessionRow;
  // ラッパーの名前、無ければ最後の人の発言、それも無ければ起動の時刻（nameIsStartedAt が真）
  name: string;
  nameIsStartedAt: boolean;
  lastHuman: string | null;
  // ブランチ。届いていなければ null
  branch: string | null;
};

/** 行の会話の状態。状態の届いていない会話（前の版の nd ランタイム、前の形の端末の写し）は unknown */
export type SessionStateKind = NonNullable<SessionRow["state"]>["kind"] | "unknown";
export const stateKindOf = (row: SessionRow): SessionStateKind => row.state?.kind ?? "unknown";

const LIVE_ORDER: readonly SessionStateKind[] = ["asking", "working", "waiting"];

/** 返事待ち・作業中・待機中の順に並べた会話と、状態の分からない会話と、終わった会話に分ける。同じ状態の中は元の並びのまま */
export function splitByState<T>(items: readonly T[], rowOf: (item: T) => SessionRow): { live: readonly T[]; unknown: readonly T[]; ended: readonly T[] } {
  const of = (kind: SessionStateKind): readonly T[] => items.filter((item) => stateKindOf(rowOf(item)) === kind);
  return { live: LIVE_ORDER.flatMap(of), unknown: of("unknown"), ended: of("ended") };
}

// マシンは 70 秒までに状態を確かめ直すので、これより古ければ今の状態とは言えない
const STATE_FRESH_MS = 180_000;

/** 状態がいつのものかを添える時刻。マシンから今の状態が届いていれば null（終わった会話は、つながっていれば添えない） */
export function stateAsOf(machine: Pick<MachineRow, "state" | "paused">, row: SessionRow, now: number): string | null {
  const state = row.state ?? null;
  if (state === null) return null;
  if (machine.state !== "online" || machine.paused) return state.at;
  return state.kind !== "ended" && now - Date.parse(state.at) > STATE_FRESH_MS ? state.at : null;
}

export type PlacementData = {
  containerId: string;
  kind: "host" | "container";
  // コンテナの表示の名前。ホストと、名前の分からないコンテナは null
  name: string | null;
  stopped: boolean;
  lastReceivedAt: string | null;
  sessions: readonly SessionData[];
};

export type MachineGroupData = { machine: MachineRow; placements: readonly PlacementData[] };

/** 手元の会話 1 つを指す鍵。R17 の端末のキャッシュの対象の ID と同じ形 */
export const sessionKey = (row: Pick<SessionRow, "machine_id" | "container_id" | "session_id">): string =>
  `${row.machine_id}/${row.container_id}/${row.session_id}`;

/** 置き場の小見出し。ホストは text が null（呼ぶ側が翻訳の「ホスト」を出す）。title はコンテナの ID の全体 */
export function placementLabel(placement: { kind: "host" } | { kind: "container"; id: string; name: string | null }): { text: string | null; title: string } {
  if (placement.kind === "host") return { text: null, title: "" };
  return { text: placement.name ?? placement.id.slice(0, SHORT_ID), title: placement.id };
}

const timeOf = (iso: string | null): number => (iso === null ? 0 : Date.parse(iso));
const latestOf = (times: readonly (string | null)[]): string | null =>
  times.reduce<string | null>((latest, at) => (at !== null && timeOf(at) > timeOf(latest) ? at : latest), null);

// オーガナイザーを先に、レーンを後に、それぞれ最後に受けた時刻の新しい順
const byRoleThenTime = (a: SessionData, b: SessionData): number =>
  Number(a.row.role === "conductor") - Number(b.row.role === "conductor") || timeOf(b.row.last_chunk_at) - timeOf(a.row.last_chunk_at);

// ホストを先に、ほかはコンテナの名前（無ければ ID）の順
const byPlace = (a: PlacementData, b: PlacementData): number =>
  Number(a.kind === "container") - Number(b.kind === "container") || (a.name ?? a.containerId).localeCompare(b.name ?? b.containerId);

// 置き場の無い行（古い形）はホストに入れる
const containerOf = (row: SessionRow): string => row.container_id ?? "host";

function dataOf(row: SessionRow, names: ReadonlyMap<string, string>, branches: ReadonlyMap<string, string>): SessionData {
  const key = sessionKey(row);
  const lastHuman = names.get(key) ?? null;
  const name = row.name !== "" ? row.name : lastHuman;
  const branch = row.status?.workspace?.branch || branches.get(key) || null;
  return { key, row, lastHuman, branch, name: name ?? row.started_at, nameIsStartedAt: name === null };
}

function placementOf(machine: MachineRow, containerId: string, sessions: readonly SessionData[]): PlacementData {
  const collected = (machine.places ?? []).find((place) => place.container_id === containerId);
  const kind = containerId === "host" ? "host" : "container";
  const name = kind === "host" ? null : (sessions.find((s) => (s.row.place?.name ?? null) !== null)?.row.place.name ?? collected?.container_name ?? null);
  const states = [collected?.state, ...sessions.map((s) => s.row.place_state)];
  return {
    containerId,
    kind,
    name,
    stopped: states.some((state) => state === "stopped" || state === "removed"),
    lastReceivedAt: latestOf(sessions.map((s) => s.row.last_chunk_at)),
    sessions: [...sessions].sort(byRoleThenTime),
  };
}

function placementsOf(machine: MachineRow, sessions: readonly SessionRow[], names: ReadonlyMap<string, string>, branches: ReadonlyMap<string, string>): PlacementData[] {
  const byContainer = new Map<string, SessionData[]>();
  for (const row of sessions) {
    // サブエージェントの会話は行にしない（R17 の本体の会話の中に出す。決定 20）
    if (row.machine_id !== machine.machine_id || (row.agent_id ?? null) !== null) continue;
    const id = containerOf(row);
    byContainer.set(id, [...(byContainer.get(id) ?? []), dataOf({ ...row, container_id: id }, names, branches)]);
  }
  return [...byContainer].map(([id, rows]) => placementOf(machine, id, rows)).sort(byPlace);
}

/** マシン（名前の順）→ 置き場 → セッションにまとめる */
export function groupSessions(
  machines: readonly MachineRow[],
  sessions: readonly SessionRow[],
  names: ReadonlyMap<string, string>,
  branches: ReadonlyMap<string, string> = new Map(),
): readonly MachineGroupData[] {
  return [...machines]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((machine) => ({ machine, placements: placementsOf(machine, sessions, names, branches) }));
}

/** R14 の集めている置き場の一覧。会話のある置き場に、会話の無いコンテナ（マシンの行の places）を足す */
export function collectedPlaces(machine: MachineRow, sessions: readonly SessionRow[]): readonly PlacementData[] {
  const withSessions = placementsOf(machine, sessions, new Map(), new Map());
  const listed = new Set(withSessions.map((p) => p.containerId));
  const silent = (machine.places ?? [])
    .filter((place) => !listed.has(place.container_id))
    .map((place) => ({ ...placementOf(machine, place.container_id, []), lastReceivedAt: place.last_seen_at }));
  return [...withSessions, ...silent].sort(byPlace);
}
