// @vitest-environment jsdom
import { act, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { type PanelDock, PanelDockContext } from "../src/screens/frame/panel-dock.ts";
import { TeamSwitch } from "../src/screens/frame/team-switch.tsx";
import { NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { useForgetRemovedMachines } from "../src/screens/local/session-cache.ts";
import { NO_FEED, useSessionFeed } from "../src/screens/local/session-feed.ts";
import { listSessions, teamChoices } from "../src/screens/local/session-list.ts";
import { type SessionMarks, SessionMarksContext } from "../src/screens/local/session-marks.ts";
import { type ListMode, SessionNav, SessionRow } from "../src/screens/local/session-nav.tsx";
import { stopOf } from "./support/machine-stop.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 枠の左の列のセッションの一覧と、チームの切り替え（docs/nd-factory/detail/local-conversation.md の「セッションの一覧」）

type Row = Record<string, unknown>;
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";

const reply = (first: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [first] as never }, retryAfter: null, date: null, owner: SESSION });
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

const io = (device: ScreenDevice | null = null): ScreenIo =>
  ({
    online: () => true,
    readTime: async () => null,
    device,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  }) as unknown as ScreenIo;

const machineRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  name: "acme-pc",
  state: "online",
  dev_container_input: true,
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  key_storage: "secure_enclave",
  collector_state: "running",
  suspended_reason: null,
  runtime_version: "0.1.0",
  clock_skew_seconds: 0,
  response_unverified_at: null,
  paused: false,
  runtime_outdated: false,
  cloud_tokens: true,
  handoff: true,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  places: [],
  ...over,
});

const sessionRow = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  container_id: "dev-0",
  place: { name: "dev-0" },
  place_state: "running",
  session_id: "organizer-1",
  agent_id: null,
  parent_file_id: null,
  tool_use_id: null,
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: "2026-01-02T23:00:00.000Z",
  status: null,
  status_received_at: null,
  open_questions: [],
  ...over,
});

const inContainer = (id: string, name: string, over: Row = {}): Row =>
  sessionRow({ container_id: id, place: { name }, place_state: "running", ...over });

function clientOf(machines: Row[], sessions: Row[], repositories: Row[], containers: Row[] = [], queues: Row[] = []) {
  const client = {
    call: async (name: string) => {
      if (name === "machines.list") return reply(list(machines));
      if (name === "local_sessions.list") return reply(list(sessions));
      if (name === "repositories.list") return reply(list(repositories));
      if (name === "session_containers.list") return reply(list(containers));
      if (name === "session_queues.list") return reply(list(queues));
      return reply(list([]));
    },
  };
  return { client };
}

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      check();
      return;
    } catch {
      // まだ終わっていない
    }
  }
  check();
}

