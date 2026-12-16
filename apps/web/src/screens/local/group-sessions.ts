import type { ListRow } from "../../app/operations.ts";
import { conversationsOf, withEarlier } from "./session-chain.ts";

// 手元の会話の行の名前・状態・置き場の決め方（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」）。
// 枠のセッションの一覧（session-list.ts）と、R14 の集めている置き場が使う

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;

// 置き場の ID の短い形の字数
const SHORT_ID = 12;

/** 画面で名前を付けたセッションの会話は、その名前をタイトルにする（nd ランタイムが決めたタイトルより先に使う）。コンテナの中の `ndf run` の会話は、自分の名前のままにする */
export function withGivenName(row: SessionRow, containers: readonly ContainerRow[]): SessionRow {
  if (row.role !== "organizer") return row;
  const name = containers.find((c) => c.machine_id === row.machine_id && c.session_id === row.container_id)?.name ?? null;
  return name === null ? row : { ...row, title: name };
}

export type SessionData = {
  key: string;
  row: SessionRow;
  // 会話のタイトル（画面で付けた名前があればそれ）、無ければ作業フォルダの名前・最後の人の発言・起動の時刻（nameIsStartedAt が真）
  name: string;
  nameIsStartedAt: boolean;
  // 作業フォルダの名前。name に使ったか、届いていなければ null
  folder: string | null;
  lastHuman: string | null;
  // ブランチ。届いていなければ null
  branch: string | null;
};

/** 行の会話の状態。状態の届いていない会話（前の版の nd ランタイム、前の形の端末の写し）は unknown */
export type SessionStateKind = NonNullable<SessionRow["state"]>["kind"] | "unknown";
export const stateKindOf = (row: SessionRow): SessionStateKind => row.state?.kind ?? "unknown";

// マシンは 70 秒までに状態を確かめ直すので、これより古ければ今の状態とは言えない
export const STATE_FRESH_MS = 180_000;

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

/** 手元の会話 1 つを指す鍵。R17 の端末のキャッシュの対象の ID と同じ形 */
export const sessionKey = (row: Pick<SessionRow, "machine_id" | "container_id" | "session_id">): string =>
  `${row.machine_id}/${row.container_id}/${row.session_id}`;

/** 置き場の小見出し。ホストは text が null（呼ぶ側が翻訳の「ホスト」を出す）。title はコンテナの ID の全体 */
export function placementLabel(placement: { kind: "host" } | { kind: "container"; id: string; name: string | null }): { text: string | null; title: string } {
  if (placement.kind === "host") return { text: null, title: "" };
  return { text: placement.name ?? placement.id.slice(0, SHORT_ID), title: placement.id };
}

export const timeOf = (iso: string | null): number => (iso === null ? 0 : Date.parse(iso));
const latestOf = (times: readonly (string | null)[]): string | null =>
  times.reduce<string | null>((latest, at) => (at !== null && timeOf(at) > timeOf(latest) ? at : latest), null);

// オーガナイザーを先に、Issue の実行（conductor）を後に、それぞれ最後に受けた時刻の新しい順
const byRoleThenTime = (a: SessionData, b: SessionData): number =>
  Number(a.row.role === "conductor") - Number(b.row.role === "conductor") || timeOf(b.row.last_chunk_at) - timeOf(a.row.last_chunk_at);

// ホストを先に、ほかはコンテナの名前（無ければ ID）の順
const byPlace = (a: PlacementData, b: PlacementData): number =>
  Number(a.kind === "container") - Number(b.kind === "container") || (a.name ?? a.containerId).localeCompare(b.name ?? b.containerId);

export const byNameOrder = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);

// 置き場の無い行（古い形）はホストに入れる
const containerOf = (row: SessionRow): string => row.container_id ?? "host";

export function dataOf(given: SessionRow, names: ReadonlyMap<string, string>, branches: ReadonlyMap<string, string>): SessionData {
  const row = { ...given, container_id: containerOf(given) };
  const key = sessionKey(row);
  const lastHuman = names.get(key) ?? null;
  const folder = row.name === "" ? null : row.name;
  // タイトルの項目は、前の形の端末の写しには無い
  const name = row.title ?? folder ?? lastHuman;
  const branch = row.status?.workspace?.branch || branches.get(key) || null;
  return { key, row, lastHuman, branch, name: name ?? row.started_at, nameIsStartedAt: name === null, folder: folder === name ? null : folder };
}

/** 置き場のコンテナが止まっているか消えたか。マシンの行の places と、会話の行の置き場の状態のどちらかで決める */
export const isPlaceStopped = (machine: Pick<MachineRow, "places">, containerId: string, rows: readonly SessionRow[]): boolean =>
  [(machine.places ?? []).find((place) => place.container_id === containerId)?.state, ...rows.map((row) => row.place_state)].some(
    (state) => state === "stopped" || state === "removed",
  );

function placementOf(machine: MachineRow, containerId: string, sessions: readonly SessionData[]): PlacementData {
  const collected = (machine.places ?? []).find((place) => place.container_id === containerId);
  const kind = containerId === "host" ? "host" : "container";
  const name = kind === "host" ? null : (sessions.find((s) => (s.row.place?.name ?? null) !== null)?.row.place.name ?? collected?.container_name ?? null);
  return {
    containerId,
    kind,
    name,
    stopped: isPlaceStopped(machine, containerId, sessions.map((s) => s.row)),
    lastReceivedAt: latestOf(sessions.map((s) => s.row.last_chunk_at)),
    sessions: [...sessions].sort(byRoleThenTime),
  };
}

function placementsOf(machine: MachineRow, sessions: readonly SessionRow[]): PlacementData[] {
  const byContainer = new Map<string, SessionData[]>();
  // サブエージェントの会話は行にしない（R17 の本体の会話の中に出す。決定 20）
  for (const { row: current, earlier } of conversationsOf(sessions)) {
    if (current.machine_id !== machine.machine_id) continue;
    const row = withEarlier(current, earlier);
    const id = containerOf(row);
    byContainer.set(id, [...(byContainer.get(id) ?? []), dataOf(row, new Map(), new Map())]);
  }
  return [...byContainer].map(([id, rows]) => placementOf(machine, id, rows)).sort(byPlace);
}

/** R14 の集めている置き場の一覧。会話のある置き場に、会話の無いコンテナ（マシンの行の places）を足す */
export function collectedPlaces(machine: MachineRow, sessions: readonly SessionRow[]): readonly PlacementData[] {
  const withSessions = placementsOf(machine, sessions);
  const listed = new Set(withSessions.map((p) => p.containerId));
  const silent = (machine.places ?? [])
    .filter((place) => !listed.has(place.container_id))
    .map((place) => ({ ...placementOf(machine, place.container_id, []), lastReceivedAt: place.last_seen_at }));
  return [...withSessions, ...silent].sort(byPlace);
}
