import type { ListRow, RouteClient } from "../../app/operations.ts";
import { conversationKey } from "./kept-draft.ts";

// 中継（ndf relay）が切り替えた会話を 1 本に組む部分（docs/nd-factory/detail/local-conversation.md の「続きの会話」）。
// つなぎは会話の行の continues（前の会話の ID）だけが持ち、届いた会話の ID は書き換えない。ここで、一覧の行の並びと、読み出しの連番の並びにする

type SessionRow = ListRow<"local_sessions.list">;
type MessageRow = ListRow<"local_messages.list">;
/** 会話 1 つの場所 */
export type Place = { readonly machine_id: string; readonly container_id: string; readonly session_id: string };
const placeOf = ({ machine_id, container_id, session_id }: Place): Place => ({ machine_id, container_id, session_id });

/** 1 本につながる会話。row は今の（最も新しい）会話、earlier はその前の会話の古い順 */
export type Conversation = {
  row: SessionRow;
  earlier: readonly SessionRow[];
  // 最も古い会話の前にも会話があったが、保存の期限を過ぎて行が無い
  expired: boolean;
};

const startedAt = (row: SessionRow): number => Date.parse(row.started_at);
const keyOf = (row: Pick<SessionRow, "machine_id" | "container_id">, sessionId: string): string => `${row.machine_id}/${row.container_id}/${sessionId}`;

/** その会話が、時刻 at より後も動いていると確かめられているか。状態の届いていない会話は、分からないので動いていないとみなす */
const isMovingAfter = (row: SessionRow, at: number): boolean => (row.state ?? null) !== null && row.state!.kind !== "ended" && Date.parse(row.state!.at) > at;

/**
 * 会話の行を、つながるものどうしで 1 本にまとめる。サブエージェントの会話は含めない。
 * 起動の時刻は、同じ会話を起動し直すと新しくなる。1 本の中は起動の順に並べるので、前の会話へ巻き戻ったら、その会話が今の会話になる
 */
export function conversationsOf(rows: readonly SessionRow[]): readonly Conversation[] {
  const bodies = rows.filter((row) => (row.agent_id ?? null) === null);
  const byKey = new Map(bodies.map((row) => [keyOf(row, row.session_id), row]));
  // continues は、前の形の端末の写しには無い
  const before = (row: SessionRow): SessionRow | undefined => ((row.continues ?? null) === null ? undefined : byKey.get(keyOf(row, row.continues!)));
  const sorted = [...bodies].sort((a, b) => startedAt(a) - startedAt(b));
  // 前の会話から見た続きの会話。同じ会話から 2 つに分かれていたら、後に始まった方にする
  const next = new Map<SessionRow, SessionRow>();
  // 続きの会話より後に起動し直した（巻き戻った）会話から見た、巻き戻る前の続きの会話
  const rewound = new Map<SessionRow, SessionRow[]>();
  for (const row of sorted) {
    const previous = before(row);
    if (previous === undefined || previous === row) continue;
    if (startedAt(previous) < startedAt(row)) next.set(previous, row);
    else rewound.set(previous, [...(rewound.get(previous) ?? []), row]);
  }
  const groups = new Map<SessionRow, SessionRow[]>();
  for (const row of sorted) {
    const previous = before(row);
    const linked = new Set<SessionRow[]>();
    if (previous !== undefined && next.get(previous) === row) linked.add(groups.get(previous)!);
    for (const later of rewound.get(row) ?? []) {
      const group = groups.get(later);
      // 巻き戻る前の続きの会話も動いていれば、隠さないよう別の会話のままにする
      if (group !== undefined && !isMovingAfter(group.at(-1)!, startedAt(row))) linked.add(group);
    }
    const merged = [...[...linked].flat().sort((a, b) => startedAt(a) - startedAt(b)), row];
    for (const one of merged) groups.set(one, merged);
  }
  const expired = (row: SessionRow): boolean => (row.continues ?? null) !== null && before(row) === undefined;
  return bodies.flatMap((row) => {
    const group = groups.get(row)!;
    return group.at(-1) === row ? [{ row, earlier: group.slice(0, -1), expired: group.some(expired) }] : [];
  });
}