// フロントから始めたセッションのコンテナ（F30）
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const heldContainer = (over: Row = {}): Row => ({ machine_id: MACHINE, session_id: SES, project_id: "prj_a", repository: "acme/web", branch: null, state: "stopped", step: null, problem: null, unsaved: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", ...over });

// Ready と同じく、読み出しと一覧を 1 つずつ置く
function Probe({ client, device, teams, projects, writer }: { client: unknown; device: ScreenDevice | null; teams: Team[]; projects: Project[]; writer: boolean }) {
  const [source] = useState(() => ({ client: client as RouteClient<"R2">, io: io(device), online: true, teams: teams as never, projects: projects as never }));
  const feed = useSessionFeed(source);
  const [mode, setMode] = useState<ListMode>("state");
  const [teamId, setTeam] = useState<string | null>(null);
  return (
    <NewSessionWriterContext value={writer ? source : null}>
      <TeamSwitch teams={feed.teams === null ? null : teamChoices(feed.teams, feed.rows)} selected={teamId} onSelect={setTeam} owned={[]} createTeam={null} />
      <SessionNav feed={feed} teamId={teamId} onAllTeams={() => setTeam(null)} mode={mode} onMode={setMode} owned={[]} />
    </NewSessionWriterContext>
  );
}

type Team = { team_id: string; name: string };
type Project = { project_id: string; team_id: string };
type Given = { machines?: Row[]; sessions?: Row[]; device?: ScreenDevice | null; teams?: Team[]; projects?: Project[]; repositories?: Row[]; containers?: Row[]; queues?: Row[]; writer?: boolean };

function show({ machines = [machineRow()], sessions = [], device = null, teams = [], projects = [], repositories = [], containers = [], queues = [], writer = false }: Given, wrap: (page: ReactNode) => ReactNode = (page) => page, at?: string) {
  const { client } = clientOf(machines, sessions, repositories, containers, queues);
  return render(wrap(<Probe client={client} device={device} teams={teams} projects={projects} writer={writer} />), {}, at);
}

const rowLinks = (host: HTMLElement) => [...host.querySelectorAll<HTMLAnchorElement>("[data-local-session] a")];
const idsIn = (scope: Element) => [...scope.querySelectorAll("[data-local-session]")].map((row) => row.getAttribute("data-local-session"));
const groups = (host: HTMLElement) => [...host.querySelectorAll("[data-group]")].map((group) => [group.getAttribute("data-group"), idsIn(group)]);
const AT = new Date(NOW).toISOString();
// 標準の質問を待つ会話は、開いている質問を持つ（開いている質問の無い asking は要対応にしない。#1343）
const inState = (kind: string, over: Row = {}) => sessionRow({ session_id: kind, state: { kind, at: AT }, ...(kind === "asking" ? { open_questions: ["q_1"] } : {}), ...over });
const ofRepository = (repository: string) => ({ status: { schema: 1, workspace: { repository, branch: "run/7" } } });

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(unmountAll);

describe("プロジェクトの一覧を読み終えたか（#2391）", () => {
  const TEAMS = [{ team_id: "team_a", name: "acme" }];
  it.each([
    ["まだ届いていなければ、読んでいる途中", { teams: TEAMS, projects: null }, "reading"],
    ["チームだけがまだでも、読んでいる途中", { teams: null, projects: [] }, "reading"],
    ["読めなければ、読めなかった", { teams: TEAMS, projects: null, failed: true }, "failed"],
    ["つながらなければ、読めなかった", { teams: null, projects: null, online: false }, "failed"],
    ["両方が届けば、0 件でも読み終えた", { teams: TEAMS, projects: [] }, "read"],
  ])("%s", async (_name, given, expected) => {
    const source = { client: clientOf([], [], []).client as unknown as RouteClient<"R2">, io: io(), online: true, ...given };
    function Shown() {
      return <output>{useSessionFeed(source as never).projectsRead}</output>;
    }
    const { host } = render(<Shown />);
    await act(async () => {});
    expect(host.querySelector("output")?.textContent).toBe(expected);
  });
});

describe("休ませた PC（#1924）", () => {
  const OTHER_SES = SES.replace("e401", "e402");
  const sessions = [SES, OTHER_SES].map((id) => inContainer(id, "web", { session_id: `claude-${id.slice(-3)}` }));
  const containers = [heldContainer(), heldContainer({ session_id: OTHER_SES })];
  const states = (host: HTMLElement) => [...host.querySelectorAll("[data-local-session]")].map((row) => [row.getAttribute("data-local-session"), row.querySelector('[data-part="container-state"]')?.textContent ?? null]).sort();

  it("休ませる操作で止めたセッションの行だけに「休止中」を出し、PC 別の一覧に知らせと「戻す」を出す", async () => {
    const { host } = show({ machines: [machineRow({ state: "offline", stop: stopOf() })], sessions, containers, writer: true });
    await until(() => expect(states(host)).toEqual([["claude-401", "休止中"], ["claude-402", null]]));
    click(buttonNamed(host, "PC 別"));
    await until(() => expect(host.querySelector('[data-notice="rest"]')).not.toBeNull());
    expect(host.querySelector('[data-notice="rest"]')!.textContent).toMatch(/^休止中（.+ から）/u);
    expect(buttonNamed(host, "戻す")).toBeDefined();
    expect(host.querySelector('[data-notice="offline"]')).toBeNull();
    expect(host.querySelector(".nd-machine-dot")!.getAttribute("data-state")).toBe("rested");
  });

  it("止めていない PC では、休止中を出さず、オフラインの知らせを出す", async () => {
    const { host } = show({ machines: [machineRow({ state: "offline" })], sessions, containers, writer: true });
    await until(() => expect(states(host)).toEqual([["claude-401", null], ["claude-402", null]]));
    click(buttonNamed(host, "PC 別"));
    await until(() => expect(host.querySelector('[data-notice="offline"]')).not.toBeNull());
    expect(host.querySelector('[data-notice="rest"]')).toBeNull();
  });
});

describe("枠のセッションの一覧", () => {
  it.each([
    [true, "空いたら自動で続けます"],
    [false, "空いてからもう一度押すと始められます"],
  ])("ストレージが空くのを待つセッションは、失敗と出さず、開始待ちと次に起きることを出す（自動で続く: %s。#4265）", async (resumes, note) => {
    const problem = { code: "storage_reserving", text: "", waiting: { resumes } };
    const { host } = show({ sessions: [inContainer(SES, "web", { session_id: "talk" })], containers: [heldContainer({ state: "failed", problem })] });
    await until(() => expect(host.querySelector('[data-local-session="talk"] [data-part="container-state"]')?.textContent).toBe(note));
    expect(host.querySelector(".nd-sessions")!.textContent).toContain("開始待ち");
    expect(host.querySelector(".nd-sessions")!.textContent).not.toContain("起動に失敗");
  });

  it("会話をフォルダの名前で見分け、長い名前は省略しても全文を読める", async () => {
    const long = `acme-${"a".repeat(120)}`;
    const { host } = show({ sessions: [sessionRow({ name: "acme-login" }), sessionRow({ session_id: "organizer-2", name: long })] });
    await until(() => expect(rowLinks(host)).toHaveLength(2));
    const names = [...host.querySelectorAll<HTMLElement>(".nd-session-name")];
    expect(names.map((name) => name.textContent).sort()).toEqual(["acme-login", long].sort());
    expect(names.map((name) => name.title)).toContain(long);
  });

  it("状態別は、要対応・実行中・指示待ち・状態が分からないの順に出し、停止中は再開できるものを畳んで件数だけを出す（受け入れ条件 1）", async () => {
    const stopped = inContainer(SES, "web", { session_id: "container", place_state: "stopped", state: { kind: "waiting", at: AT }, last_chunk_at: "2026-01-02T00:00:00.000Z" });
    const { host } = show({ sessions: [inState("ended"), sessionRow({ session_id: "old" }), inState("waiting"), stopped, inState("working"), inState("asking")], containers: [heldContainer()] });
    await until(() => expect(rowLinks(host)).toHaveLength(5));
    expect(groups(host)).toEqual([
      ["attention", ["asking"]],
      ["running", ["working"]],
      ["idle", ["waiting"]],
      ["unknown", ["old"]],
      ["stopped", ["container"]],
    ]);
    expect([...host.querySelectorAll("[data-group] h2 .nd-badge")].map((e) => e.textContent)).toEqual(["◆要対応", "▶実行中", "◌指示待ち", "○状態が分からない"]);
    const folded = host.querySelector<HTMLDetailsElement>('[data-group="stopped"]')!;
    expect([folded.open, folded.querySelector("summary")!.textContent]).toEqual([false, "停止中 1 件"]);
    expect([...folded.querySelectorAll('[data-part="stopped-by"]')].map((e) => e.textContent)).toEqual(["コンテナが停止中 （2026/02/01 まで読めます）"]);
  });

  it("キューに実行中の Issue があるセッションを実行中に出し、会話のまだ無いセッションも準備の途中として並べる（#667）", async () => {
    const [ses, bare] = ["ses_01935b4e-7c2a-7d10-8f3e-00000000e401", "ses_01935b4e-7c2a-7d10-8f3e-00000000e402"];
    const held = (session_id: string, state: string): Row => ({ machine_id: MACHINE, session_id, project_id: "prj_a", repository: "acme/web", branch: null, state, step: null, problem: null, unsaved: null, created_at: AT, updated_at: AT });
    const item = { kind: "issue", repo: "web", name: "#101", result: "running", reason: null, title: null, position: null, waits: null };
    const queue = { status_version: "1", state: "running", concurrency: 2, running: 1, items: [item], runs: [] };
    const { host } = show({
      sessions: [inContainer(ses, "web", { session_id: "talk", state: { kind: "waiting", at: AT } })],
      containers: [held(ses, "running"), held(bare, "preparing")],
      queues: [{ machine_id: MACHINE, session_id: ses, queue, received_at: AT }],
    });
    await until(() => expect(groups(host)).toEqual([["running", ["talk", bare]]]));
    expect(host.querySelector(`[data-local-session="${bare}"] a`)!.getAttribute("href")).toBe(`/m/${MACHINE}/c/${bare}/sessions/${bare}`);
    expect(host.querySelector(`[data-local-session="${bare}"] [data-part="container-state"]`)!.textContent).toBe("準備しています");
  });

  it.each([
    ["再開の前に届いた値", "2026-01-02T22:59:59.000Z", "idle"],
    ["再開の後に届いた値", "2026-01-02T23:00:01.000Z", "running"],
  ])("再開したセッションは、%sの実行中では %s に出す（#932）", async (_name, received_at, group) => {
    const ses = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
    const run = { repo: "-", issue: 1, result: "running", step: "build", reason: null, pr: null, usd: 0, started_at: AT, updated_at: AT, steps: null };
    const { host } = show({
      sessions: [inContainer(ses, "web", { session_id: "talk", state: { kind: "waiting", at: AT } })],
      containers: [{ machine_id: MACHINE, session_id: ses, project_id: "prj_a", repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, resumed_at: "2026-01-02T23:00:00.000Z", created_at: AT, updated_at: AT }],
      queues: [{ machine_id: MACHINE, session_id: ses, queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run] }, received_at }],
    });
    // 中断の一覧に当たっても会話の状態には出ないので、実行中に数えたかだけを見る
    await until(() => expect(groups(host)).toEqual([[group, ["talk"]]]));
  });

  it("行に、名前・マシンと置き場・ブランチ・チーム・時刻を出し、押すと会話（R17）を開く", async () => {
    const { host } = show({
      sessions: [inContainer("dev-1-a1b2c3", "dev-1", { session_id: "impl-1", role: "conductor", name: "impl", ...ofRepository("web") })],
      teams: [{ team_id: "team_a", name: "acme" }],
      projects: [{ project_id: "prj_a", team_id: "team_a" }],
      repositories: [{ project_id: "prj_a", github_repo: "acme/web" }],
    });
    await until(() => expect(host.querySelector('[data-part="team"]')?.textContent).toBe("acme"));
    expect(rowLinks(host).map((a) => a.getAttribute("href"))).toEqual([`/m/${MACHINE}/c/dev-1-a1b2c3/sessions/impl-1`]);
    for (const part of ["impl", "acme-pc › dev-1", "run/7", "Issue の実行"]) expect(rowLinks(host)[0]!.textContent).toContain(part);
    expect(rowLinks(host)[0]!.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T23:00:00.000Z");
  });

  describe("名前と短いセッション ID（#989）", () => {
    const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
    const held = (over: Row = {}): Row => ({ machine_id: MACHINE, session_id: SES, project_id: "prj_a", repository: "acme/web", branch: null, name: "ログインの改善", short_id: 12, state: "running", step: null, problem: null, unsaved: null, created_at: AT, updated_at: AT, ...over });
    const talk = inContainer(SES, "web", { session_id: "talk", name: "acme-web", state: { kind: "waiting", at: AT } });
    const row = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-local-session="talk"]')!;

    it("セッションの名前を出し、短いセッション ID は補足の行に文字だけで出す（#1083）", async () => {
      const { host } = show({ sessions: [talk], containers: [held()] });
      await until(() => expect(row(host).querySelector(".nd-session-name")?.textContent).toBe("ログインの改善"));
      expect(row(host).querySelector('.nd-session-meta > [data-part="short-id"]')?.textContent).toBe("S12");
      // 行の名前と「⋯」の間に、ボタンの列を置かない。行の外に置くのは「⋯」だけ
      expect(row(host).querySelector(".nd-short-id")).toBeNull();
      expect([...row(host).children].map((child) => child.className)).toEqual(["nd-session", "nd-menu nd-session-menu"]);
    });

    it("行の「⋯」から短いセッション ID をコピーできる（#1083）", async () => {
      const written: string[] = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void written.push(text) } });
      const { host } = show({ sessions: [talk], containers: [held()] });
      await until(() => expect(row(host).querySelector(".nd-session-menu button")).not.toBeNull());
      click(row(host).querySelector(".nd-session-menu button"));
      const copy = buttonNamed(row(host).querySelector<HTMLElement>(".nd-session-menu")!, "ID S12 をコピー")!;
      expect(copy.getAttribute("aria-label")).toBe("短いセッション ID S12 をコピー");
      click(copy);
      await until(() => expect(written).toEqual(["S12"]));
    });

    it("短いセッション ID の無い前からのセッションには、補足の行にも「⋯」にも出さない", async () => {
      const { host } = show({ sessions: [talk], containers: [held({ short_id: null })] });
      await until(() => expect(row(host).querySelector(".nd-session-name")?.textContent).toBe("ログインの改善"));
      expect(row(host).querySelector('[data-part="short-id"]')).toBeNull();
      click(row(host).querySelector(".nd-session-menu button"));
      expect(row(host).querySelector(".nd-session-menu")!.textContent).not.toContain("短いセッション ID");
    });

    it.each([
      ["動いているセッション", held(), machineRow()],
      ["止めたセッション", held({ state: "stopped" }), machineRow()],
      ["PC がオフラインのセッション", held({ state: "stopped" }), machineRow({ state: "offline" })],
    ])("一覧の「⋯」から%sの名前を変えられ、「自動に戻す」は出さない（#1328）", async (_name, container, machine) => {
      const { host } = show({ machines: [machine], sessions: [talk], containers: [container], writer: true });
      await until(() => expect(row(host).querySelector(".nd-session-menu button")).not.toBeNull());
      click(row(host).querySelector(".nd-session-menu button"));
      click(buttonNamed(row(host), "名前を変更"));
      const form = row(host).querySelector<HTMLElement>("dialog")!;
      expect(form.querySelector("input")!.value).toBe("ログインの改善");
      expect(buttonNamed(form, "自動に戻す")).toBeUndefined();
      // 書き換えるまでと、空にした間は保存を押せない
      expect(buttonNamed(form, "名前を保存")!.disabled).toBe(true);
    });

    it("行の「⋯」は、コピー・表示・セッション・削除のまとまりで並ぶ（#1496）", async () => {
      const { host } = show({ sessions: [talk], containers: [held()], writer: true });
      await until(() => expect(row(host).querySelector(".nd-session-menu button")).not.toBeNull());
      click(row(host).querySelector(".nd-session-menu button"));
      const groups = [...row(host).querySelectorAll(".nd-menu-group")].map((group) => [group.querySelector(".nd-menu-heading")?.textContent ?? null, ...[...group.querySelectorAll(".nd-menu-name")].map((name) => name.textContent)]);
      expect(groups).toEqual([[null, "ID S12 をコピー"], ["表示", "サイドバーに固定"], ["セッション", "名前を変更", "再起動", "停止", "強制モード"], [null, "削除"]]);
    });

    it("一時停止中の行は「一時停止中」と出し、「⋯」に停止中からの再開でなく一時停止からの再開を出す。戻す途中は「再開しています」と出す（#3007）", async () => {
      const paused = show({ sessions: [talk], containers: [held({ state: "paused", paused_at: AT })], writer: true });
      await until(() => expect(groups(paused.host).map(([state]) => state)).toEqual(["paused"]));
      expect(paused.host.querySelector('[data-group="paused"]')!.textContent).toContain("一時停止中");
      click(row(paused.host).querySelector(".nd-session-menu button"));
      expect([...row(paused.host).querySelectorAll("[data-control]")].map((item) => [item.getAttribute("data-control"), item.textContent])).toEqual([["unpause", "再開"], ["stop", "停止"], ["delete", "削除"]]);
      const { host } = show({ sessions: [talk], containers: [held({ state: "unpausing", paused_at: AT })] });
      await until(() => expect(row(host).querySelector('[data-part="container-state"]')?.textContent).toBe("再開しています"));
    });

    it("再起動の途中の行は、強制への切り替えを、再起動をやめる「停止」より先に出す（#1908）", async () => {
      const { host } = show({ sessions: [talk], containers: [held({ state: "stopping", step: "settle", restarting: true })], writer: true });
      await until(() => expect(row(host).querySelector(".nd-session-menu button")).not.toBeNull());
      click(row(host).querySelector(".nd-session-menu button"));
      const controls = [...row(host).querySelectorAll<HTMLElement>("[data-control]")].map((control) => control.dataset["control"]);
      expect(controls.indexOf("force-now")).toBeGreaterThanOrEqual(0);
      expect(controls.indexOf("force-now")).toBeLessThan(controls.indexOf("stop"));
    });

    it("名前をまだ付けていない前からのセッションは、会話の名前を欄に出し、削除の途中は名前を変えさせない", async () => {
      const unnamed = show({ sessions: [talk], containers: [held({ name: null })], writer: true });
      await until(() => expect(row(unnamed.host).querySelector(".nd-session-menu button")).not.toBeNull());
      click(row(unnamed.host).querySelector(".nd-session-menu button"));
      click(buttonNamed(row(unnamed.host), "名前を変更"));
      const form = row(unnamed.host).querySelector('[data-part="rename"]')!;
      expect(form.querySelector("input")!.value).toBe("acme-web");
      const deleting = show({ sessions: [talk], containers: [held({ state: "deleting" })], writer: true });
      await until(() => expect(row(deleting.host).querySelector(".nd-session-menu button")).not.toBeNull());
      click(row(deleting.host).querySelector(".nd-session-menu button"));
      expect(buttonNamed(row(deleting.host), "サイドバーに固定")).toBeDefined();
      expect(buttonNamed(row(deleting.host), "名前を変更")).toBeUndefined();
    });
  });

  it("マシン別は、マシンごとに起動中の数と全体の数・状態のバッジを出し、停止中を畳む", async () => {
    const { host } = show({
      machines: [machineRow({ machine_id: OTHER, name: "other-pc" }), machineRow()],
      sessions: [inState("waiting"), inContainer(SES, "web", { session_id: "halted", place_state: "stopped" }), inState("asking"), inState("working", { machine_id: OTHER })],
      containers: [heldContainer()],
    });
    await until(() => expect(rowLinks(host)).toHaveLength(4));
    click(buttonNamed(host, "PC 別"));
    const machines = [...host.querySelectorAll("[data-machine]")];
    expect(machines.map((m) => m.querySelector("h2")!.textContent)).toEqual(["● acme-pc 起動中 2 / 全体 3", "● other-pc 起動中 1 / 全体 1"]);
    expect(idsIn(machines[0]!)).toEqual(["asking", "waiting", "halted"]);
    expect(machines[0]!.querySelector('[data-local-session="asking"] .nd-badge')!.textContent).toBe("◆要対応");
    expect(machines[0]!.querySelector('details[data-group="stopped"] summary')!.textContent).toBe("停止中 1 件");
  });

  it("チームで絞ると、そのチームのセッションだけを出し、ほかの要対応と、チームの分からない会話の件数を添える（受け入れ条件 2）", async () => {
    const { host } = show({
      sessions: [
        inState("working", { session_id: "web", ...ofRepository("web") }),
        inState("asking", { session_id: "lab", ...ofRepository("lab") }),
        inState("waiting", { session_id: "own" }),
      ],
      teams: [{ team_id: "team_a", name: "acme" }, { team_id: "team_b", name: "acme-lab" }],
      projects: [{ project_id: "prj_a", team_id: "team_a" }, { project_id: "prj_b", team_id: "team_b" }],
      repositories: [{ project_id: "prj_a", github_repo: "acme/web" }, { project_id: "prj_b", github_repo: "acme/lab" }],
    });
    await until(() => expect(host.querySelectorAll('[data-part="team"]')).toHaveLength(2));
    expect(idsIn(host)).toEqual(["lab", "web", "own"]);
    expect(host.querySelector('[data-part="unassigned"]')).toBeNull();
    click(host.querySelector(".nd-teams > button"));
    expect([...host.querySelectorAll(".nd-teams li")].map((e) => e.textContent)).toEqual(["すべてのチーム", "acme", "acme-lab要対応 1 件"]);
    click(host.querySelector('[data-team="team_a"]'));
    expect(idsIn(host)).toEqual(["web"]);
    expect(host.querySelector(".nd-teams > button")!.getAttribute("aria-label")).toBe("チームを切り替える。今: acme");
    expect(host.querySelector('[data-part="other-attention"]')!.textContent).toBe("ほかに要対応のセッションが 1 件あります");
    expect(host.querySelector('[data-part="unassigned"]')!.textContent).toBe("チームの分からないセッション 1 件は、「すべてのチーム」で表示します");
    click(buttonNamed(host, "すべてのチームを表示"));
    expect(idsIn(host)).toEqual(["lab", "web", "own"]);
  });

  it("つながらないマシンの会話は、停止中と出さず、最後の状態と確かめた時刻を出す", async () => {
    const { host } = show({ machines: [machineRow({ state: "offline" })], sessions: [sessionRow({ state: { kind: "working", at: "2026-01-02T20:00:00.000Z" } })] });
    await until(() => expect(rowLinks(host)).toHaveLength(1));
    expect(groups(host)).toEqual([["running", ["organizer-1"]]]);
    const asOf = host.querySelector('[data-part="state-as-of"]')!;
    expect(asOf.textContent).toContain("状態を確認した時刻");
    expect(asOf.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T20:00:00.000Z");
  });

  it("一時停止中・送る量の上限・nd ランタイムの更新・収集コンテナの文言を、マシン別の見出しの下に出す", async () => {
    const { host } = show({ machines: [machineRow({ paused: true, quota_state: "storage_full", runtime_outdated: true, min_runtime_version: "0.2.0", collector_state: "docker_unavailable" })] });
    await until(() => expect(host.textContent).toContain("セッションがありません"));
    click(buttonNamed(host, "PC 別"));
    const machine = host.querySelector(`[data-machine="${MACHINE}"]`)!;
    expect(machine.textContent).toContain("送信を一時停止中です。PC で `nd-runtime resume` を実行すると送り始めます");
    expect(machine.textContent).toContain("送る量の上限に達しています。PC の会話ログは残っているので、上限がリセットされると、続きから届きます");
    expect(machine.textContent).toContain("Docker が止まっています。PC で Docker を起動すると続きます");
    // 版の文言から R14 の手順へ進める
    expect(machine.querySelector('[data-notice="outdated"] a')!.getAttribute("href")).toBe(`/me/machines?machine=${MACHINE}&item=environment`);
    expect(machine.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("送信を一時停止中");
  });

  it("更新が要る PC には、帯からその場で「更新する」を押せ、進んでいる段階を出す。急がない更新は勧めない（#700）", async () => {
    const update = { available_version: "0.5.0", supported: true, auto: true, state: null };
    const open = async (over: Row) => {
      const { host } = show({ machines: [machineRow({ min_runtime_version: "0.5.0", runtime_update: update, ...over })], writer: true });
      await until(() => expect(host.textContent).toContain("セッションがありません"));
      click(buttonNamed(host, "PC 別"));
      return host.querySelector<HTMLElement>(`[data-machine="${MACHINE}"]`)!;
    };
    const outdated = await open({ runtime_outdated: true });
    expect(outdated.textContent).toContain("nd ランタイムを更新してください（0.5.0 以上が必要です）");
    expect(buttonNamed(outdated, "更新する")).toBeDefined();
    expect(outdated.querySelector('a[href^="/me/machines"]')).toBeNull();
    unmountAll();
    const underway = await open({ runtime_outdated: true, runtime_update: { ...update, state: { phase: "replacing", version: "0.5.0", problem: null, started_at: AT, at: AT } } });
    expect(underway.querySelector('[data-part="working"]')!.textContent).toContain("0.5.0 に置き換えています");
    unmountAll();
    expect((await open({})).querySelector('[data-part="runtime-update"]')).toBeNull();
  });

  it("名前の無いラッパーの行は、端末のキャッシュの最後の人の発言を名前にし、無ければ起動の時刻にする", async () => {
    const line = (n: number, text: string) => JSON.stringify({ type: "user", gitBranch: "run/7", uuid: `u-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: text } });
    const bytes = new TextEncoder().encode(`${line(1, "最初の発言")}\n${line(2, "後の発言")}\n`);
    const tail = {
      items: [{ seq: 1, file_id: "0123456789abcdef-0", offset: 0, length: bytes.length, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: Buffer.from(bytes).toString("base64") }],
      older: false,
    };
    const device = {
      takeRejection: () => null,
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, showNow: () => void) => (showNow(), "shown"),
      readSnapshot: async (kind: string, targetId: string) =>
        kind === "local-messages" && targetId === `${MACHINE}/dev-0/spoken` ? { kind: "value", value: tail, receivedAt: NOW, generation: 0 } : { kind: "none" },
      pendingOf: async () => null,
      remember: async () => {},
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = show({ device, sessions: [sessionRow({ session_id: "spoken", name: "" }), sessionRow({ session_id: "silent", name: "", last_chunk_at: null })] });
    const names = () => [...host.querySelectorAll(".nd-session-name")].map((e) => e.textContent);
    await until(() => expect(names()[0]).toBe("後の発言"));
    expect(names()[1]).toMatch(/2026\/01\/02/);
    // ブランチは、端末のキャッシュの会話ログから出す。届いていなければ出さない
    expect([...host.querySelectorAll('[data-part="branch"]')].map((b) => b.textContent)).toEqual(["run/7"]);
  });

  it("読み直した一覧からマシンが消えると、そのマシンの会話だけを端末のキャッシュから消す（#403）", async () => {
    const cleared: { targetId: string; value: unknown }[] = [];
    const device = {
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, read: { snapshots: { targetId: string; value: unknown }[] }) => (cleared.push(...read.snapshots), "shown"),
    } as unknown as ScreenDevice;
    const both = { machines: [machineRow(), machineRow({ machine_id: OTHER })], sessions: [sessionRow(), sessionRow({ machine_id: OTHER })] };
    const Probe = ({ listed }: { listed: typeof both | null }) => {
      useForgetRemovedMachines(device, listed as never);
      return null;
    };
    const view = render(<Probe listed={both} />);
    // 読めていない間は、消えたとみなさない
    view.rerender(<Probe listed={null} />);
    view.rerender(<Probe listed={{ ...both }} />);
    await act(async () => {});
    expect(cleared).toEqual([]);
    view.rerender(<Probe listed={{ machines: [machineRow()], sessions: [sessionRow()] }} />);
    await until(() => expect(cleared).toHaveLength(2));
    expect(cleared).toEqual([
      { kind: "local-sessions", targetId: `${OTHER}/dev-0/organizer-1`, value: { session: null } },
      { kind: "local-messages", targetId: `${OTHER}/dev-0/organizer-1`, value: { items: [], older: false } },
    ]);
  });
});

describe("一覧の一部だけを読めないとき", () => {
  it("local_sessions.list だけが失敗しても「読み直せませんでした」を出し、次に読めたら消す", async () => {
    let failing = true;
    const base = clientOf([machineRow()], [sessionRow()], []);
    const client = { call: async (name: string) => (failing && name === "local_sessions.list" ? reply({ ok: false, status: 503, reason: "unavailable" }) : base.client.call(name)) };
    let reload = () => {};
    function Nav() {
      const [source] = useState(() => ({ client: client as unknown as RouteClient<"R2">, io: io(), online: true, teams: [], projects: [] }));
      const feed = useSessionFeed(source);
      reload = feed.reload;
      return <SessionNav feed={feed} teamId={null} onAllTeams={() => {}} mode="state" onMode={() => {}} owned={[]} />;
    }
    const { host } = render(<Nav />);
    await until(() => expect(host.textContent).toContain("読み直せませんでした"));
    failing = false;
    await act(async () => reload());
    await until(() => expect(host.querySelectorAll("[data-local-session]")).toHaveLength(1));
    expect(host.textContent).not.toContain("読み直せませんでした");
  });

  it("読めない間は、読み直しをくり返しても「読み直せませんでした」を出し入れしない", async () => {
    let reads = 0;
    // 読み直すたびに、端末のキャッシュの写しを先に出す
    const stored = new Map<string, unknown>();
    const device = {
      readSnapshot: async (kind: string, id: string) => (stored.has(`${kind}/${id}`) ? { kind: "value", value: stored.get(`${kind}/${id}`), receivedAt: NOW, generation: 0 } : { kind: "none" }),
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, read: { snapshots: { kind: string; targetId: string; value: unknown }[] }, _projects: unknown, show: () => void) => {
        for (const { kind, targetId, value } of read.snapshots) stored.set(`${kind}/${targetId}`, value);
        show();
        return "shown";
      },
      pendingOf: async () => null,
      remember: async () => {},
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const base = clientOf([machineRow()], [sessionRow()], []);
    const client = { call: async (name: string) => (name === "machines.list" && (reads += 1) > 1 ? reply({ ok: false, status: 503, reason: "unavailable" }) : base.client.call(name)) };
    let reload = () => {};
    function Nav() {
      const [source] = useState(() => ({ client: client as unknown as RouteClient<"R2">, io: io(device), online: true, teams: [], projects: [] }));
      const feed = useSessionFeed(source);
      reload = feed.reload;
      return <SessionNav feed={feed} teamId={null} onAllTeams={() => {}} mode="state" onMode={() => {}} owned={[]} />;
    }
    const { host } = render(<Nav />);
    await until(() => expect(host.querySelectorAll("[data-local-session]")).toHaveLength(1));
    await act(async () => reload());
    await until(() => expect(host.textContent).toContain("読み直せませんでした"));
    // 足したか外した要素を残す
    const moved: string[] = [];
    const watcher = new MutationObserver((all) => moved.push(...all.flatMap((one) => [...one.addedNodes, ...one.removedNodes].map((node) => node.textContent ?? ""))));
    watcher.observe(host, { subtree: true, childList: true });
    for (const count of [reads + 1, reads + 2]) {
      await act(async () => reload());
      await until(() => expect(reads).toBeGreaterThanOrEqual(count));
    }
    await act(async () => {});
    watcher.disconnect();
    expect(moved).toEqual([]);
    expect([host.textContent!.includes("読み直せませんでした"), host.querySelectorAll("[data-local-session]").length]).toEqual([true, 1]);
  });
});

describe("行のリンク", () => {
  const at = `/m/${MACHINE}/c/dev-0/sessions/organizer-1`;
  // 押した既定の動き（移る）を止めたか
  const press = (link: HTMLElement, init: MouseEventInit = {}) => {
    let prevented = false;
    const look = (event: Event) => {
      prevented = event.defaultPrevented;
      // jsdom は別のページへ移れない
      event.preventDefault();
    };
    document.addEventListener("click", look, { once: true });
    act(() => void link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init })));
    return prevented;
  };

  it("今の会話の行だけに、今のページの印を付ける", async () => {
    const { host } = show({ sessions: [sessionRow(), sessionRow({ session_id: "organizer-2", container_id: "dev-1" })] }, undefined, at);
    await until(() => expect(rowLinks(host)).toHaveLength(2));
    expect(rowLinks(host).map((a) => [a.getAttribute("href"), a.getAttribute("aria-current")])).toEqual(
      expect.arrayContaining([
        [at, "page"],
        [`/m/${MACHINE}/c/dev-1/sessions/organizer-2`, null],
      ]),
    );
  });

  it("左のボタンだけで押したときに限り、開いているタブへ移るかを尋ねる", async () => {
    const asked: string[] = [];
    const dock = { focusSession: ({ session_id }) => (asked.push(session_id), true) } as Partial<PanelDock> as PanelDock;
    const { host } = show({ sessions: [sessionRow()] }, (page) => <PanelDockContext value={dock}>{page}</PanelDockContext>);
    await until(() => expect(rowLinks(host)).toHaveLength(1));
    const link = rowLinks(host)[0]!;
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) press(link, init);
    expect(asked).toEqual([]);
    expect(press(link)).toBe(true);
    expect(asked).toEqual(["organizer-1"]);
    expect(link.getAttribute("aria-current")).toBeNull();
  });

  it("開いているタブが無ければ、その会話へ移る", async () => {
    const dock = { focusSession: () => false } as Partial<PanelDock> as PanelDock;
    const { host } = show({ sessions: [sessionRow()] }, (page) => <PanelDockContext value={dock}>{page}</PanelDockContext>);
    await until(() => expect(rowLinks(host)).toHaveLength(1));
    press(rowLinks(host)[0]!);
    expect(rowLinks(host)[0]!.getAttribute("aria-current")).toBe("page");
  });

  it("固定・未保存の変更・最後の人の発言を、補足に出す", async () => {
    const marks: SessionMarks = { isPinned: () => true, isListed: () => true, pin: () => {}, unpin: () => {}, remove: () => {} };
    const unsaved = { files: 1, unpushed: 0 };
    const { host } = show({ sessions: [inContainer(SES, "web", { last_chunk_at: null })], containers: [heldContainer({ state: "running", unsaved })] }, (page) => <SessionMarksContext value={marks}>{page}</SessionMarksContext>);
    await until(() => expect(rowLinks(host)[0]?.querySelector('[data-part="unsaved"]')).toBeTruthy());
    const link = rowLinks(host)[0]!;
    expect([...link.querySelectorAll(".nd-session-meta > [data-part]")].map((part) => part.getAttribute("data-part"))).toEqual(["pinned", "unsaved"]);
    expect(link.querySelector(".nd-session-time")).toBeNull();
  });

  it("終わった会話の行には、最後の人の発言と、終わったことを出す。まだ受けていなければ、読める期限は添えない", () => {
    const row = sessionRow({ state: { kind: "ended", at: AT }, last_chunk_at: null });
    const names = new Map([[`${MACHINE}/dev-0/organizer-1`, "後の発言"]]);
    const [session] = listSessions({ machines: [machineRow()] as never, sessions: [row] as never, names, now: NOW });
    const { host } = render(<SessionRow session={session!} feed={NO_FEED} team={null} badge={false} />);
    expect(host.querySelector(".nd-session-name")?.textContent).toBe("acme-organizer");
    expect(host.querySelector(".nd-session-last")?.textContent).toBe("後の発言");
    expect(host.querySelector('[data-part="stopped-by"]')?.textContent).toBe("会話は終了");
    expect(host.querySelector(".nd-session .nd-badge")).toBeNull();
  });
});
