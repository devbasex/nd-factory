import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { conversationsOf } from "../src/screens/local/session-chain.ts";
import { listSessions } from "../src/screens/local/session-list.ts";
import { currentPlaceIn, isMovedAway, joinMoved } from "../src/screens/local/session-move-chain.ts";

// 別の PC で再開したセッションを 1 つに見せる決まり（#2293。local-conversation.md の「続きの会話」）。フロントの操作は e2e（session-move.spec.ts）で確かめる

type ContainerRow = ListRow<"session_containers.list">;
type SessionRow = ListRow<"local_sessions.list">;

const SES = "ses_1";
const container = (machine_id: string, over: Record<string, unknown> = {}) => ({ machine_id, session_id: SES, state: "running", ...over }) as unknown as ContainerRow;
const at = (minute: number): string => new Date(Date.UTC(2026, 0, 2, 0, minute)).toISOString();
const talk = (machine_id: string, session_id: string, minute: number, over: Record<string, unknown> = {}) =>
  ({ machine_id, container_id: SES, place: { name: null }, place_state: "running", session_id, agent_id: null, name: "app", role: "organizer", started_at: at(minute), last_chunk_at: at(minute), status: null, status_received_at: null, open_questions: [], state: null, continues: null, ...over }) as unknown as SessionRow;
const place = (machine_id: string, session_id: string) => ({ machine_id, container_id: SES, session_id });
const joinedIds = (rows: readonly SessionRow[], containers: readonly ContainerRow[]) => joinMoved(conversationsOf(rows), containers).map(({ row, earlier }) => [...earlier, row].map((one) => `${one.machine_id}:${one.session_id}`).join(">"));
const MOVED = [container("a", { state: "moved", moved_to: "b" }), container("b", { moved_from: "a" })];

describe("元の PC の会話とつなぐ", () => {
  it("同じ ID の会話を、元の PC の時計が進んでいても元の PC・移した先の順につなぐ", () => {
    expect(joinedIds([talk("b", "x", 1), talk("a", "x", 5)], MOVED)).toEqual(["a:x>b:x"]);
  });

  it("中継が切り替えた会話も、前後ともつながる", () => {
    expect(joinedIds([talk("a", "x", 0), talk("a", "y", 1, { continues: "x" }), talk("b", "y", 2, { continues: "x" }), talk("b", "z", 3, { continues: "y" })], MOVED)).toEqual(["a:x>a:y>b:y>b:z"]);
  });

  it("移した先が続きの会話から始まっていても、その前の会話につなぐ", () => {
    expect(joinedIds([talk("a", "x", 0), talk("b", "y", 1, { continues: "x" })], MOVED)).toEqual(["a:x>b:y"]);
  });

  it("2 回移したら、順にたどってつなぐ", () => {
    const twice = [container("a", { state: "moved", moved_to: "b" }), container("b", { state: "moved", moved_to: "c", moved_from: "a" }), container("c", { moved_from: "b" })];
    expect(joinedIds([talk("c", "x", 2), talk("a", "x", 0), talk("b", "x", 1)], twice)).toEqual(["a:x>b:x>c:x"]);
  });

  it("元の PC へ戻して互いを指していても、止まらずに 1 本にする", () => {
    const back = [container("a", { moved_from: "b" }), container("b", { state: "moved", moved_to: "a", moved_from: "a" })];
    expect(joinedIds([talk("a", "x", 2), talk("b", "x", 1)], back)).toEqual(["b:x>a:x"]);
  });

  it("移していないセッションと、つながりの無い会話はそのままにする", () => {
    expect(joinedIds([talk("a", "x", 0), talk("b", "x", 1)], [container("a"), container("b")])).toEqual(["a:x", "b:x"]);
    expect(joinedIds([talk("a", "x", 0), talk("b", "other", 1)], MOVED)).toEqual(["a:x", "b:other"]);
  });
});

describe("今のセッションの行", () => {
  it.each<[string, ContainerRow[], string[]]>([
    ["移した後は、移した先だけ", MOVED, ["b"]],
    ["元の PC の分を削除している間も、移した先だけ", [container("a", { state: "deleting", moved_to: "b" }), container("b", { moved_from: "a" })], ["b"]],
    ["移す準備の間は、元の PC だけ", [container("a", { state: "stopped", moving_to: "b" }), container("b", { state: "resuming", moved_from: "a" })], ["a"]],
    ["取りやめた後は、元の PC だけ", [container("a", { state: "stopped" }), container("b", { state: "moved", moved_to: "a" })], ["a"]],
    ["移していなければ、どれも残る", [container("a"), container("b", { session_id: "ses_2" })], ["a", "b"]],
  ])("%s", (_name, rows, expected) => {
    expect(rows.filter((row) => !isMovedAway(row, rows)).map((row) => row.machine_id)).toEqual(expected);
  });
});

describe("元の PC の URL の会話の、今の場所", () => {
  const machines = ["a", "b"].map((id) => ({ machine_id: id, name: id, state: "online", paused: false, places: [] })) as unknown as ListRow<"machines.list">[];
  const feedOf = (sessions: SessionRow[], containers: ContainerRow[], followsMoves = true) => ({
    rows: listSessions({ machines, sessions, containers, followsMoves, now: Date.parse(at(9)) }).filter((row) => !followsMoves || row.container === null || !isMovedAway(row.container, containers)),
    containers,
    followsMoves,
  });

  it("元の PC の会話の行をまだ読めていなくても、移した先の今の会話を返す", () => {
    expect(currentPlaceIn(feedOf([talk("b", "x", 1)], MOVED), place("a", "x"))).toEqual(place("b", "x"));
  });

  it("元の PC の登録を解除した後も、移した先の会話を返す", () => {
    expect(currentPlaceIn(feedOf([talk("b", "x", 1)], [MOVED[1]!]), place("a", "x"))).toEqual(place("b", "x"));
  });

  it("移した先に会話がまだ無い間と、フィーチャートグルが Off の間は、元の PC のままにする", () => {
    expect(currentPlaceIn(feedOf([talk("a", "x", 0)], MOVED), place("a", "x"))).toEqual(place("a", "x"));
    expect(currentPlaceIn(feedOf([talk("a", "x", 0), talk("b", "x", 1)], MOVED, false), place("a", "x"))).toEqual(place("a", "x"));
  });
});
