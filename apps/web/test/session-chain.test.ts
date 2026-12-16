import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { collectedPlaces } from "../src/screens/local/group-sessions.ts";
import { conversationsOf, conversationWith, createChainReader, type MessagePage } from "../src/screens/local/session-chain.ts";
import { listSessions } from "../src/screens/local/session-list.ts";

// 中継が切り替えた会話を 1 本に組む決まりと、1 本にして前後へ読む読み出し

type SessionRow = ListRow<"local_sessions.list">;
type MessageRow = ListRow<"local_messages.list">;

const MACHINE = { machine_id: "pc", name: "pc", state: "online", paused: false, places: [] } as unknown as ListRow<"machines.list">;
const at = (minute: number): string => new Date(Date.UTC(2026, 0, 2, 0, minute)).toISOString();
const row = (id: string, minute: number, continues: string | null = null, over: Partial<SessionRow> = {}): SessionRow =>
  ({ machine_id: "pc", container_id: "ses_1", place: { kind: "container", name: null }, place_state: "running", session_id: id, agent_id: null, name: "app", title: id, role: "organizer", started_at: at(minute), last_chunk_at: at(minute), status: null, status_received_at: null, open_questions: [], state: null, continues, ...over }) as unknown as SessionRow;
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

  it("切り替わった後に前の会話を始め直したら、別の会話として出す", () => {
    expect(idsOf([row("a", 5), row("b", 1, "a")])).toEqual(["a", "b"]);
  });

  it("同じ会話から 2 つに分かれたら、後に始まった方を続きにし、どの会話も消さない", () => {
    expect(idsOf([row("a", 0), row("b", 1, "a"), row("c", 2, "a")])).toEqual(["b", "a>c"]);
  });

  it("前の会話が期限で消えても残りは 1 本のままで、消えた ID でも開ける", () => {
    const found = conversationWith(conversationsOf([row("b", 1, "a"), row("c", 2, "b")]), { ...at811, session_id: "a" });
    expect(found).toMatchObject({ row: { session_id: "c" }, expired: true });
  });

  it("一覧と集めている置き場では 1 行になり、まだ届いていないタイトルと状態の 1 行を前の会話から足す", () => {
    const status = { schema: 1, updated_at: at(0) } as unknown as SessionRow["status"];
    const sessions = [row("a", 0, null, { title: "請求の直し", status }), row("b", 1, "a", { title: null, last_chunk_at: null })];
    const listed = listSessions({ machines: [MACHINE], sessions, now: Date.parse(at(2)) });
    expect(listed).toMatchObject([{ name: "請求の直し", row: { session_id: "b", last_chunk_at: at(0), status } }]);
    expect(collectedPlaces(MACHINE, sessions).map((place) => place.sessions.length)).toEqual([1]);
  });
});

describe("1 本にして読む", () => {
  const message = (seq: number) => ({ seq }) as unknown as MessageRow;
  /** 会話ごとのチャンクの連番から、2 件ずつ返す */
  const readerOf = (world: Record<string, number[]>, opened: string) => {
    const reader = createChainReader(async (id, item): Promise<MessagePage> => {
      const all = world[id];
      if (all === undefined) return { kind: "notFound" };
      const cursor = item.cursor === undefined ? null : Number(item.cursor);
      const pool = all.filter((seq) => cursor === null || (item.direction === "older" ? seq < cursor : seq > cursor));
      const items = item.direction === "older" ? pool.slice(-2) : pool.slice(0, 2);
      return { kind: "ok", items: items.map(message), next: pool.length > items.length ? "more" : null };
    }, opened);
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
    expect(reader.readIds()).toEqual(["d", "b", "a"]);
  });

  it("開いている間に切り替わると、読み終えた所から続きの会話の頭へ進む", async () => {
    const world: Record<string, number[]> = { a: [10, 11] };
    const reader = readerOf(world, "a");
    expect(await reader.newer(11)).toMatchObject({ kind: "ok", items: [], next: null });
    world["b"] = [3, 4];
    reader.update(CHAIN.slice(0, 2));
    expect(reader.currentId()).toBe("b");
    const page = await reader.newer(11);
    expect(page).toMatchObject({ items: [{ continued: true }, { continued: true }], next: null });
    expect(seqsOf(page)[0]).toBeGreaterThan(11);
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
