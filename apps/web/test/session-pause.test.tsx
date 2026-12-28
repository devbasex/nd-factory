// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { withAttention } from "../src/screens/frame/bell-items.ts";
import type { NamedSessionRow } from "../src/screens/local/group-sessions.ts";
import { controlBlock, useSessionControl } from "../src/screens/local/session-control.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { byMachine, type ListedSession, listSessions } from "../src/screens/local/session-list.ts";
import { STATE_BADGES } from "../src/screens/local/session-nav.tsx";
import { MARKS } from "../src/ui/status-badge.tsx";
import { click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// セッションの一時停止と再開（#3007。docs/nd-factory/session-pause.md の「フロント」）。マシンの進みは、行を差し替えて描き直して表す

type Row = Record<string, unknown>;
type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type HeadProps = Parameters<typeof LocalSessionHead>[0];

const AT = new Date(NOW).toISOString();
const IDS = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410" };
const machineOf = (over: Row = {}) => ({ machine_id: IDS.machine_id, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], ...over }) as unknown as MachineRow;
const containerOf = (over: Row = {}) =>
  ({ ...IDS, project_id: "prj_a", repository: "acme/web", branch: null, name: null, short_id: 12, state: "running", step: null, problem: null, unsaved: null, consultation: null, created_at: AT, updated_at: AT, ...over }) as unknown as ContainerRow;
const TALK = { machine_id: IDS.machine_id, container_id: IDS.session_id, place: { name: "web" }, place_state: "running", session_id: "claude-1", agent_id: null, name: "acme-web", role: "organizer", started_at: AT, last_chunk_at: AT, status: null, open_questions: [], state: { kind: "working", at: AT } };
const talkOf = (over: Row = {}) => ({ ...TALK, ...over }) as unknown as NamedSessionRow;

const listed = (container: Row, { machine = {}, talk = {}, running = false, now = NOW }: { machine?: Row; talk?: Row; running?: boolean; now?: number } = {}): readonly ListedSession[] =>
  listSessions({ machines: [machineOf(machine)], sessions: [talkOf(talk)], containers: [containerOf(container)], queueRunning: new Set(running ? [`${IDS.machine_id}/${IDS.session_id}`] : []), now });

function Head({ client, over, machine, running }: { client: RouteClient<"R17">; over: Row; machine: Row; running: boolean }) {
  const container = containerOf(over);
  const control = useSessionControl({ client, io, container, machine: machineOf(machine), teamId: "team_a", returnTo: "/", reload: () => {} });
  const rest = { session: talkOf(), branch: null, state: "paused", ended: false, reload: () => {}, panelToggle: null, detailToggle: null, onScenarios: null } as unknown as HeadProps;
  return (
    <SessionFeedContext value={{ ...NO_FEED, rows: listed(over, { running }) }}>
      <LocalSessionHead {...rest} client={client} io={io} machine={machineOf(machine)} container={container} control={control} noticesDocked={false} />
    </SessionFeedContext>
  );
}

function show(over: Row, { machine = {}, running = false }: { machine?: Row; running?: boolean } = {}) {
  const accepted = () => ({ ok: true, item: IDS });
  const { client, calls } = clientOf({ "session_containers.pause": accepted, "session_containers.unpause": accepted, "session_containers.resume": accepted });
  const head = (row: Row) => <Head client={client as unknown as RouteClient<"R17">} over={row} machine={machine} running={running} />;
  const { host, rerender } = render(head(over));
  const menu = host.querySelector(".nd-head-menu")!;
  return {
    become: (row: Row) => rerender(head(row)),
    openMenu: () => click(menu.querySelector(".nd-menu-button")),
    /** 「⋯」の「セッション」のまとまりの項目 */
    items: () => [...menu.querySelectorAll('[role="group"]')].filter((group) => group.querySelector(".nd-menu-heading")?.textContent === "セッション").flatMap((group) => [...group.querySelectorAll(".nd-menu-name")].map((name) => name.textContent)),
    menuItem: (kind: string) => menu.querySelector<HTMLElement>(`[data-control="${kind}"]`),
    /** 見出しの右に置いたボタン */
    button: (kind: string) => host.querySelector<HTMLElement>(`.nd-local-actions > .nd-control-buttons [data-control="${kind}"]`),
    textOf: (part: string) => host.querySelector(`[data-part="${part}"]`)?.textContent ?? null,
    dialog: () => host.querySelector("dialog"),
    sent: () => calls.filter(({ name }) => name.startsWith("session_containers.")).map(({ name, item }) => [name, item]),
  };
}

