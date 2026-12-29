// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DetailTabContext } from "../src/screens/frame/detail-tab.ts";
import { RunDetailScreen } from "../src/screens/local/run-detail.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 実行の詳細のパネル（docs/nd-factory/detail/run-detail.md）の、枠の一覧から引く値とタブへの知らせ。
// 現状固定: #3385 で構造を変える前の出力を記録した。中身の出し方は queue-panel.test.tsx が見る

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a102";
const RECEIVED = "2026-01-02T23:30:00.000Z";
const RUN = "/?panel=run&repo=acme-app&issue=1";
const QUEUE = {
  status_version: "1",
  state: "running",
  concurrency: 2,
  running: null,
  items: [],
  runs: [{ repo: "acme-app", issue: 1, result: "running", step: "build", reason: null, pr: null, usd: null, started_at: "2026-01-02T22:00:00.000Z", updated_at: RECEIVED, steps: null }],
};
const container = (over: Row = {}): Row => ({ machine_id: MACHINE, session_id: SES, state: "running", project_id: WORK, repository: "acme/acme-app", ...over });
const talkRow = (over: Row = {}): Row => ({ machine_id: MACHINE, container_id: SES, session_id: "talk-1", agent_id: null, name: "acme-organizer", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", place: { name: "acme-app" }, place_state: "running", ...over });
const listed = (over: Row = {}) => ({ row: talkRow(over), earlier: [], isCurrent: true, name: "acme-organizer", nameIsStartedAt: false });

type Show = { at?: string; feed?: Row; queue?: Row[] | null; online?: boolean; containerId?: string };
async function open({ at = RUN, feed = {}, queue = [{ machine_id: MACHINE, session_id: SES, queue: QUEUE, received_at: RECEIVED }], online = true, containerId = SES }: Show = {}) {
  const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
  const { client } = clientOf({ "session_queues.list": () => (queue === null ? Promise.reject(new TypeError("offline")) : list(queue)), "approvals.list": () => list([]), "run_talk_messages.list": () => list([]) });
  const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
  const props = { client, io: { ...io, device: null, online: () => online }, frame: { projectTeams: new Map() }, params: { machineId: MACHINE, containerId, sessionId: "talk-1" } };
  const watchPast = vi.fn(() => () => {});
  const { host } = render(
    <SessionFeedContext value={{ ...NO_FEED, kind: "ready", containers: [container()], rows: [listed()], watchPast, ...feed } as never}>
      <DetailTabContext value={tab}>
        <RunDetailScreen {...(props as unknown as ComponentProps<typeof RunDetailScreen>)} />
      </DetailTabContext>
    </SessionFeedContext>,
    {},
    at,
  );
  const first = host.querySelector('[data-part="run-detail"]') === null;
  await settle();
  return { host, tab, watchPast, first, text: host.textContent, label: host.querySelector("aside")?.getAttribute("aria-label") };
}

afterEach(unmountAll);

describe("実行の詳細のパネル", () => {
  it("読めるまで中身を出さず、読めたら実行の題をパネルとタブに付け、セッションの名前とリポジトリの Issue へのリンクを出す", async () => {
    const { host, tab, first, label, watchPast } = await open();
    expect([first, label, tab.named.mock.calls, tab.gone.mock.calls]).toEqual([true, "実行の詳細: #1 タイトルを読めませんでした", [[null], ["#1 タイトルを読めませんでした"]], []]);
    expect(host.querySelector('[data-part="run-session"]')?.textContent).toBe("セッション: acme-organizer");
    expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toContain("https://github.com/acme/acme-app/issues/1");
    expect(watchPast).not.toHaveBeenCalled();
  });

  it.each([
    ["動いているコンテナ", { containers: [container()] }, false],
    ["止まったコンテナ", { containers: [container({ state: "stopped" })] }, true],
    ["キューの値を受けた後に再開を指示したコンテナ", { containers: [container({ resumed_at: "2026-01-02T23:40:00.000Z" })] }, true],
    ["一覧に無いコンテナの、動いている会話", { containers: [] }, false],
    ["一覧に無いコンテナの、止まった会話", { containers: [], rows: [listed({ place_state: "stopped" })] }, true],
    ["コンテナも会話も一覧に無い", { containers: [], rows: [] }, false],
  ])("%s では、実行を中断と出すかを決める", async (_name, feed, isHalted) => {
    const { text } = await open({ feed });
    expect([text?.includes("中断"), text?.includes("実行中")]).toEqual([isHalted, !isHalted]);
  });

  it("一時停止中は、値が止まったことを出す", async () => {
    expect((await open()).text).not.toContain("一時停止");
    expect((await open({ feed: { containers: [container({ state: "paused", paused_at: RECEIVED })] } })).text).toContain("一時停止");
  });

  it("会話が一覧に無ければ、止まった置き場の会話も読み、セッションの名前を出さない", async () => {
    const { host, watchPast } = await open({ feed: { rows: [] } });
    expect(watchPast).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-part="run-session"]')).toBeNull();
    // 一覧をまだ読めていない間は、読みに行かない
    expect((await open({ feed: { kind: "loading", rows: [] } })).watchPast).not.toHaveBeenCalled();
  });

  it("コンテナが一覧に無ければ、会話の作業場所のリポジトリで Issue へのリンクを出す", async () => {
    const { host } = await open({ feed: { containers: [], rows: [listed({ status: { workspace: { repository: "acme/acme-app" } } })] } });
    expect([...host.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toContain("https://github.com/acme/acme-app/issues/1");
  });

  it("キューに無い実行では、無いと出し、題を付けずにタブを外すよう知らせる", async () => {
    const { text, tab, label } = await open({ at: "/?panel=run&repo=acme-app&issue=404" });
    expect(text).toContain("このセッションにありません");
    expect([label, tab.named.mock.calls, tab.gone.mock.calls]).toEqual(["実行の詳細", [[null]], [[]]]);
  });

  it("フロントから始めたセッションでなければ、中身を出さず、タブも外さない", async () => {
    const { host, tab } = await open({ containerId: "dev-0" });
    expect([host.querySelector('[data-part="run-detail"]'), tab.gone.mock.calls]).toEqual([null, []]);
  });

  it("つながっていなければ、読めるのを待たずに無いと出し、タブは外さない", async () => {
    const { text, tab } = await open({ online: false, queue: null });
    expect(text).toContain("このセッションにありません");
    expect(tab.gone).not.toHaveBeenCalled();
  });

  it.each([
    ["実行の会話", "/?panel=talk&repo=acme-app&issue=1&talk=t-1", "実行の会話: #1 タイトルを読めませんでした"],
    ["計画の判断の会話", "/?panel=talk&talk=t-1", "実行の会話: 計画の判断の会話"],
  ])("%s を開くと、その題を付ける", async (_name, at, name) => {
    const { host, tab, label } = await open({ at });
    expect([host.querySelector("aside")?.getAttribute("data-panel"), label, tab.gone.mock.calls]).toEqual(["talk", name, []]);
    expect(tab.named).toHaveBeenLastCalledWith(name.replace("実行の会話: ", ""));
  });
});
