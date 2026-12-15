// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { NO_FEED, type SessionFeed } from "../src/screens/local/session-feed.ts";
import { listSessions } from "../src/screens/local/session-list.ts";
import { SessionNav } from "../src/screens/local/session-nav.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";

// 受信のたびに、変わっていない行を描き直さない（#740）。描いた回数が仕様なので、行の中の部品を数える
const drawn = vi.hoisted(() => [] as string[]);
vi.mock("../src/ui/status-badge.tsx", () => ({
  StatusBadge: ({ labelKey }: { labelKey: string }) => {
    drawn.push(labelKey);
    return null;
  },
}));

afterEach(unmountAll);

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const session = (session_id: string, kind: string, minutes: number) => ({
  machine_id: MACHINE, container_id: "host", place: { kind: "host", name: null }, place_state: "online", session_id, agent_id: null, name: session_id, title: null,
  role: "organizer", started_at: new Date(NOW).toISOString(), last_chunk_at: new Date(NOW - minutes * 60_000).toISOString(), status: null, open_questions: [], state: { kind, at: new Date(NOW).toISOString() },
});

// 受信のたびに、どの値も新しく作る
function feedOf(second: string, heartbeat: number): SessionFeed {
  const machines = [{ machine_id: MACHINE, name: "acme-pc", state: "online", last_heartbeat_at: new Date(NOW + heartbeat).toISOString(), places: [] }] as never;
  const rows = listSessions({ machines, sessions: [session("first", "working", 1), session("second", second, 2)] as never, now: NOW });
  return { ...NO_FEED, kind: "ready", machines, rows };
}

const navOf = (feed: SessionFeed) => <SessionNav feed={feed} teamId={null} onAllTeams={() => {}} mode="machine" onMode={() => {}} owned={[]} account={null} />;

it("中身の変わらない受信ではどの行も描き直さず、状態の変わった行だけを描き直す", () => {
  const { rerender } = render(navOf(feedOf("working", 0)));
  expect(drawn).toHaveLength(2);
  drawn.length = 0;
  rerender(navOf(feedOf("working", 5000)));
  expect(drawn).toEqual([]);
  rerender(navOf(feedOf("waiting", 10_000)));
  expect(drawn).toEqual(["local.list.state.idle"]);
});
