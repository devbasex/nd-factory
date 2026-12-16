import type { ListRow } from "../../app/operations.ts";

// 中継（ndf relay）が切り替えた会話を 1 本に組む部分（docs/nd-factory/detail/local-conversation.md の「続きの会話」）。
// つなぎは会話の行の continues（前の会話の ID）だけが持ち、届いた会話の ID は書き換えない。ここで、一覧の行の並びと、読み出しの連番の並びにする

type SessionRow = ListRow<"local_sessions.list">;
type MessageRow = ListRow<"local_messages.list">;
type Place = Pick<SessionRow, "machine_id" | "container_id" | "session_id">;

/** 1 本につながる会話。row は今の（最も新しい）会話、earlier はその前の会話の古い順 */
export type Conversation = {
  row: SessionRow;
  earlier: readonly SessionRow[];
  // 最も古い会話の前にも会話があったが、保存の期限を過ぎて行が無い
  expired: boolean;
};

const startedAt = (row: SessionRow): number => Date.parse(row.started_at);
const keyOf = (row: Pick<SessionRow, "machine_id" | "container_id">, sessionId: string): string => `${row.machine_id}/${row.container_id}/${sessionId}`;

/** 会話の行を、つながるものどうしでまとめる。サブエージェントの会話は含めない */
export function conversationsOf(rows: readonly SessionRow[]): readonly Conversation[] {
  const bodies = rows.filter((row) => (row.agent_id ?? null) === null);
  const byKey = new Map(bodies.map((row) => [keyOf(row, row.session_id), row]));
  // continues は、前の形の端末の写しには無い
  const before = (row: SessionRow): SessionRow | undefined => {
    const found = (row.continues ?? null) === null ? undefined : byKey.get(keyOf(row, row.continues!));
    // 前の会話を後から始め直していれば、今は別の会話として動いている
    return found !== undefined && startedAt(found) < startedAt(row) ? found : undefined;
  };
  // 同じ会話から 2 つに分かれていたら、後に始まった方を続きにする
  const next = new Map<SessionRow, SessionRow>();
  for (const row of [...bodies].sort((a, b) => startedAt(a) - startedAt(b))) {
    const previous = before(row);
    if (previous !== undefined) next.set(previous, row);
  }
  return bodies.filter((row) => !next.has(row)).map((row) => {
    const earlier: SessionRow[] = [];
    let first = row;
    for (let previous = before(row); previous !== undefined && next.get(previous) === first; previous = before(first)) {
      earlier.unshift(previous);
      first = previous;
    }
    return { row, earlier, expired: (first.continues ?? null) !== null && !byKey.has(keyOf(first, first.continues!)) };
  });
}

/** 今の会話に、まだ届いていない値（タイトル・状態の 1 行・最後に受けた時刻）を、前の会話から足す */
export function withEarlier(row: SessionRow, earlier: readonly SessionRow[]): SessionRow {
  return [...earlier].reverse().reduce<SessionRow>((held, previous) => {
    const status = held.status === null ? { status: previous.status, status_received_at: previous.status_received_at } : {};
    return { ...held, title: held.title ?? previous.title ?? null, last_chunk_at: held.last_chunk_at ?? previous.last_chunk_at, ...status };
  }, row);
}

/** その ID の会話を含む 1 本。行が期限で消えた会話の ID でも、すぐ後ろの会話から引ける。無ければ undefined */
export function conversationWith<T extends Omit<Conversation, "expired">>(conversations: readonly T[], place: Place): T | undefined {
  const here = (row: SessionRow): boolean => row.machine_id === place.machine_id && row.container_id === place.container_id;
  const has = (row: SessionRow): boolean => here(row) && row.session_id === place.session_id;
  return conversations.find(({ row, earlier }) => has(row) || earlier.some(has)) ?? conversations.find(({ row, earlier }) => here(row) && (earlier[0] ?? row).continues === place.session_id);
}

// ---- 読み出し ----

/** 会話 1 つ分の連番の幅。連番は受けた時刻のミリ秒から始まるので、これに届かない */
const SPAN = 1e13;

