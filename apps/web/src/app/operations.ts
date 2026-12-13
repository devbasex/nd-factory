import type { CallResult } from "@nd-factory/contracts/client";
import type { ItemOf, ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { Clock } from "@nd-factory/core/clock";
import type { ApiReply, ApiSender, SessionOwner } from "../offline/api-transport.ts";
import { readApiTime } from "../offline/resend-time.ts";
import { ROUTE_OPERATIONS } from "../routes/route-operations.generated.ts";
import type { RouteId } from "../routes/route-table.ts";
import type { ScreenDevice } from "./device-view.ts";

// 呼べる操作を型で絞ったクライアントと、画面の読み書きが使う口。送信は送信の口に任せ、クライアントは名前と結果の型を絞るだけにする。
// 画面は送信の口を持たず、ここで作ったクライアントと口だけを受ける（#28 の詳細設計の「ルートごとのクライアント」）

// 枠（どのルートでも出る画面の外側）が読む操作。画面一覧の R2 と R16 の行にある 4 つ
const FRAME_OPERATIONS = ["waiting_counts.get", "organizers.list", "teams.list", "projects.list"] as const;

// ルートごとの操作は、画面の文書の画面一覧の表から作った ROUTE_OPERATIONS だけを正にする
const CLIENT_OPERATIONS = { ...ROUTE_OPERATIONS, frame: FRAME_OPERATIONS } as const;

type ClientKey = keyof typeof CLIENT_OPERATIONS;

export type OpNamed<N> = Extract<(typeof OPERATIONS)[number], { name: N }>;

type Response = Extract<ApiReply, { kind: "response" }>;

// 送信の口の応答の結果を、呼んだ操作の結果の型に絞ったもの
export type RouteReply<N> = Exclude<ApiReply, Response> | (Omit<Response, "result"> & { result: CallResult<OpNamed<N>> });

// 呼び出しごとに送信の口へ渡す値。timed は送り直しの直前に API の時刻を読み始めた時点（ScreenIo.readTime の since）で、
// 端末のデータを使える場面の送信の口は、そこから長く経っていれば送らずに stale-time を返す（#12 の「時刻の新しさ」）
/** 後の単位の画面が write.ts を通して使う。今はテストだけが使う @internal */
export type CallOptions = { timed?: { since: { perf: number; wall: number } } };

export type RouteClient<K extends ClientKey> = {
  call<N extends (typeof CLIENT_OPERATIONS)[K][number]>(
    name: N,
    items: readonly [ItemOf<OpNamed<N>>, ...ItemOf<OpNamed<N>>[]],
    options?: CallOptions,
  ): Promise<RouteReply<N>>;
};

function clientOf<K extends ClientKey>(key: K, send: ApiSender): RouteClient<K> {
  const names = new Set<string>(CLIENT_OPERATIONS[key]);
  return {
    async call(name, items, options) {
      if (!names.has(name)) throw new TypeError(`呼べる操作の表に無い操作: ${name}`);
      const timed = options?.timed === undefined ? {} : { timed: options.timed };
      // 結果は送信の口が操作の結果の zod で確かめてある。型だけを呼んだ操作に絞る
      return (await send({ name, items, ...timed })) as RouteReply<typeof name>;
    },
  };
}

// 枠の 4 つの操作だけを受けるクライアント
export function frameClientOf(send: ApiSender): RouteClient<"frame"> {
  return clientOf("frame", send);
}

// そのルートの、画面一覧の表の操作だけを受けるクライアント
export function routeClientOf<R extends RouteId>(route: R, send: ApiSender): RouteClient<R> {
  return clientOf(route, send);
}

// 枠が全ページを読む一覧の操作
type PagedName = "teams.list" | "projects.list";

// 一覧の操作の成功の結果の 1 行
export type ListRow<N extends (typeof OPERATIONS)[number]["name"]> = Extract<ResultOf<OpNamed<N>>, { ok: true }> extends { items: readonly (infer T)[] } ? T : never;

// 全ページを読んだ結果。kind は端末のデータのそろえ方の読み手（offline/sync.ts の ListResult）と同じ分け方にする。
// denied はアイテムの 403・404、auth は 401、temporary はそのほか（通信の失敗・送らなかった・5xx・途中のページの失敗）
export type PagesRead<T> = { kind: "ok"; items: T[]; date: string | null } | { kind: "denied" | "temporary" | "auth" };

// 読むページの上限。不透明なカーソルが同じ値を返し続けても読み終わるようにする（100 行 × 100 ページ）
/** @internal */
export const MAX_PAGES = 100;

const TEMPORARY = { kind: "temporary" } as const;

type PageResult = { ok: true; items?: unknown; next_cursor?: string | null } | { ok: false; status: number };

// 一覧を next_cursor が null になるまで読む。途中のページで失敗したら、読めたページも捨てて失敗を返す
export async function readAllPages<N extends PagedName>(client: RouteClient<"frame">, name: N): Promise<PagesRead<ListRow<N>>> {
  const call = client.call as unknown as (n: PagedName, items: readonly [{ cursor?: string }]) => Promise<ApiReply>;
  const items: ListRow<N>[] = [];
  let date: string | null = null;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const reply = await call(name, [cursor === undefined ? {} : { cursor }]);
    if (reply.kind !== "response") return TEMPORARY;
    if (!reply.result.ok) return reply.status === 401 ? { kind: "auth" } : TEMPORARY;
    const first = reply.result.results[0] as PageResult | undefined;
    if (first === undefined) return TEMPORARY;
    if (!first.ok) return first.status === 403 || first.status === 404 ? { kind: "denied" } : TEMPORARY;
    if (!Array.isArray(first.items)) return TEMPORARY;
    items.push(...(first.items as ListRow<N>[]));
    date = reply.date ?? date;
    if (first.next_cursor === null || first.next_cursor === undefined) return { kind: "ok", items, date };
    cursor = first.next_cursor;
  }
  return TEMPORARY;
}

