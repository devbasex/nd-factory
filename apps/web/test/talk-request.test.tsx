// @vitest-environment jsdom
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { type TalkRequest, TalkRequestContext, useDetailTalk } from "../src/screens/frame/talk-request.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { render, unmountAll } from "./support/render.tsx";

// 承認待ちの詳細から会話へ頼む口（docs/nd-factory/detail/panel-layout.md の「進捗と問い合わせのパネル」）

const MACHINE = "mch_1";
const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-000000002108";
const TALK = `/m/${MACHINE}/c/${SESSION}/sessions/organizer-1`;
const PLACE = { machine_id: MACHINE, container_id: SESSION, repository: "acme/api" };

type Case = { role?: string; container?: string | null; listed?: boolean; place?: typeof PLACE | null; framed?: boolean };

function open({ role = "organizer", container = "running", listed = true, place = PLACE, framed = true }: Case) {
  const row = { machine_id: MACHINE, container_id: SESSION, session_id: "organizer-1", role, agent_id: null, state: null };
  const feed = {
    ...NO_FEED,
    kind: "ready",
    machines: [{ machine_id: MACHINE, places: [] }],
    rows: listed ? [{ row }] : [],
    containers: container === null ? [] : [{ machine_id: MACHINE, session_id: SESSION, state: container }],
  } as unknown as SessionFeed;
  const sent: (TalkRequest | null)[] = [];
  let talk!: ReturnType<typeof useDetailTalk>;
  let url = "";
  function Probe() {
    talk = useDetailTalk(place as never);
    const { pathname, search } = useLocation();
    url = `${pathname}${search}`;
    return null;
  }
  render(
    <SessionFeedContext value={feed}>
      <TalkRequestContext value={framed ? [null, (next) => void sent.push(next)] : null}>
        <Probe />
      </TalkRequestContext>
    </SessionFeedContext>,
    {},
    "/approvals?item=approval%3Aa1",
  );
  return { talk, sent, url: () => url };
}

afterEach(unmountAll);

describe("承認待ちの詳細から会話へ頼む", () => {
  it("質問の下書きを会話へ渡して、会話の URL へ移る", () => {
    const { talk, sent, url } = open({});
    act(() => talk.ask!("質問です"));
    expect(sent).toEqual([{ path: TALK, draft: "質問です" }]);
    expect(url()).toBe(TALK);
  });

  it("ファイルの名前は、会話のエディターのパネルで開く", () => {
    const { talk, sent, url } = open({});
    const file = { path: "src/env.ts", line: 10, issue: null };
    act(() => talk.openFile!(file));
    expect(sent).toEqual([{ path: TALK, file }]);
    expect(url()).toBe(`${TALK}?panel=editor`);
  });

  it.each<[string, Case, { ask: boolean; openFile: boolean }]>([
    ["止まったセッション", { container: "stopped" }, { ask: false, openFile: true }],
    ["読むだけの会話", { role: "conductor" }, { ask: false, openFile: true }],
    ["残っていない会話", { listed: false }, { ask: false, openFile: false }],
    ["置き場の無い依頼", { place: null }, { ask: false, openFile: false }],
    ["会話の部品が資料を描く幅", { framed: false }, { ask: false, openFile: false }],
  ])("%s では、できないことの口を出さない", (_name, over, expected) => {
    const { ask, openFile } = open(over).talk;
    expect({ ask: ask !== null, openFile: openFile !== null }).toEqual(expected);
  });
});