/** 今の会話に、まだ届いていない値（状態の 1 行・最後に受けた時刻）を、前の会話から足す */
export function withEarlier<R extends SessionRow>(row: R, earlier: readonly SessionRow[]): R {
  return [...earlier].reverse().reduce<R>((held, previous) => {
    const status = held.status === null ? { status: previous.status, status_received_at: previous.status_received_at } : {};
    return { ...held, last_chunk_at: held.last_chunk_at ?? previous.last_chunk_at, ...status };
  }, row);
}

/** その ID の会話を含む 1 本。行が期限で消えた会話の ID でも、すぐ後ろの会話から引ける。無ければ undefined */
export function conversationWith<T extends Omit<Conversation, "expired">>(conversations: readonly T[], place: Place): T | undefined {
  const here = (row: SessionRow): boolean => row.machine_id === place.machine_id && row.container_id === place.container_id;
  const has = (row: SessionRow): boolean => here(row) && row.session_id === place.session_id;
  return conversations.find(({ row, earlier }) => has(row) || earlier.some(has)) ?? conversations.find(({ row, earlier }) => [...earlier, row].some((one) => here(one) && one.continues === place.session_id));
}

/** その ID の会話とつながる、今の（最も新しい）会話の場所。一覧に無ければ、その会話のまま */
export function currentPlaceOf<T extends Omit<Conversation, "expired">>(conversations: readonly T[], place: Place): Place {
  return placeOf(conversationWith(conversations, place)?.row ?? place);
}

// ---- 読み出し ----

/** 会話 1 つ分の連番の幅。連番は受けた時刻のミリ秒から始まるので、これに届かない */
const SPAN = 1e13;

export type MessagePage<T = MessageRow> = { kind: "ok"; items: readonly T[]; next: string | null } | { kind: "notFound" } | { kind: "error" };
/** 1 本にした並びの中の 1 件。seq は並び全体で通した連番、continued は続きの会話のもの */
type ChainMessage = MessageRow & { continued?: true };
/** 応答の 1 件の読み方。404 は登録解除・本人でない・セッションが消えた、のどれでも「見つかりません」にする */
export function pageOf<T>(reply: Awaited<ReturnType<RouteClient<"R17">["call"]>>, index = 0): MessagePage<T> {
  if (reply.kind !== "response") return { kind: "error" };
  if (!reply.result.ok) return reply.status === 404 ? { kind: "notFound" } : { kind: "error" };
  const first = reply.result.results[index] as { ok: boolean; status?: number; items?: readonly T[]; next_cursor?: string | null } | undefined;
  if (first === undefined) return { kind: "error" };
  if (!first.ok) return first.status === 403 || first.status === 404 ? { kind: "notFound" } : { kind: "error" };
  return { kind: "ok", items: first.items ?? [], next: first.next_cursor ?? null };
}

type ReadOne = (place: Place, item: { direction: "older" | "newer"; cursor?: string }) => Promise<MessagePage>;
// key は会話の鍵。別の PC で再開した会話は ID が変わらないので、ID だけでは見分けられない
type Link = { place: Place; key: string; order: number; lastChunkAt: string | null; continued: boolean };

export type ChainReader = {
  /** 1 本につながる会話の行（古い順）を取り込む。空なら、開いた会話だけのままにする。並びが入れ替わって（巻き戻って）前に読んだ分の連番が合わなくなったら真を返す */
  update(rows: readonly SessionRow[]): boolean;
  current(): Place;
  /** 読み出した会話と、今の会話（新しい順） */
  readPlaces(): readonly Place[];
  recentPlaces(count: number): readonly Place[];
  /** その連番の会話より前に会話があるか */
  hasBefore(seq: number | null): boolean;
  /** その連番の会話のつながりを受けているか。端末の写しの分は、つながりを受けるまで古い方へ読めない */
  isLinked(seq: number | null): boolean;
  older(cursor: number | null): Promise<MessagePage<ChainMessage>>;
  /** stale は、読み終えた前の会話に後から届いた分があること（最新のページから読み直す） */
  newer(cursor: number): Promise<MessagePage<ChainMessage> | { kind: "stale" }>;
};

/**
 * 1 本につながる会話を、1 つの会話のように前後へ読む。連番には会話の順を足す（開いた会話が 0、前は負、後は正）ので、
 * 会話が切り替わっても、読んだ分の連番は変わらない。前の会話へ巻き戻ったときだけ変わり、update が知らせる
 */
