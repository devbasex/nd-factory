import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { collectedPlaces } from "../src/screens/local/group-sessions.ts";
import { conversationsOf, currentPlaceOf, conversationWith, createChainReader, type MessagePage } from "../src/screens/local/session-chain.ts";
import { listSessions } from "../src/screens/local/session-list.ts";

// 中継が切り替えた会話を 1 本に組む決まりと、1 本にして前後へ読む読み出し

type SessionRow = ListRow<"local_sessions.list">;
type MessageRow = ListRow<"local_messages.list">;

const MACHINE = { machine_id: "pc", name: "pc", state: "online", paused: false, places: [] } as unknown as ListRow<"machines.list">;
const at = (minute: number): string => new Date(Date.UTC(2026, 0, 2, 0, minute)).toISOString();
const row = (id: string, minute: number, continues: string | null = null, over: Partial<SessionRow> = {}): SessionRow =>
  ({ machine_id: "pc", container_id: "ses_1", place: { name: null }, place_state: "running", session_id: id, agent_id: null, name: "app", title: id, role: "organizer", started_at: at(minute), last_chunk_at: at(minute), status: null, status_received_at: null, open_questions: [], state: null, continues, ...over }) as unknown as SessionRow;
const idsOf = (rows: readonly SessionRow[]) => conversationsOf(rows).map((c) => [...c.earlier.map((one) => one.session_id), c.row.session_id].join(">"));
const at811 = { machine_id: "pc", container_id: "ses_1" };

describe("会話を 1 本に組む", () => {
  it("3 回続けて切り替わっても 1 本で、どの ID からも引ける", () => {
    const rows = [row("d", 3, "c"), row("a", 0), row("c", 2, "b"), row("b", 1, "a")];
    expect(idsOf(rows)).toEqual(["a>b>c>d"]);
    for (const session_id of ["a", "b", "c", "d"]) expect(conversationWith(conversationsOf(rows), { ...at811, session_id })?.row.session_id).toBe("d");
  });

  it("つなぎの無い会話と、別の置き場の同じ ID の会話はつながない", () => {
    expect(idsOf([row("a", 0), row("b", 1), row("c", 2, "a", { container_id: "ses_2" })])).toEqual(["a", "b", "c"]);
  });

  it("同じ会話の起動し直しで started_at が新しくなっても 1 本のままで、起動し直した会話を今の会話にする", () => {
    // 先頭・途中・末尾のどれを起動し直しても同じ
    expect(idsOf([row("a", 9), row("b", 1, "a"), row("c", 2, "b")])).toEqual(["b>c>a"]);
    expect(idsOf([row("a", 0), row("b", 9, "a"), row("c", 2, "b")])).toEqual(["a>c>b"]);
    expect(idsOf([row("a", 0), row("b", 1, "a"), row("c", 9, "b")])).toEqual(["a>b>c"]);
  });

  it("13 本の切り替わりの後で最初の会話へ巻き戻っても、どの ID からも今動いている会話が引ける", () => {
    const ids = Array.from({ length: 13 }, (_, i) => `n${i}`);
    const ended = { state: { kind: "ended", at: at(30) } } as Partial<SessionRow>;
    const rows = [row("a", 40, null, { state: { kind: "working", at: at(41) } } as Partial<SessionRow>), ...ids.map((id, i) => row(id, i + 1, i === 0 ? "a" : ids[i - 1]!, ended))];
    const found = conversationsOf(rows);
    expect(found).toHaveLength(1);
    for (const session_id of ["a", ...ids]) expect(conversationWith(found, { ...at811, session_id })?.row.session_id).toBe("a");
  });

  it("巻き戻った会話からまた切り替わったら、巻き戻る前の会話も含めて 1 本にする", () => {
    expect(idsOf([row("a", 5), row("b", 1, "a"), row("c", 2, "b"), row("x", 6, "a")])).toEqual(["b>c>a>x"]);
  });

  it("巻き戻る前の続きの会話が、起動し直しの後も動いていれば、隠さず別の会話として出す", () => {
    const working = (minute: number) => ({ state: { kind: "working", at: at(minute) } }) as Partial<SessionRow>;
    expect(idsOf([row("a", 5), row("b", 1, "a", working(6))])).toEqual(["a", "b"]);
    // 起動し直しより前の知らせは、止まったことがまだ届いていないだけなので、つなぐ
    expect(idsOf([row("a", 5), row("b", 1, "a", working(4))])).toEqual(["b>a"]);
  });

  it("互いに前の会話を指していても、止まらずに後から起動した方を今の会話にする", () => {
    expect(idsOf([row("a", 5, "b"), row("b", 1, "a")])).toEqual(["b>a"]);
  });

  it("同じ会話から 2 つに分かれたら、後に始まった方を続きにし、どの会話も消さない", () => {
    expect(idsOf([row("a", 0), row("b", 1, "a"), row("c", 2, "a")])).toEqual(["b", "a>c"]);
  });

  it("前の会話が期限で消えても残りは 1 本のままで、消えた ID でも開ける", () => {
    const found = conversationWith(conversationsOf([row("b", 1, "a"), row("c", 2, "b")]), { ...at811, session_id: "a" });
    expect(found).toMatchObject({ row: { session_id: "c" }, expired: true });
  });

  it("一覧と集めている置き場では 1 行になり、まだ届いていない状態の 1 行と最後に受けた時刻を前の会話から足す", () => {
    const status = { schema: 1, updated_at: at(0) } as unknown as SessionRow["status"];
    const sessions = [row("a", 0, null, { status }), row("b", 1, "a", { last_chunk_at: null })];
    const listed = listSessions({ machines: [MACHINE], sessions, now: Date.parse(at(2)) });
    expect(listed).toMatchObject([{ row: { session_id: "b", last_chunk_at: at(0), status } }]);
    expect(collectedPlaces(MACHINE, sessions).map((place) => place.sessions.length)).toEqual([1]);
  });
});