// ルートの値（react-router の params）
export type RouteParams = Readonly<Partial<Record<string, string>>>;

// teams.list の行のうち、役割を決めるのに読む項目
type TeamRow = { readonly team_id: string; readonly my_role: string };
// 読めた teams.list の行。読む前と読めないときは null
export type TeamsRead = readonly TeamRow[] | null;
// projects.get の結果のうち、割り当て先のチームを決める項目
export type ProjectRead = { readonly team_id: string };

export type Role = "owner" | "member" | "unknown";

const TEAM_ROUTES: ReadonlySet<RouteId> = new Set(["R9", "R10", "R11", "R12", "R13"]);

// 対象のチームの行の my_role を返す。対象は R8 がプロジェクトの割り当て先、R9〜R13 がルートの teamId。
// ほかのルートは役割で出し分けない。対象の行を読む前・読めないとき・知らない役割の値は unknown
export function roleFor(route: RouteId, params: RouteParams, teams: TeamsRead, project: ProjectRead | null): Role {
  const teamId = route === "R8" ? project?.team_id : TEAM_ROUTES.has(route) ? params["teamId"] : undefined;
  if (teamId === undefined || teams === null) return "unknown";
  const role = teams.find((t) => t.team_id === teamId)?.my_role;
  return role === "owner" || role === "member" ? role : "unknown";
}

type TimeRead = Awaited<ReturnType<typeof readApiTime>>;

// 画面が使う認証の扱い。照合とサインインのやり直しは起動の組み立てが持つ
export type ScreenAuth = {
  current(): SessionOwner | null;
  isCurrent(owner: SessionOwner): Promise<boolean>;
  refresh(): Promise<boolean>;
  signin(returnTo: string): Promise<void>;
  sessionEnded(owner: SessionOwner): Promise<void>;
};

export type ScreenIo = {
  online(): boolean;
  // 送り直しの直前に API の時刻を読む。つながっていなければ読まずに null
  readTime(): Promise<TimeRead | null>;
  // 端末のデータを使えないときは null
  device: ScreenDevice | null;
  auth: ScreenAuth;
  clock: Clock;
};

export type ScreenIoDeps = {
  send: ApiSender;
  online: () => boolean;
  device: ScreenDevice | null;
  auth: ScreenAuth;
  clock: Clock;
  // 送り方と同じ単調な時計
  perfNow: () => number;
};

// 画面の読み書きが使う口を 1 つにまとめる。送信の口は時刻の読み出しの中に閉じ、画面へは渡さない
export function createScreenIo(d: ScreenIoDeps): ScreenIo {
  return {
    online: d.online,
    readTime: async () => (d.online() ? readApiTime(d.send, { perfNow: d.perfNow, wallNow: () => d.clock.epochMs() }) : null),
    device: d.device,
    auth: d.auth,
    clock: d.clock,
  };
}

// 枠の操作の読み出しと今のルートから作る、枠と画面が読む値
export type FrameState = {
  // 端末のデータを開いている途中。開き終えると ScreenIo を作り直し、途中の送信を止めるので、押下によらない送信はその後に始める
  deviceOpening?: boolean;
  counts: { waiting: number; stopped: number } | null;
  // 読み込み中と、teams.list と projects.list のどちらも読めないときは null
  places: readonly { to: string; name: string; nested?: boolean }[] | null;
  sprintsPath: string | null;
  // projects.list の行の、プロジェクトの ID から今の割り当て先のチームの ID への対応。読み込み中と読めないときは null。
  // R4 はこれでチームを決めて usage.get・execution_settings.get をチームの ID で指す（席で判定する読み出し）
  projectTeams: ReadonlyMap<string, string> | null;
  // teams.list の行（自分が席を持つチームの ID と名前）。読み込み中と読めないときは null。
  // R8 は割り当てたチームの名前と、割り当てを移す先の選択肢に、R10 は割り当てるチームの名前に使う
  teams: readonly { readonly team_id: string; readonly name: string }[] | null;
  // 枠の場所の一覧（teams.list・projects.list）を読み直す。チームを作った後と招待を受けた後に R9 が呼ぶ。読み直す口が無ければ持たない
  reloadPlaces?: () => void;
  // 画面の対象のチームの、自分の席の役割。R8 は割り当て先のチームを決める projects.get の結果を渡し、ほかのルートは null を渡す。
  // 対象は前に開いたチームでなく、そのルートの対象だけで決める（roleFor）
  role(project: ProjectRead | null): Role;
};

// ルートごとの機能の画面が受ける値（#28 の詳細設計の「機能の画面」）。self は起動が読んだ自分の利用者の ID で、
// 読めなければ null。立てた人だけに出す操作（R2・R15 の入力欄など）を、結果の行の created_by と照らして決める
export type RouteScreenProps<R extends RouteId> = {
  client: RouteClient<R>;
  io: ScreenIo;
  role: Role;
  frame: FrameState;
  self: string | null;
  params: RouteParams;
};
