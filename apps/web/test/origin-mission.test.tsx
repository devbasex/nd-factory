// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io } from "./support/screen-io.ts";

// 会話の見出しの「⋯」の「元のミッション」（#3764）。元のミッションの ID を本人にだけ返すことは、apps/api/test/modules/mission-local.test.ts で確かめる

type Row = Record<string, unknown>;
type HeadProps = Parameters<typeof LocalSessionHead>[0];

const [HERE, THERE] = ["mch_01935b4e-7c2a-7d10-8f3e-00000000e201", "mch_01935b4e-7c2a-7d10-8f3e-00000000e202"];
const [DEV, MISSION] = ["ses_01935b4e-7c2a-7d10-8f3e-00000000e410", "ses_01935b4e-7c2a-7d10-8f3e-00000000e411"];
const container = (session_id: string, over: Row = {}): Row => ({ machine_id: HERE, session_id, project_id: "prj_a", repository: "acme/web", branch: null, name: null, short_id: 12, state: "running", step: null, problem: null, unsaved: null, consultation: null, ...over });
const talk = (container_id: string, session_id: string, machine_id = HERE): Row => ({ machine_id, container_id, session_id, place: { name: "web" }, place_state: "running", agent_id: null, name: "acme", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, status: null, state: null, open_questions: [] });

/** 「⋯」を開いて、「元のミッション」のリンクの行き先を返す。無ければ null */
function originIn(opened: Row, others: readonly Row[] = [], talks: readonly Row[] = []): string | null {
  const { client } = clientOf({});
  const props = { client, io, machine: null, session: talk(DEV, "claude-1"), branch: null, state: "idle", ended: false, container: opened, control: null, noticesDocked: false, reload: () => {}, panelToggle: null, detailToggle: null, onScenarios: null } as unknown as HeadProps;
  const feed = { ...NO_FEED, kind: "ready", containers: [opened, ...others], rows: talks.map((row) => ({ row, earlier: [], expired: false })) } as unknown as SessionFeed;
  const { host } = render(
    <SessionFeedContext value={feed}>
      <LocalSessionHead {...props} />
    </SessionFeedContext>,
  );
  click(host.querySelector(".nd-head-menu .nd-menu-button"));
  // メニューが開いていることを確かめ、開かなかっただけのときに「出ない」と読まない
  expect(host.querySelectorAll(".nd-head-menu [data-menu-item]").length).toBeGreaterThan(0);
  return [...host.querySelectorAll(".nd-head-menu a")].find((link) => link.textContent === "元のミッション")?.getAttribute("href") ?? null;
}

afterEach(unmountAll);

describe("会話の見出しの「元のミッション」", () => {
  const started = container(DEV, { mission_session_id: MISSION });

  it("ミッションから始めたセッションでは、元のミッションの会話へのリンクが出る", () => {
    expect(originIn(started, [container(MISSION)], [talk(MISSION, "claude-2")])).toBe(`/m/${HERE}/c/${MISSION}/sessions/claude-2`);
  });

  it("元のミッションを別の PC へ移していれば、移した先の会話を開く", () => {
    const moved = [container(MISSION, { state: "moved", moved_to: THERE }), container(MISSION, { machine_id: THERE, moved_from: HERE })];
    expect(originIn(started, moved, [talk(MISSION, "claude-3", THERE)])).toBe(`/m/${THERE}/c/${MISSION}/sessions/claude-3`);
  });

  it("元のミッションのセッションが無くなっていれば、リンクが出ない", () => {
    expect(originIn(started)).toBeNull();
  });

  it("ミッションから始めていないセッションでは、ミッションのセッションがほかにあっても、リンクが出ない", () => {
    expect(originIn(container(DEV), [container(MISSION)], [talk(MISSION, "claude-2")])).toBeNull();
  });
});