export function createChainReader(readOne: ReadOne, opened: Place): ChainReader {
  let links: readonly Link[] = [{ place: opened, key: conversationKey(opened), order: 0, lastChunkAt: null, continued: false }];
  const read = new Set<string>();
  // 次の会話へ進んだ後の、前の会話の最後の連番と、その後に届いていないことを確かめたときの時刻
  const passed = new Map<string, { seq: number; checkedAt: string | null | undefined }>();

  const orderOf = (seq: number): number => Math.floor(seq / SPAN);
  const last = (): Link => links.at(-1)!;
  const pageOf = async (link: Link, direction: "older" | "newer", seq: number | null): Promise<MessagePage<ChainMessage>> => {
    const page = await readOne(link.place, { direction, ...(seq === null ? {} : { cursor: String(seq) }) });
    // 読む間に、前の会話だけが保存の期限を過ぎた
    if (page.kind === "notFound" && link !== last()) return { kind: "ok", items: [], next: null };
    if (page.kind !== "ok") return page;
    if (page.items.length > 0) read.add(link.key);
    return { ...page, items: page.items.map((item) => ({ ...item, seq: link.order * SPAN + item.seq, ...(link.continued ? { continued: true as const } : {}) })) };
  };
  const gotLate = async (index: number): Promise<boolean> => {
    const link = links.slice(0, Math.max(index, 0)).findLast((one) => passed.has(one.key));
    const mark = link === undefined ? undefined : passed.get(link.key);
    if (link === undefined || mark === undefined || mark.checkedAt === link.lastChunkAt) return false;
    const page = await pageOf(link, "newer", mark.seq);
    if (page.kind !== "ok") return false;
    if (page.items.length > 0) passed.delete(link.key);
    else mark.checkedAt = link.lastChunkAt;
    return page.items.length > 0;
  };

  return {
    update(rows) {
      if (rows.length === 0) return false;
      const orders = new Map(links.map((link) => [link.key, link.order]));
      const openedAt = rows.findIndex((row) => conversationKey(row) === conversationKey(opened));
      links = rows.map((row, i) => ({ place: placeOf(row), key: conversationKey(row), order: i - openedAt, lastChunkAt: row.last_chunk_at, continued: (row.continues ?? null) !== null }));
      const moved = links.some((link) => orders.has(link.key) && orders.get(link.key) !== link.order);
      if (moved) passed.clear();
      return moved;
    },
    current: () => last().place,
    readPlaces: () => [...links].reverse().flatMap((link) => (link === last() || read.has(link.key) ? [link.place] : [])),
    recentPlaces: (count) => links.slice(-count).map((link) => link.place),
    hasBefore: (seq) => seq !== null && links[0]!.order < orderOf(seq),
    isLinked: (seq) => seq === null || links.some((link) => link.order === orderOf(seq)),
    async older(cursor) {
      const from = cursor === null ? last().order : orderOf(cursor);
      // 端末の写しの分で、つながりをまだ受けていない
      if (!links.some((link) => link.order === from)) return { kind: "ok", items: [], next: null };
      const behind = links.filter((link) => link.order <= from).reverse();
      for (const [i, link] of behind.entries()) {
        const page = await pageOf(link, "older", cursor !== null && link.order === from ? cursor - from * SPAN : null);
        const more = i < behind.length - 1;
        if (page.kind !== "ok") return page;
        if (page.items.length > 0) return { ...page, next: page.next ?? (more ? "earlier" : null) };
      }
      return { kind: "ok", items: [], next: null };
    },
    async newer(cursor) {
      const from = orderOf(cursor);
      if (await gotLate(links.findIndex((link) => link.order === from))) return { kind: "stale" };
      for (const link of links.filter((one) => one.order >= from)) {
        const page = await pageOf(link, "newer", link.order === from ? cursor - from * SPAN : null);
        if (page.kind !== "ok") return page;
        if (page.items.length > 0) {
          // 先へ進んだ会話の前は、1 度は読み直す。切り替わる直前の分は、続きの会話の分より後に届くことがある
          const before = link.order > from ? links.find((one) => one.order === from) : undefined;
          if (before !== undefined) passed.set(before.key, { seq: cursor - from * SPAN, checkedAt: undefined });
          return { ...page, next: page.next ?? (link === last() ? null : "later") };
        }
        if (page.next !== null) return page;
      }
      return { kind: "ok", items: [], next: null };
    },
  };
}