beforeEach(() => {
  // jsdom には無い、送る前に取る排他ロック
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
afterEach(unmountAll);

describe("「⋯」からの一時停止と再開", () => {
  it("一時停止は「セッション」のまとまりに説明を添えて並び、確かめずにすぐ送る。途中は「一時停止しています」と出す", async () => {
    const head = show({ pausable: true });
    head.openMenu();
    expect(head.items()).toEqual(["再起動", "一時停止", "停止", "強制モード"]);
    expect(document.getElementById(head.menuItem("pause")!.getAttribute("aria-describedby")!)!.textContent).toBe("すぐ止まります。長く止めるなら停止");
    click(head.menuItem("pause"));
    await settle();
    expect([head.dialog(), head.sent()]).toEqual([null, [["session_containers.pause", IDS]]]);
    head.become({ state: "pausing", updated_at: new Date(NOW + 1).toISOString() });
    expect(head.textOf("control-progress")).toContain("一時停止しています");
  });

  it("API が pausable を返さない、動いているセッションには、一時停止の項目を出さない", () => {
    const head = show({});
    head.openMenu();
    expect(head.items()).toEqual(["再起動", "停止", "強制モード"]);
  });

  it("一時停止中は再開と停止だけを並べ、「⋯」からも見出しの右からも、停止中からの再開でなく一時停止からの再開を確かめずに送る", async () => {
    const head = show({ state: "paused", paused_at: AT });
    head.openMenu();
    expect(head.items()).toEqual(["再開", "停止", "強制モード"]);
    expect(head.menuItem("give")).toBeNull();
    click(head.menuItem("unpause"));
    await settle();
    expect(head.button("resume")).toBeNull();
    click(head.button("unpause"));
    await settle();
    expect([head.dialog(), head.sent()]).toEqual([null, [["session_containers.unpause", IDS], ["session_containers.unpause", IDS]]]);
    head.become({ state: "unpausing", paused_at: AT, updated_at: new Date(NOW + 1).toISOString() });
    expect(head.textOf("control-progress")).toContain("再開しています");
    expect(head.button("unpause")).toBeNull();
  });

  it("停止中のセッションの再開は、一時停止からの再開にしない", () => {
    const head = show({ state: "stopped" });
    expect([head.button("resume") !== null, head.button("unpause")]).toEqual([true, null]);
  });

  it("再開に失敗して一時停止中に戻ったら、理由を出し、もう一度再開できる", () => {
    const head = show({ state: "paused", paused_at: AT, problem: { code: "unpause_failed", text: "" } });
    expect(head.textOf("control-problem")).toContain("一時停止から再開できませんでした");
    expect(head.button("unpause")).not.toBeNull();
  });

  it("PC がオフラインか、ディスクの空きを待つ間は、一時停止も再開も押せない", () => {
    const at = { online: true, teamId: null };
    expect((["pause", "unpause"] as const).map((kind) => controlBlock(kind, { ...at, machine: machineOf({ state: "offline" }) }))).toEqual(["local.start.block.offline", "local.start.block.offline"]);
    expect((["pause", "unpause"] as const).map((kind) => controlBlock(kind, { ...at, machine: machineOf({ containers: "storage_reserving" }) }))).toEqual(["local.start.block.storageReserving", "local.start.block.storageReserving"]);
    expect((["pause", "unpause"] as const).map((kind) => controlBlock(kind, { ...at, machine: machineOf() }))).toEqual([null, null]);
  });
});

describe("30 分を超えて止める場合の注意", () => {
  it.each([
    ["一時停止中で ndf run が流れていれば出す", "paused", true, true],
    ["一時停止中でも ndf run が流れていなければ出さない", "paused", false, false],
    ["動いている間は、ndf run が流れていても出さない", "running", true, false],
  ])("%s", (_name, state, running, expected) => {
    const head = show({ state, ...(state === "paused" ? { paused_at: AT } : {}) }, { running });
    expect(head.textOf("control-paused-run")?.includes("30 分を超えると") ?? false).toBe(expected);
    expect(head.textOf("control-paused")?.includes("再開すると、止めた所から続きます") ?? false).toBe(state === "paused");
  });
});

describe("一覧と見出しの状態", () => {
  const stateOf = (...given: Parameters<typeof listed>) => listed(...given)[0]!.state;

  it("会話の最後の状態にも、実行中の Issue にも、待っている承認にもよらず、一時停止中にする。凍らせている途中は、まだ動いている", () => {
    for (const kind of ["working", "waiting", "ended"]) expect(stateOf({ state: "paused" }, { talk: { state: { kind, at: AT } }, running: true })).toBe("paused");
    const asked = listed({ state: "paused" }, { talk: { state: { kind: "asking", at: AT }, open_questions: ["q_1"] } });
    const waiting = asked.map(({ key }) => ({ sessionKey: key })) as unknown as Parameters<typeof withAttention>[1];
    expect(withAttention(asked, waiting).map(({ state }) => state)).toEqual(["paused"]);
    expect([stateOf({ state: "pausing" }), stateOf({ state: "unpausing" })]).toEqual(["running", "paused"]);
  });

  it("停止中・失敗・状態の分からないものと、印も言葉も違う", () => {
    const faces = Object.values(STATE_BADGES).map(({ tone, labelKey }) => [MARKS[tone], labelKey] as const);
    const paused = STATE_BADGES.paused;
    expect(faces.filter(([mark]) => mark === MARKS[paused.tone])).toHaveLength(1);
    expect(faces.filter(([, key]) => key === paused.labelKey)).toHaveLength(1);
  });

  it("PC がつながっていれば、時間がたっても古い状態と言わず、途切れたら最後に確かめた時刻を添える", () => {
    const later = NOW + 60 * 60_000;
    expect(listed({ state: "paused" }, { now: later })[0]!.asOf).toBeNull();
    expect(listed({ state: "paused" }, { now: later, machine: { state: "offline" } })[0]!).toMatchObject({ state: "paused", asOf: AT });
  });

  it("起動中の数に数えず、停止中のまとまりにも入れない", () => {
    const [own] = byMachine([machineOf()], listed({ state: "paused" }));
    expect([own!.active, own!.live.length, own!.stopped.length]).toEqual([0, 1, 0]);
  });
});