describe("1 本にして読む", () => {
  const message = (seq: number) => ({ seq }) as unknown as MessageRow;
  /** 会話ごとのチャンクの連番から、2 件ずつ返す */
  const readerOf = (world: Record<string, number[]>, opened: string) => {
    const reader = createChainReader(async (place, item): Promise<MessagePage> => {
      const all = world[place.session_id];
      if (all === undefined) return { kind: "notFound" };
      const cursor = item.cursor === undefined ? null : Number(item.cursor);
      const pool = all.filter((seq) => cursor === null || (item.direction === "older" ? seq < cursor : seq > cursor));
      const items = item.direction === "older" ? pool.slice(-2) : pool.slice(0, 2);
      return { kind: "ok", items: items.map(message), next: pool.length > items.length ? "more" : null };
    }, { ...at811, session_id: opened });
    return reader;
  };
  const CHAIN = [row("a", 0), row("b", 1, "a"), row("c", 2, "b"), row("d", 3, "c")];
  const seqsOf = (page: { kind: string; items?: readonly { seq: number }[] }) => (page.items ?? []).map((item) => item.seq);

  it.each(["a", "c", "d"])("%s の URL から開いても、3 回の切り替わりを越えて先頭までさかのぼれ、連番の順が崩れない", async (opened) => {
    const reader = readerOf({ a: [10, 11, 12], b: [10], c: [], d: [5, 6, 7] }, opened);
    reader.update(CHAIN);
    const pages: number[][] = [];
    let more = true;
    for (let cursor: number | null = null; more; ) {
      const page = await reader.older(cursor);
      if (page.kind !== "ok") throw new Error("read");
      pages.unshift(seqsOf(page));
      cursor = pages[0]![0] ?? null;
      more = page.next !== null;
    }
    const all = pages.flat();
    expect(all).toHaveLength(7);
    expect(all).toEqual([...all].sort((x, y) => x - y));
    expect(reader.readPlaces().map((place) => place.session_id)).toEqual(["d", "b", "a"]);
  });

  it("端末に残した今の会話の分は、つながりを受けるまで、古い方へ読めないと答える", async () => {
    const world = { a: [10, 11], b: [3, 4] };
    const before = readerOf(world, "a");
    before.update(CHAIN.slice(0, 2));
    const [seq] = seqsOf(await before.older(null));
    const reopened = readerOf(world, "a");
    expect(reopened.isLinked(seq!)).toBe(false);
    reopened.update(CHAIN.slice(0, 2));
    expect(reopened.isLinked(seq!)).toBe(true);
    expect(seqsOf(await reopened.older(seq!))).toEqual([10, 11]);
  });

  it("別の PC で続けた同じ ID の会話へも、間を抜かずに前後へ読める", async () => {
    const world: Record<string, number[]> = { pc: [10, 11], home: [3, 4] };
    const reader = createChainReader(async (place, item): Promise<MessagePage> => {
      const all = world[place.machine_id]!;
      return { kind: "ok", items: (item.cursor === undefined ? all : all.filter((seq) => (item.direction === "older" ? seq < Number(item.cursor) : seq > Number(item.cursor)))).map(message), next: null };
    }, { ...at811, machine_id: "home", session_id: "a" });
    reader.update([row("a", 0), row("a", 1, null, { machine_id: "home" as never })]);
    expect(reader.current().machine_id).toBe("home");
    const latest = await reader.older(null);
    expect(latest).toMatchObject({ items: [{ seq: 3 }, { seq: 4 }], next: "earlier" });
    const before = seqsOf(await reader.older(3));
    expect(before).toHaveLength(2);
    expect(before.at(-1)!).toBeLessThan(3);
    // 元の PC の会話の終わりから、移した先の会話の頭へ進む
    expect(seqsOf(await reader.newer(before.at(-1)!))).toEqual([3, 4]);
    expect(reader.readPlaces().map((place) => place.machine_id)).toEqual(["home", "pc"]);
  });

  it("開いている間に切り替わると、読み終えた所から続きの会話の頭へ進む", async () => {
    const world: Record<string, number[]> = { a: [10, 11] };
    const reader = readerOf(world, "a");
    expect(await reader.newer(11)).toMatchObject({ kind: "ok", items: [], next: null });
    world["b"] = [3, 4];
    reader.update(CHAIN.slice(0, 2));
    expect(reader.current().session_id).toBe("b");
    const page = await reader.newer(11);
    expect(page).toMatchObject({ items: [{ continued: true }, { continued: true }], next: null });
    expect(seqsOf(page)[0]).toBeGreaterThan(11);
  });

  it("開いている間に前の会話へ巻き戻ると、並びが入れ替わったと知らせ、最新のページから巻き戻った会話を読む", async () => {
    const reader = readerOf({ a: [10, 11], b: [3, 4] }, "a");
    expect(reader.update(CHAIN.slice(0, 2))).toBe(false);
    expect(reader.update(CHAIN.slice(0, 2))).toBe(false);
    expect(reader.update([CHAIN[1]!, row("a", 9)])).toBe(true);
    expect(reader.current().session_id).toBe("a");
    const latest = await reader.older(null);
    expect(seqsOf(latest)).toEqual([10, 11]);
    // 巻き戻る前の会話へもさかのぼれる
    expect(latest).toMatchObject({ next: "earlier" });
    expect(await reader.older(10)).toMatchObject({ items: [{ continued: true }, { continued: true }], next: null });
  });

  it("続きへ進んだ後に前の会話の残りが届いたら、読み直しを知らせる", async () => {
    const world: Record<string, number[]> = { a: [10], b: [3] };
    const reader = readerOf(world, "a");
    reader.update(CHAIN.slice(0, 2));
    const newest = seqsOf(await reader.newer(10))[0]!;
    expect(await reader.newer(newest)).toMatchObject({ kind: "ok", items: [] });
    world["a"]!.push(11);
    reader.update([row("a", 0, null, { last_chunk_at: at(9) }), CHAIN[1]!]);
    expect(await reader.newer(newest)).toEqual({ kind: "stale" });
  });
});

describe("currentPlaceOf", () => {
  it("つながるどの会話からも今の会話を引き、一覧に無い会話と並んで動いている会話はそのまま返す", () => {
    const linked = conversationsOf([row("a", 1), row("b", 2, "a")]);
    expect(["a", "b", "x"].map((session_id) => currentPlaceOf(linked, { ...at811, session_id }).session_id)).toEqual(["b", "b", "x"]);
    // 前の会話を起動し直した後も、続きの会話が動いている
    const parallel = conversationsOf([row("a", 3), { ...row("b", 2, "a"), state: { kind: "working", at: "2099-01-01T00:00:00.000Z" } }]);
    expect(["a", "b"].map((session_id) => currentPlaceOf(parallel, { ...at811, session_id }).session_id)).toEqual(["a", "b"]);
  });
});
