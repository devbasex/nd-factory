// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { containersWithoutSession, listSessions } from "../src/screens/local/session-list.ts";
import { SessionMarksContext, useSessionMarks } from "../src/screens/local/session-marks.ts";
import { SessionNav } from "../src/screens/local/session-nav.tsx";
import { PastSessionsScreen } from "../src/screens/local/past-sessions.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// サイドバーに残す停止中のセッションと、過去のセッション（R25）のページ（#991）

type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;
type Row = Record<string, unknown>;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
const sesOf = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e40${n}`;
const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };

const talk = (id: string, container_id: string, days: number, over: Row = {}) =>
  ({ machine_id: MACHINE, container_id, place: { name: "web" }, place_state: "stopped", session_id: id, agent_id: null, name: id, role: "organizer", started_at: daysAgo(days), last_chunk_at: daysAgo(days), status: null, open_questions: [], state: { kind: "ended", at: daysAgo(days) }, ...over }) as unknown as SessionRow;
const held = (n: number, days: number, over: Row = {}) =>
  ({ machine_id: MACHINE, session_id: sesOf(n), project_id: "prj_a", repository: "acme/web", branch: null, name: null, state: "stopped", step: null, problem: null, unsaved: null, created_at: daysAgo(days), updated_at: daysAgo(days), ...over }) as unknown as ContainerRow;

// 再開できるもの（新しい・古い・古いが未保存の変更がある）と、再開できないもの（削除したセッション・開発コンテナ）
const SESSIONS = [talk("recent", sesOf(1), 1), talk("old", sesOf(2), 20), talk("dirty", sesOf(3), 20), talk("gone", sesOf(4), 1), talk("devc", "dev-1-a1b2c3", 1)];
const CONTAINERS = [held(1, 1), held(2, 20), held(3, 20, { unsaved: UNSAVED })];

const machineOf = (machine_id: string, name: string, state: string) => ({ machine_id, name, state, paused: false, places: [], runtime_outdated: false, containers: "ready" });

function feedOf(sessions: SessionRow[] = SESSIONS, containers: ContainerRow[] = CONTAINERS, state = "online", others: Row[] = []): SessionFeed {
  const machines = [machineOf(MACHINE, "acme-pc", state), ...others] as never;
  return { ...NO_FEED, kind: "ready", machines, containers, rows: listSessions({ machines, sessions, containers, now: NOW }), withoutSession: containersWithoutSession({ machines, sessions, containers }) };
}

const ioOf = (device: ScreenDevice | null): ScreenIo =>
  ({
    online: () => true,
    readTime: async () => null,
    device,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  }) as unknown as ScreenIo;

// 端末に残す値だけを持つ端末のデータ
function fakeDevice(): ScreenDevice {
  let kept: unknown = null;
  return {
    readSnapshot: async () => (kept === null ? { kind: "none" } : { kind: "value", value: kept, receivedAt: NOW, generation: 0 }),
    remember: async (_kind: string, value: unknown) => void (kept = value),
  } as unknown as ScreenDevice;
}

function clientOf(refuse: (id: string) => boolean = () => false) {
  const deleted: Row[] = [];
  const client = {
    call: async (name: string, items: Row[]) => {
      const results = items.map((item) => {
        if (name !== "session_containers.delete") return { ok: true, items: [], next_cursor: null };
        deleted.push(item);
        return refuse(String(item["session_id"])) ? { ok: false, status: 404, reason: "not_found" } : { ok: true, item: { session_id: item["session_id"], state: "deleting" } };
      });
      return { kind: "response", status: 200, result: { ok: true, results }, retryAfter: null, date: null, owner: SESSION };
    },
  };
  return { client: client as unknown as RouteClient<"R25">, deleted };
}

function Screens({ feed, device, client }: { feed: SessionFeed; device: ScreenDevice | null; client: RouteClient<"R25"> }) {
  const marks = useSessionMarks(device);
  return (
    <SessionFeedContext value={feed}>
      <SessionMarksContext value={marks}>
        <aside>
          <SessionNav feed={feed} teamId={null} onAllTeams={() => {}} mode="state" onMode={() => {}} owned={[]} />
        </aside>
        <main>
          <PastSessionsScreen client={client} io={IO} teamId={null} />
        </main>
      </SessionMarksContext>
    </SessionFeedContext>
  );
}
// 書き込みの口は io が変わると作り直されるので、描くたびに作らない
const IO = ioOf(null);

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
async function show({ feed = feedOf(), device = null, refuse }: { feed?: SessionFeed; device?: ScreenDevice | null; refuse?: (id: string) => boolean } = {}) {
  const { client, deleted } = clientOf(refuse);
  const { host, rerender } = render(<Screens feed={feed} device={device} client={client} />);
  await settle();
  const side = host.querySelector("aside")!;
  const main = host.querySelector("main")!;
  return { side, main, deleted, update: (next: SessionFeed) => rerender(<Screens feed={next} device={device} client={client} />) };
}
// 指示をすべて送り終えるまで進める
async function sentFrom(main: Element): Promise<void> {
  for (let i = 0; i < 50 && main.querySelector('[data-part="past-result"]') === null; i++) await settle();
}
const idsIn = (scope: Element) => [...scope.querySelectorAll("[data-local-session]")].map((row) => row.getAttribute("data-local-session"));
const rowOf = (scope: Element, id: string) => scope.querySelector<HTMLElement>(`[data-local-session="${id}"]`)!;
const menu = (scope: Element, id: string, action: string) => {
  click(rowOf(scope, id).querySelector(".nd-menu-button"));
  click(buttonNamed(rowOf(scope, id), action));
};
const boxOf = (scope: Element, id: string) => rowOf(scope, id).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const filterBy = (main: Element, value: string) => {
  const select = main.querySelector("select")!;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (_n: string, a: unknown, b?: unknown) => (typeof a === "function" ? a : (b as (l: unknown) => unknown))({}) } });
});
afterEach(unmountAll);

describe("サイドバーに残す停止中のセッション", () => {
  it("再開できて最近使ったものと、古くても未保存の変更があるものだけを出し、印を付ける。ほかは過去のセッションに並ぶ", async () => {
    const { side, main } = await show();
    expect(idsIn(side)).toEqual(["recent", "dirty"]);
    expect(side.querySelector('[data-group="stopped"] summary')!.textContent).toBe("停止中 2 件 ・ 未保存の変更あり 1 件");
    expect(rowOf(side, "dirty").querySelector('[data-part="unsaved"]')!.textContent).toBe("未保存の変更があります");
    const entry = side.querySelector('[data-part="past-sessions"]')!;
    expect([entry.textContent, entry.getAttribute("href")]).toEqual(["過去のセッション（3 件）", "/sessions"]);
    expect(idsIn(main).sort()).toEqual(["dirty", "old", "recent"]);
  });

  it("7 日を過ぎたら外れ、動いているものは古くても出す", async () => {
    const at = (days: number, state: string) => feedOf([talk("one", sesOf(1), days)], [held(1, days, { state })]);
    const { side, update } = await show({ feed: at(7, "stopped") });
    expect(idsIn(side)).toEqual(["one"]);
    update(at(7.1, "stopped"));
    expect(idsIn(side)).toEqual([]);
    update(at(20, "running"));
    expect(idsIn(side)).toEqual(["one"]);
  });

  it("会話が古くても、最近止めたか再開に失敗したものは出し、削除の途中になっただけのものは出さない", async () => {
    const at = (state: string) => feedOf([talk("one", sesOf(1), 20)], [held(1, 0, { state })]);
    const { side, update } = await show({ feed: at("failed") });
    expect(idsIn(side)).toEqual(["one"]);
    update(at("deleting"));
    expect(idsIn(side)).toEqual([]);
  });

  it("過去のセッションから固定すると先頭に残り、開き直しても残る。解除すると外れる", async () => {
    const device = fakeDevice();
    const first = await show({ device });
    menu(first.main, "old", "サイドバーに固定");
    expect(idsIn(first.side)).toEqual(["old", "recent", "dirty"]);
    expect(rowOf(first.side, "old").querySelector('[data-part="pinned"]')!.textContent).toBe("固定");
    unmountAll();
    const again = await show({ device });
    expect(idsIn(again.side)).toEqual(["old", "recent", "dirty"]);
    menu(again.side, "old", "固定を解除");
    expect(idsIn(again.side)).toEqual(["recent", "dirty"]);
  });

  it("手で外すと過去のセッションにだけ残り、また使うと戻る。未保存の変更があるものは外せない", async () => {
    const { side, main, update } = await show();
    menu(side, "recent", "サイドバーに表示しない");
    expect(idsIn(side)).toEqual(["dirty"]);
    expect(idsIn(main)).toContain("recent");
    click(rowOf(side, "dirty").querySelector(".nd-menu-button"));
    expect(buttonNamed(rowOf(side, "dirty"), "サイドバーに表示しない")).toBeUndefined();
    update(feedOf([talk("recent", sesOf(1), 0.5)], [held(1, 0.5)]));
    expect(idsIn(side)).toEqual(["recent"]);
  });
});

describe("過去のセッション", () => {
  it("コンテナが残る停止中のセッションだけを 1 コンテナ 1 行で並べ、どの行の選ぶ欄も押せる", async () => {
    // 同じコンテナの前の会話・コンテナの無い会話の記録・開発コンテナの会話・削除の途中・動いているものは並べない（#1104）
    const sessions = [...SESSIONS, talk("before", sesOf(1), 3), talk("leaving", sesOf(5), 1), talk("live", sesOf(6), 1, { state: { kind: "waiting", at: daysAgo(1) } })];
    const containers = [...CONTAINERS, held(5, 1, { state: "deleting" }), held(6, 1, { state: "running" })];
    const { main } = await show({ feed: feedOf(sessions, containers) });
    expect(idsIn(main).sort()).toEqual(["dirty", "old", "recent"]);
    expect(["recent", "old", "dirty"].map((id) => boxOf(main, id).disabled)).toEqual([false, false, false]);
    expect(main.querySelector('[data-part="past-unreachable"]')).toBeNull();
  });

  it("つながっていない PC のコンテナは行にせず、PC ごとに件数を 1 行で出す", async () => {
    const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
    const away = { ...held(7, 2), machine_id: OTHER } as ContainerRow;
    const sessions = [...SESSIONS, { ...talk("far", sesOf(7), 2), machine_id: OTHER } as SessionRow];
    const at = (state: string) => feedOf(sessions, [...CONTAINERS, away], state, [machineOf(OTHER, "beta-pc", "offline")]);
    const unreachable = (main: Element) => [...main.querySelectorAll('[data-part="past-unreachable"]')].map((line) => line.textContent);
    const { side, main, update } = await show({ feed: at("online") });
    expect(idsIn(main).sort()).toEqual(["dirty", "old", "recent"]);
    expect(unreachable(main)).toEqual(["PC beta-pc に接続できません（1 件）。接続できると、ここに表示して削除できます。"]);
    expect(side.querySelector('[data-part="past-sessions"]')!.textContent).toBe("過去のセッション（4 件）");
    update(at("offline"));
    expect(idsIn(main)).toEqual([]);
    expect(unreachable(main)).toEqual(["PC acme-pc に接続できません（3 件）。接続できると、ここに表示して削除できます。", "PC beta-pc に接続できません（1 件）。接続できると、ここに表示して削除できます。"]);
  });

  it("検索と絞り込みで探せ、分け方ごとの件数を出す。行は会話の URL を開く", async () => {
    const { main } = await show();
    expect([...main.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["すべて（3 件）", "未保存の変更があるもの（1 件）"]);
    filterBy(main, "unsaved");
    expect(idsIn(main)).toEqual(["dirty"]);
    expect(rowOf(main, "dirty").querySelector("a")!.getAttribute("href")).toBe(`/m/${MACHINE}/c/${sesOf(3)}/sessions/dirty`);
    filterBy(main, "all");
    typeInto(main.querySelector('input[type="search"]'), "ACME-PC old");
    expect(idsIn(main)).toEqual(["old"]);
    typeInto(main.querySelector('input[type="search"]'), "無い名前");
    expect(main.querySelector('p[role="status"]')!.textContent).toBe("当てはまるセッションがありません");
  });

  it("複数を選び、未保存の変更がある件数と数を確かめてから、見せた数を添えて削除する", async () => {
    const { main, deleted } = await show();
    click(main.querySelector(".nd-past-all input"));
    click(boxOf(main, "recent"));
    click(buttonNamed(main, "選んだセッションを削除（2 件）"));
    const dialog = main.querySelector<HTMLElement>("dialog")!;
    expect(dialog.textContent).toContain("2 件のセッションを削除しますか");
    expect(dialog.querySelector('[data-part="confirm-unsaved"]')!.textContent).toBe("未保存の変更がある 1 件も削除します。次の変更は失われます。dirty: 保存していない変更 2 件 ・ push していないコミット 1 件 ・ stash 0 件");
    expect(deleted).toEqual([]);
    click(buttonNamed(dialog, "変更も含めて削除する"));
    await sentFrom(main);
    expect(deleted).toEqual([{ machine_id: MACHINE, session_id: sesOf(2) }, { machine_id: MACHINE, session_id: sesOf(3), confirmed: UNSAVED }]);
    expect(main.querySelector('[data-part="past-result"]')!.textContent).toContain("2 件の削除を指示しました");
  });

  it("1 件が断られてもほかを送り、断られたものは選んだままにして件数を出す", async () => {
    const { main, deleted } = await show({ refuse: (id) => id === sesOf(1) });
    for (const id of ["recent", "old"]) click(boxOf(main, id));
    click(buttonNamed(main, "選んだセッションを削除（2 件）"));
    click(buttonNamed(main.querySelector("dialog")!, "削除する"));
    await sentFrom(main);
    expect(deleted.map((item) => item["session_id"])).toEqual([sesOf(1), sesOf(2)]);
    expect(main.querySelector('[data-part="past-result"]')!.textContent).toContain("1 件は指示できませんでした");
    expect(["recent", "old"].map((id) => boxOf(main, id).checked)).toEqual([true, false]);
  });

  it("別の PC から移してきたセッションを削除したら、元の PC に分が残っていることを結果に添える（#2388）", async () => {
    const OFFICE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
    const left = held(2, 20, { machine_id: OFFICE, state: "moved", moved_to: MACHINE, carry_settled: true });
    const { main, deleted } = await show({ feed: { ...feedOf(SESSIONS, [held(2, 20, { moved_from: OFFICE }), left], "online", [machineOf(OFFICE, "会社の MacBook", "online")]), followsMoves: true } });
    click(boxOf(main, "old"));
    click(buttonNamed(main, "選んだセッションを削除（1 件）"));
    click(buttonNamed(main.querySelector("dialog")!, "削除する"));
    await sentFrom(main);
    expect(deleted).toEqual([{ machine_id: MACHINE, session_id: sesOf(2) }]);
    expect(main.querySelector('[data-part="move-left-kept"]')!.textContent).toContain("元の PC（会社の MacBook）に残っている分は削除していません");
  });

  it("絞り込みで隠れたものは、選んであっても削除に数えない", async () => {
    const { main } = await show();
    for (const id of ["recent", "old"]) click(boxOf(main, id));
    typeInto(main.querySelector('input[type="search"]'), "old");
    expect(buttonNamed(main, "選んだセッションを削除（1 件）")).toBeDefined();
  });
});