export type MessagePage<T = MessageRow> = { kind: "ok"; items: readonly T[]; next: string | null } | { kind: "notFound" } | { kind: "error" };
/** 1 本にした並びの中の 1 件。seq は並び全体で通した連番、continued は続きの会話のもの */
type ChainMessage = MessageRow & { continued?: true };
type ReadOne = (sessionId: string, item: { direction: "older" | "newer"; cursor?: string }) => Promise<MessagePage>;
type Link = { sessionId: string; order: number; lastChunkAt: string | null; continued: boolean };

export type ChainReader = {
  /** 1 本につながる会話の行（古い順）を取り込む。空なら、開いた会話だけのままにする */
  update(rows: readonly SessionRow[]): void;
  currentId(): string;
  /** 読み出した会話と、今の会話の ID（新しい順） */
  readIds(): readonly string[];
  recentIds(count: number): readonly string[];
  /** その連番の会話より前・後ろに会話があるか */
  hasBefore(seq: number | null): boolean;
  hasAfter(seq: number | null): boolean;
  older(cursor: number | null): Promise<MessagePage<ChainMessage>>;
  /** stale は、読み終えた前の会話に後から届いた分があること（最新のページから読み直す） */
  newer(cursor: number): Promise<MessagePage<ChainMessage> | { kind: "stale" }>;
};

/**
 * 1 本につながる会話を、1 つの会話のように前後へ読む。連番には会話の順を足す（開いた会話が 0、前は負、後は正）ので、
 * 会話が切り替わっても、読んだ分の連番は変わらない
 */
export function createChainReader(readOne: ReadOne, openedId: string): ChainReader {
  let links: readonly Link[] = [{ sessionId: openedId, order: 0, lastChunkAt: null, continued: false }];
  const read = new Set<string>();
  // 次の会話へ進んだ後の、前の会話の最後の連番と、その後に届いていないことを確かめたときの時刻
  const passed = new Map<string, { seq: number; checkedAt: string | null | undefined }>();

  const orderOf = (seq: number): number => Math.floor(seq / SPAN);
  const last = (): Link => links.at(-1)!;
  const pageOf = async (link: Link, direction: "older" | "newer", seq: number | null): Promise<MessagePage<ChainMessage>> => {
    const page = await readOne(link.sessionId, { direction, ...(seq === null ? {} : { cursor: String(seq) }) });
    // 読む間に、前の会話だけが保存の期限を過ぎた
    if (page.kind === "notFound" && link !== last()) return { kind: "ok", items: [], next: null };
    if (page.kind !== "ok") return page;
    if (page.items.length > 0) read.add(link.sessionId);
    return { ...page, items: page.items.map((item) => ({ ...item, seq: link.order * SPAN + item.seq, ...(link.continued ? { continued: true as const } : {}) })) };
  };
  const gotLate = async (index: number): Promise<boolean> => {
    const link = links.slice(0, Math.max(index, 0)).findLast((one) => passed.has(one.sessionId));
    const mark = link === undefined ? undefined : passed.get(link.sessionId);
    if (link === undefined || mark === undefined || mark.checkedAt === link.lastChunkAt) return false;
    const page = await pageOf(link, "newer", mark.seq);
    if (page.kind !== "ok") return false;
    if (page.items.length > 0) passed.delete(link.sessionId);
    else mark.checkedAt = link.lastChunkAt;
    return page.items.length > 0;
  };

  return {
    update(rows) {
      if (rows.length === 0) return;
      const opened = rows.findIndex((row) => row.session_id === openedId);
      links = rows.map((row, i) => ({ sessionId: row.session_id, order: i - opened, lastChunkAt: row.last_chunk_at, continued: (row.continues ?? null) !== null }));
    },
    currentId: () => last().sessionId,
    readIds: () => [...links].reverse().flatMap((link) => (link === last() || read.has(link.sessionId) ? [link.sessionId] : [])),
    recentIds: (count) => links.slice(-count).map((link) => link.sessionId),
    hasBefore: (seq) => seq !== null && links[0]!.order < orderOf(seq),
    hasAfter: (seq) => seq !== null && last().order > orderOf(seq),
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
          if (before !== undefined) passed.set(before.sessionId, { seq: cursor - from * SPAN, checkedAt: undefined });
          return { ...page, next: page.next ?? (link === last() ? null : "later") };
        }
        if (page.next !== null) return page;
      }
      return { kind: "ok", items: [], next: null };
    },
  };
}
