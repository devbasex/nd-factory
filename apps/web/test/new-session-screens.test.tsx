// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrameSourceContext } from "../src/app/frame-data.ts";
import { NewSessionDialog, type NewSessionDraft, NewSessionDraftContext, NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { type SessionCleanup, SessionCleanupContext } from "../src/screens/local/session-cleanup.tsx";
import { SessionPreparing, SessionStartPanel } from "../src/screens/local/session-start.tsx";
import { useLocation } from "react-router";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io as screenIo, settle as settleAll } from "./support/screen-io.ts";

// 新しいセッションのダイアログと開始のページ（#627）

const TEAM = "team_a";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SELF = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const machine = (name: string, over: Record<string, unknown> = {}) => ({
  machine_id: `mch_${name}`,
  name,
  state: "online",
  paused: false,
  runtime_outdated: false,
  cloud_tokens: true,
  handoff: true,
  containers: "ready",
  enabled_team_ids: null,
  free_memory_bytes: 4 * 1024 ** 3,
  places: [],
  ...over,
});
const container = (sessionId: string, over: Record<string, unknown> = {}) => ({
  machine_id: MACHINE,
  session_id: sessionId,
  project_id: PROJECT,
  repository: "acme/web",
  branch: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

function Where() {
  return <output data-where={useLocation().pathname} />;
}
const whereIn = (host: HTMLElement) => host.querySelector("[data-where]")?.getAttribute("data-where");

const feedOf = (over: Partial<SessionFeed> = {}): SessionFeed => ({
  ...NO_FEED,
  kind: "ready",
  projectsRead: "read",
  projects: [{ project_id: PROJECT, team_id: TEAM, name: "acme-web" }],
  repositories: [{ project_id: PROJECT, github_repo: "acme/web", primary: true }],
  ...over,
});

const IO = {
  online: () => true,
  readTime: async () => null,
  // 端末のデータを使えないと、送る前に確かめのダイアログが出る
  device: { begin: async () => ({}), pendingOf: async () => null, watch: () => () => {}, records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} }, subscribe: () => () => {} },
  auth: { current: () => ({ userId: "usr_example-a", fingerprint: "fp-a" }), isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => Date.parse("2026-01-03T00:00:00.000Z") },
};

afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

describe("新しいセッションのダイアログ", () => {
  const READY = ["github", "claude"].map((kind) => ({ kind, name: null, state: "ready", usage_percent: null, resets_at: null }));
  beforeEach(() => {
    // ロックの名前の要約は本物だと別のスレッドで終わり、いつ送るかが機械の負荷で変わる。同じ値をその場で返す
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_algorithm, data) => new Uint8Array(createHash("sha256").update(data as Uint8Array).digest()).buffer);
    // jsdom には無い、送る前に取る排他ロック
    Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
    // ロックの名前の計算は別のスレッドで進み、start の待ちの後に終わることがあるので、その場で終わらせる
    vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  // auths はマシンの ID から認証の状態。null は読めない
  // authsRead は、NDF の認証の答えを返すまで待たせる
  const show = async (feed: SessionFeed, auths: (machineId: string) => unknown[] | null = () => READY, secrets: (repository: string) => unknown[] | null = () => [], isPrivate: (repository: string) => boolean | null = () => null, authsRead: Promise<void> = Promise.resolve(), clouds: () => unknown[] | null = () => [], handoffs: () => unknown[] | null = () => [], owned: readonly { team_id: string }[] = [{ team_id: TEAM }], draft?: NewSessionDraft, branchRows: () => Promise<unknown[] | null> = async () => null) => {
    const call = vi.fn(async (name: string, items: readonly Record<string, unknown>[]) => {
      if (name === "ndf_auths.get") await authsRead;
      if (name === "session_containers.list") {
        const found = items[0]?.["branches"] === true ? await branchRows() : null;
        return found === null ? { kind: "network" } : { kind: "response", result: { ok: true, results: [{ ok: true, items: found, next_cursor: null }] } };
      }
      if (name === "session_handoffs.list") {
        const found = handoffs();
        return found === null ? { kind: "network" } : { kind: "response", result: { ok: true, results: [{ ok: true, items: found, next_cursor: null }] } };
      }
      if (name === "session_clouds.list") {
        const found = clouds();
        return found === null ? { kind: "network" } : { kind: "response", result: { ok: true, results: [{ ok: true, items: found, next_cursor: null }] } };
      }
      if (name === "session_secrets.list") {
        const found = secrets(String(items[0]?.["repository"]));
        return found === null ? { kind: "network" } : { kind: "response", result: { ok: true, results: [{ ok: true, items: found, next_cursor: null }] } };
      }
      if (name === "repositories.get") {
        const found = isPrivate(String(items[0]?.["repository"]));
        return found === null ? { kind: "network" } : { kind: "response", result: { ok: true, results: [{ ok: true, item: { ...items[0], private: found } }] } };
      }
      const statuses = name === "ndf_auths.get" ? auths(String(items[0]?.["machine_id"])) : null;
      return statuses === null ? { kind: "network" } : { kind: "response", result: { ok: true, results: [{ ok: true, item: { statuses, reported_at: null, logins: [] } }] } };
    });
    // 途中で一覧が届くところを確かめるため、feed を差し替えられるようにする
    let setFeed: (next: SessionFeed) => void = () => {};
    const writer = { client: { call }, io: IO } as never;
    const keep = vi.fn<(next: NewSessionDraft | null) => void>();
    function Shown() {
      const [shown, set] = useState(feed);
      setFeed = set;
      return <NewSessionDialog open onClose={() => {}} feed={shown} teamId={TEAM} owned={owned} {...(draft === undefined ? {} : { draft })} />;
    }
    const { host } = render(
      <NewSessionWriterContext value={writer}>
        <NewSessionDraftContext value={[null, keep]}>
          <Shown />
        </NewSessionDraftContext>
        <Where />
      </NewSessionWriterContext>,
    );
    const arrive = (next: SessionFeed) => act(async () => setFeed(next));
    await act(async () => {});
    const field = (label: string) => host.querySelector<HTMLInputElement>(`#${CSS.escape([...host.querySelectorAll("label")].find((l) => l.textContent === label)?.htmlFor ?? "")}`)!;
    const start = async () => {
      click([...host.querySelectorAll("button")].find((b) => b.textContent === "開始"));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return call.mock.calls.filter(([name]) => name === "session_containers.create").map(([, items]) => items[0]);
    };
    return { host, field, start, arrive, keep, call };
  };
  const pick = (select: Element, value: string) =>
    act(async () => {
      (select as HTMLSelectElement).value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const TALKING = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
  const existingIn = (host: HTMLElement) => host.querySelector('[data-part="existing-session"]');

  it("同じリポジトリの動いているセッションがあれば、名前と開くボタンを出し、押すと作らずにその会話へ移る。開始で 2 つ目も作れる", async () => {
    const row = { machine_id: MACHINE, container_id: TALKING, session_id: "claude-1", agent_id: null, role: "organizer", started_at: "2026-01-02T23:00:00.000Z" };
    const feed = feedOf({
      machines: [machine("acme-pc", { machine_id: MACHINE })] as never,
      containers: [container(SELF, { state: "stopped" }), container(TALKING, { name: "ログインの改善" })] as never,
      rows: [{ row, name: "ログインの改善", nameIsStartedAt: false }] as never,
    });
    const { host, start } = await show(feed);
    expect(existingIn(host)?.textContent).toContain("ログインの改善");
    expect(await start()).toHaveLength(1);

    const opened = await show(feed);
    click(buttonNamed(existingIn(opened.host) as HTMLElement, "開く"));
    expect(whereIn(opened.host)).toBe(`/m/${MACHINE}/c/${TALKING}/sessions/claude-1`);
  });

  it("停止中のセッションだけなら、最後に使ったものを出し、押すと再開できる準備のページへ移る", async () => {
    const containers = [container(SELF, { state: "stopped", name: "前の作業", updated_at: "2026-01-01T00:00:00.000Z" }), container(TALKING, { state: "stopped", name: "最後の作業" })];
    const { host } = await show(feedOf({ containers: containers as never }));
    expect(existingIn(host)?.textContent).toContain("最後の作業");
    click(existingIn(host)?.querySelector("button"));
    expect(whereIn(host)).toBe(`/m/${MACHINE}/c/${TALKING}/sessions/${TALKING}`);
  });

  it("リポジトリの選択を変えると知らせも変わり、自分のセッションが無いリポジトリでは出さない", async () => {
    const repositories = ["acme/web", "acme/api", "acme/docs"].map((github_repo, i) => ({ project_id: PROJECT, github_repo, primary: i === 0 }));
    const containers = [container(SELF, { name: "フロント" }), container(TALKING, { name: "サーバー", repository: "acme/api" })];
    const { host, field } = await show(feedOf({ repositories: repositories as never, containers: containers as never }));
    expect(existingIn(host)?.textContent).toContain("フロント");
    await pick(field("リポジトリ"), "acme/api");
    expect(existingIn(host)?.textContent).toContain("サーバー");
    await pick(field("リポジトリ"), "acme/docs");
    expect(existingIn(host)).toBeNull();
  });

  describe("セッションの種類の切り替え（#2373）", () => {
    const kinds = (host: HTMLElement) => [...host.querySelectorAll('[data-part="session-kind"] button')].map((b) => b.getAttribute("aria-pressed"));
    const toProject = (host: HTMLElement) => click(host.querySelector('[data-part="session-kind"] button'));
    const createLink = (host: HTMLElement) => host.querySelector('a[href="/projects?team=team_a&new=1"]');
    const none = (owned?: readonly { team_id: string }[]) => show(feedOf({ projects: [], repositories: [], teams: [{ team_id: TEAM, name: "acme" }] as never, machines: [machine("acme-pc")] as never }), undefined, undefined, undefined, undefined, undefined, undefined, owned);

    it("プロジェクトがあれば「プロジェクト」、1 つも無ければ「ミッションモード」を初めから選ぶ", async () => {
      expect(kinds((await show(feedOf())).host)).toEqual(["true", "false"]);
      expect(kinds((await none()).host)).toEqual(["false", "true"]);
    });

    it("プロジェクトが無いときも「プロジェクト」へ切り替えられ、案内と「プロジェクトを作成」を出し、始めさせない", async () => {
      const { host } = await none();
      expect(createLink(host)).toBeNull();
      toProject(host);
      expect(kinds(host)).toEqual(["true", "false"]);
      expect(host.querySelector('[data-part="no-projects"]')).not.toBeNull();
      expect(createLink(host)).not.toBeNull();
      expect(buttonNamed(host, "開始")?.disabled).toBe(true);
    });

    const emptyFeed = (projectsRead: SessionFeed["projectsRead"]) => feedOf({ projectsRead, projects: [], repositories: [], machines: [machine("acme-pc")] as never });
    const toMission = (host: HTMLElement) => click(host.querySelector('[data-part="session-kind"] button:last-child'));

    it("一覧を読んでいる途中は「プロジェクト」のまま読んでいることを出して始めさせず、読み終えて 1 つも無ければ「ミッションモード」にする（#2391）", async () => {
      const { host, arrive } = await show(emptyFeed("reading"));
      expect(kinds(host)).toEqual(["true", "false"]);
      expect(host.querySelector('[data-part="projects-reading"]')).not.toBeNull();
      expect(host.querySelector('[data-part="no-projects"]')).toBeNull();
      expect(buttonNamed(host, "開始")?.disabled).toBe(true);
      await arrive(emptyFeed("read"));
      expect(kinds(host)).toEqual(["false", "true"]);
    });

    it("読み終える前に切り替えていたら、選んだ方を変えない（#2391）", async () => {
      const project = await show(emptyFeed("reading"));
      toProject(project.host);
      await project.arrive(emptyFeed("read"));
      expect(kinds(project.host)).toEqual(["true", "false"]);

      const mission = await show(emptyFeed("reading"));
      toMission(mission.host);
      await mission.arrive(feedOf());
      expect(kinds(mission.host)).toEqual(["false", "true"]);
    });

    it("一覧を読めなかったら「プロジェクト」のまま、読めないことを出して始めさせない（#2391）", async () => {
      const { host } = await show(emptyFeed("failed"));
      expect(kinds(host)).toEqual(["true", "false"]);
      expect(host.querySelector('[data-part="projects-unread"][role="alert"]')).not.toBeNull();
      expect(host.querySelector('[data-part="no-projects"]')).toBeNull();
      expect(buttonNamed(host, "開始")?.disabled).toBe(true);
    });

    it("「ミッションモード」では開発の欄がすべて消え、「プロジェクト」へ戻すと選んだものと書いたものが残っている", async () => {
      const repositories = ["acme/web", "acme/docs"].map((github_repo, i) => ({ project_id: PROJECT, github_repo, primary: i === 0 }));
      const handoffs = [{ machine_id: "mch_acme-pc", session_id: SELF, short_id: 12, session_name: "説明の直し", session_state: "stopped", repository: "acme/docs", name: "organizer-acme", purpose: "説明を直す", written_at: null, received_at: "2026-01-02T23:51:00.000Z" }];
      const secrets = [{ secret_id: "sec_1", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true }];
      const feed = feedOf({ machines: [machine("acme-pc")] as never, repositories: repositories as never, containers: [container(TALKING, { repository: "acme/docs" })] as never });
      const { host, field } = await show(feed, undefined, () => secrets, undefined, undefined, undefined, () => handoffs);
      await pick(field("リポジトリ"), "acme/docs");
      typeInto(field("セッションの名前"), "説明の続き");
      typeInto(field("ブランチ"), "feature/docs");
      const handoff = () => host.querySelector<HTMLInputElement>('[data-handoff="organizer-acme"] input');
      click(handoff());
      const labels = () => [...host.querySelectorAll("label")].map((label) => label.textContent);
      const develop = () => [...["プロジェクト", "リポジトリ", "ブランチ"].map((label) => labels().includes(label)), ...["handoffs", "secrets"].map((part) => host.querySelector(`[data-part="${part}"]`) !== null)];
      expect(develop()).toEqual([true, true, true, true, true]);

      toMission(host);
      expect(develop()).toEqual([false, false, false, false, false]);
      expect(field("セッションの名前").value).toBe("説明の続き");

      toProject(host);
      await act(async () => {});
      expect([field("リポジトリ").value, field("セッションの名前").value, field("ブランチ").value, handoff()?.checked]).toEqual(["acme/docs", "説明の続き", "feature/docs", true]);
    });

    it("ndf-home がまだ無ければ、作る案内と接続へのリンクを出し、始めさせない", async () => {
      const { client, calls } = clientOf({ "users.get": () => ({ ok: true, item: { user_id: "usr_example-a" } }), "ndf_auths.get": () => ({ ok: true, item: { statuses: READY, reported_at: null, logins: [] } }) });
      const { host } = render(
        <NewSessionWriterContext value={{ client, io: screenIo } as never}>
          <NewSessionDialog open onClose={() => {}} feed={emptyFeed("read")} teamId={TEAM} owned={[]} />
        </NewSessionWriterContext>,
      );
      await settleAll();
      const guide = host.querySelector<HTMLElement>('[data-part="mission-no-home"]')!;
      expect(guide.querySelector('[data-part="ndf-home-create"]')).not.toBeNull();
      expect(guide.querySelector("a.nd-link-block")).not.toBeNull();
      expect(buttonNamed(host, "開始")?.disabled).toBe(true);
      expect(calls.map(({ name }) => name)).not.toContain("consultations.create");
    });

    it("ndf-home の接続は新しいタブで開いて書いた内容を残し、接続して戻ると読み込み直さずに同じ内容で始められる（#3866）", async () => {
      const HOME = "prj_01935b4e-7c2a-7d10-8f3e-00000000a102";
      const SUB = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
      let self: Record<string, unknown> = { user_id: "usr_example-a" };
      const { client, calls } = clientOf({
        "users.get": () => ({ ok: true, item: self }),
        "ndf_auths.get": () => ({ ok: true, item: { statuses: READY, reported_at: null, logins: [] } }),
        "consultations.create": () => ({ ok: true, item: { session_id: SELF } }),
      });
      const onClose = vi.fn();
      const reloadProjects = vi.fn();
      const machines = [machine("acme-pc", { machine_id: MACHINE }), machine("acme-sub", { machine_id: SUB, free_memory_bytes: 1024 ** 3 })];
      const { host } = render(
        <FrameSourceContext value={{ teams: null, projects: null, reload: reloadProjects }}>
          <NewSessionWriterContext value={{ client, io: screenIo } as never}>
            <NewSessionDialog open onClose={onClose} feed={feedOf({ machines: machines as never })} teamId={TEAM} owned={[]} />
          </NewSessionWriterContext>
        </FrameSourceContext>,
      );
      await settleAll();
      toMission(host);
      const field = (label: string) => host.querySelector<HTMLInputElement>(`#${CSS.escape([...host.querySelectorAll("label")].find((l) => l.textContent === label)?.htmlFor ?? "")}`)!;
      typeInto(field("セッションの名前"), "来月の構想");
      await pick(field("PC"), SUB);

      const connect = host.querySelector<HTMLAnchorElement>('[data-part="mission-no-home"] a.nd-link-block')!;
      expect([connect.getAttribute("href"), connect.target]).toEqual(["/me?item=work", "_blank"]);
      click(connect);
      expect(onClose).not.toHaveBeenCalled();
      const written = () => [field("セッションの名前").value, field("PC").value];
      expect(written()).toEqual(["来月の構想", SUB]);

      self = { ...self, work_project_id: HOME };
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      await settleAll();
      expect(host.querySelector('[data-part="mission-no-home"]')).toBeNull();
      expect(reloadProjects).toHaveBeenCalled();
      expect(written()).toEqual(["来月の構想", SUB]);
      click(buttonNamed(host, "開始"));
      await settleAll();
      expect(calls.filter(({ name }) => name === "consultations.create").map(({ item }) => item)).toEqual([expect.objectContaining({ machine_id: SUB, project_id: HOME, name: "来月の構想" })]);
    });

    it("一覧が届く前に開いても、届いたらフォーカスがプロジェクトの欄へ移る。書き始めていたら動かさない（#2334）", async () => {
      const untouched = await show(emptyFeed("reading"));
      expect(document.activeElement).toBe(untouched.field("セッションの名前"));
      await untouched.arrive(feedOf());
      expect(document.activeElement).toBe(untouched.field("プロジェクト"));
      unmountAll();

      const typing = await show(emptyFeed("reading"));
      typeInto(typing.field("セッションの名前"), "説明の");
      await typing.arrive(feedOf());
      expect(document.activeElement).toBe(typing.field("セッションの名前"));
      expect(typing.field("セッションの名前").value).toBe("説明の");
    });

    it("プロジェクトを作れない人には、案内だけを出す", async () => {
      const { host } = await none([]);
      toProject(host);
      expect(host.querySelector('[data-part="no-projects"]')).not.toBeNull();
      expect(createLink(host)).toBeNull();
    });
  });

  it("選べないマシンは理由を出し、空きの多いマシンを初めから選ぶ", async () => {
    const machines = [machine("acme-small", { free_memory_bytes: 2 * 1024 ** 3 }), machine("acme-big", { free_memory_bytes: 16 * 1024 ** 3 }), machine("acme-off", { enabled_team_ids: ["team_b"] }), machine("acme-old", { containers: "docker_too_old" })];
    const { host } = await show(feedOf({ machines: machines as never }));
    const select = [...host.querySelectorAll("select")].at(-1)!;
    expect(select.value).toBe("mch_acme-big");
    expect([...select.options].filter((o) => o.disabled).map((o) => o.value)).toEqual(["mch_acme-off", "mch_acme-old"]);
    const reasons = [...host.querySelectorAll("[data-machine-block]")].map((li) => li.textContent);
    expect(reasons).toEqual([expect.stringContaining("acme-off: このチームでの使用がオフです"), expect.stringContaining("acme-old: Docker が古いです（26 以降が必要です）")]);
    expect(host.querySelector('a[href="/projects?team=team_a&new=1"]')).not.toBeNull();
  });

  it("公開リポジトリの説明は、非公開を選ぶと出さず、公開のときと読めないときは、リポジトリを選ぶ欄のすぐ下に出す", async () => {
    const known: Record<string, boolean | null> = { "acme/private": true, "acme/public": false, "acme/unread": null };
    const repositories = Object.keys(known).map((github_repo, i) => ({ project_id: PROJECT, github_repo, primary: i === 0 }));
    const { host, field } = await show(feedOf({ repositories: repositories as never }), undefined, undefined, (repository) => known[repository] ?? null);
    const noteIn = () => host.querySelector('[data-part="public-note"]');
    expect(noteIn()).toBeNull();
    for (const repository of ["acme/public", "acme/unread"]) {
      await pick(field("リポジトリ"), repository);
      expect(noteIn()?.textContent).toContain("書き込み権限のある人が作成した Issue だけ");
      expect(noteIn()?.previousElementSibling?.contains(field("リポジトリ"))).toBe(true);
    }
    await pick(field("リポジトリ"), "acme/private");
    expect(noteIn()).toBeNull();
  });

  it("選べるマシンが無ければ、マシンの設定へ案内する", async () => {
    const { host } = await show(feedOf({ machines: [machine("acme-pc", { state: "offline" })] as never }));
    expect(host.querySelector('[data-part="no-machines"]')).not.toBeNull();
    expect(host.querySelector('[data-machine-block="offline"]')?.textContent).toContain("acme-pc: オフライン");
  });

  describe("押した内容を失わせない（#3656）", () => {
    const confirm = (host: HTMLElement) => [...host.querySelectorAll("button")].find((b) => b.textContent === "開始")!;
    const refusedBy = async (reason: string) => {
      const at = await show({ ...feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never }) });
      const answer = at.call.getMockImplementation()!;
      at.call.mockImplementation(async (name, items) => (name === "session_containers.create" ? ({ kind: "response", result: { ok: true, results: [{ ok: false, status: 409, reason }] } } as never) : answer(name, items)));
      typeInto(at.field("ブランチ"), "feature/login");
      return at;
    };

    it.each([
      ["runtime_outdated", "update"],
      ["containers_unavailable", "connect"],
      ["machine_stopped", "connect"],
      ["github_not_linked", "link"],
      ["repo_not_in_project", "register"],
    ])("%s で断られたら、理由と次の一手（%s）を出し、書いた内容を残して、押したときだけ同じ内容をもう一度送る", async (reason, next) => {
      const { host, field, start, call } = await refusedBy(reason);
      const sent = () => call.mock.calls.filter(([name]) => name === "session_containers.create").map(([, items]) => items[0]);
      expect(await start()).toHaveLength(1);
      expect(host.querySelector('[role="alert"]')?.textContent).not.toBe("");
      expect(host.querySelector('[data-part="refusal-next"]')?.getAttribute("data-next")).toBe(next);
      expect(field("ブランチ").value).toBe("feature/login");
      await act(async () => {});
      expect(sent()).toHaveLength(1);
      click(buttonNamed(host, "同じ内容でもう一度"));
      await settleAll();
      expect(sent()).toHaveLength(2);
      expect(sent()[1]).toMatchObject({ repository: "acme/web", branch: "feature/login" });
    });

    it.each([
      ["つながっていない", { state: "offline" }, "offline"],
      ["版が古い", { runtime_outdated: true }, "outdated"],
    ])("PC が%s間は「開始」を押せず、直すページを新しいタブで開く。使えるようになると、書いた内容のまま押せる", async (_name, over, block) => {
      const at = (state: Record<string, unknown>) => feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE, ...state })] as never });
      const { host, field, start, arrive, call } = await show(at(over));
      typeInto(field("ブランチ"), "feature/login");
      expect(confirm(host).disabled).toBe(true);
      const fix = host.querySelector<HTMLAnchorElement>(`[data-machine-fix="${block}"]`)!;
      expect([fix.getAttribute("href"), fix.target]).toEqual([`/me/machines?machine=${MACHINE}&item=environment`, "_blank"]);
      await arrive(at({}));
      expect(call.mock.calls.map(([name]) => name)).not.toContain("session_containers.create");
      expect(await start()).toEqual([expect.objectContaining({ machine_id: MACHINE, branch: "feature/login" })]);
    });

    it("別のタブで認証して戻ると、読み直して押せるようになる", async () => {
      let statuses = READY.slice(0, 1);
      const { host } = await show(feedOf({ machines: [machine("acme-pc")] as never }), () => statuses);
      expect(confirm(host).disabled).toBe(true);
      statuses = READY;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(confirm(host).disabled).toBe(false);
    });
  });

  it("必須の認証がそろっていないマシンでは始められず、理由と直すページへのリンクを出す", async () => {
    const { host, start } = await show(feedOf({ machines: [machine("acme-pc")] as never }), () => READY.slice(0, 1));
    const reason = host.querySelector('[data-machine-block="authMissing"]');
    expect(reason?.textContent).toContain("acme-pc: 必須の NDF の認証");
    expect(reason?.querySelector("a")?.getAttribute("href")).toBe("/me/machines?machine=mch_acme-pc&item=auth");
    expect(await start()).toEqual([]);
  });

  it("マシンの NDF の認証を読んでいる間は「開始」を押せず、読み終えて選べるマシンがあれば押して始められる", async () => {
    let finish = () => {};
    const authsRead = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { host, start } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never }), () => READY, () => [], () => null, authsRead);
    const confirm = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "開始");
    expect(confirm()?.disabled).toBe(true);
    await act(async () => {
      finish();
    });
    expect(confirm()?.disabled).toBe(false);
    expect(await start()).toEqual([expect.objectContaining({ machine_id: MACHINE, repository: "acme/web" })]);
  });

  it("前のセッションで NDF の設定が無いと分かったリポジトリでは、セットアップを勧める文を出す", async () => {
    const facts = (ndf: boolean) => feedOf({ containers: [container(SELF, { repository_facts: { ndf, branches: [] } })] as never });
    expect((await show(facts(false))).host.querySelector('[data-part="ndf-missing"]')?.textContent).toContain("NDF のセットアップ");
    expect((await show(facts(true))).host.querySelector('[data-part="ndf-missing"]')).toBeNull();
    expect((await show(feedOf())).host.querySelector('[data-part="ndf-missing"]')).toBeNull();
  });

  it("ブランチの候補を読めないときも、名前を書いて始められる", async () => {
    const { host, field, start } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never }), () => null);
    expect(host.querySelector("datalist")).toBeNull();
    expect(host.querySelector('[data-part="branch-note"]')?.textContent).toContain("名前を入力して始められます");
    typeInto(field("ブランチ"), "feature/login");
    expect(await start()).toEqual([expect.objectContaining({ machine_id: MACHINE, repository: "acme/web", branch: "feature/login" })]);
  });

  describe("ブランチの候補の読み取り", () => {
    // 別の行に分けた形。セッションの一覧では空で、branches を付けて読んだときだけ一覧が返る
    const apart = (branches: readonly string[], over: Record<string, unknown> = {}) => container(SELF, { repository_facts: { ndf: true, branches }, ...over });
    const candidates = (host: HTMLElement) => [...host.querySelectorAll("datalist option")].map((o) => (o as HTMLOptionElement).value);
    const note = (host: HTMLElement) => host.querySelector('[data-part="branch-note"]')?.textContent;
    const machines = [machine("acme-pc", { machine_id: MACHINE })] as never;
    const showWith = (feed: SessionFeed, branchRows: () => Promise<unknown[] | null>) => show(feed, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, branchRows);
    const asked = (call: Awaited<ReturnType<typeof show>>["call"]) => call.mock.calls.filter(([name]) => name === "session_containers.list").map(([, items]) => items);

    it("一覧を分けたセッションでも、branches を付けて 1 回だけ読み、選んだリポジトリのいちばん新しいセッションの候補を出す", async () => {
      const repositories = ["acme/web", "acme/api"].map((github_repo, i) => ({ project_id: PROJECT, github_repo, primary: i === 0 }));
      const read = [
        apart(["old"], { created_at: "2026-01-01T00:00:00.000Z" }),
        apart(["main", "feature/login"], { session_id: TALKING }),
        apart(["api"], { session_id: "ses_api", repository: "acme/api" }),
      ];
      const { host, field, call } = await showWith(feedOf({ machines, repositories: repositories as never, containers: [apart([])] as never }), async () => read);
      expect(candidates(host)).toEqual(["main", "feature/login"]);
      await pick(field("リポジトリ"), "acme/api");
      expect(candidates(host)).toEqual(["api"]);
      expect(asked(call)).toEqual([[{ branches: true }]]);
    });

    it("候補を切っていれば、残りの数と、全部を見るリンクを出す。残りの数が届いていなければ出さない（#4163）", async () => {
      const repositories = ["acme/web", "acme/api"].map((github_repo, i) => ({ project_id: PROJECT, github_repo, primary: i === 0 }));
      const read = [
        apart(["main"], { repository_facts: { ndf: true, branches: ["main"], branches_remaining: 12 } }),
        apart(["api"], { session_id: "ses_api", repository: "acme/api" }),
      ];
      const { host, field } = await showWith(feedOf({ machines, repositories: repositories as never }), async () => read);
      const remaining = () => host.querySelector('[data-part="remaining"]');
      expect(remaining()?.textContent).toContain("12");
      expect(remaining()?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/web/branches/all");
      await pick(field("リポジトリ"), "acme/api");
      expect(candidates(host)).toEqual(["api"]);
      expect(remaining()).toBeNull();
    });

    it("読めなければ、セッションの一覧にある候補を出す", async () => {
      const { host } = await showWith(feedOf({ machines, containers: [apart(["main"])] as never }), async () => null);
      expect(candidates(host)).toEqual(["main"]);
    });

    it("読んでいる間は候補が無いと知らせず、読めて候補が無ければ知らせる", async () => {
      let finish: (rows: unknown[]) => void = () => {};
      const reading = new Promise<unknown[]>((resolve) => (finish = resolve));
      const { host } = await showWith(feedOf({ machines }), () => reading);
      expect(note(host)).not.toContain("名前を入力して始められます");
      await act(async () => finish([]));
      expect(note(host)).toContain("名前を入力して始められます");
    });

    it("ブランチの欄が無いミッションモードでは読まない", async () => {
      const { host, call } = await showWith(feedOf({ projects: [], repositories: [] }), async () => []);
      expect(host.querySelector('[data-part="branch-note"]')).toBeNull();
      expect(asked(call)).toEqual([]);
    });
  });

  it("ブランチを候補に並べ、セッションの名前を付けて始められる", async () => {
    const containers = [container(SELF, { repository_facts: { ndf: true, branches: ["main", "feature/login"] } })];
    const { host, field, start } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never, containers: containers as never }));
    expect([...host.querySelectorAll("datalist option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["main", "feature/login"]);
    expect(field("ブランチ").getAttribute("list")).toBe(host.querySelector("datalist")?.id);
    typeInto(field("セッションの名前"), " ログインの改善 ");
    const [sent] = await start();
    expect(sent).toMatchObject({ name: "ログインの改善" });
    expect(sent).not.toHaveProperty("branch");
    // 当たるシークレットが無ければ、何も出さず、何も送らない
    expect(host.querySelector('[data-part="secrets"]')).toBeNull();
    expect(sent).not.toHaveProperty("secret_ids");
  });

  const SECRETS = [
    { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true },
    { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f402", holder: "user", name: "ACME_API_KEY", kind: "env", delivery: "ask", has_value: true },
    { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f403", holder: "project", name: "ACME_OTHER", kind: "env", delivery: "ask", has_value: true },
    { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f404", holder: "project", name: "ACME_DATABASE_URL", kind: "env", delivery: "always", has_value: false },
  ];

  it("渡るシークレットと値の無い名前を出し、いつも渡すものと選んだものだけを送る", async () => {
    const { host, start } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never }), () => READY, () => SECRETS);
    expect(host.querySelector('[data-part="secrets-given"]')?.textContent).toBe("ACME_REGISTRY_TOKEN ・ チーム");
    expect(host.querySelector('[data-part="secrets-missing"]')?.textContent).toContain("ACME_DATABASE_URL");
    expect(host.querySelector('[data-part="secrets"] [data-part="secrets-risk"]')?.textContent).toContain("AI とコードがすべて読めます");
    const choice = [...host.querySelectorAll('[data-part="secrets-ask"] label')].find((l) => l.textContent?.includes("ACME_API_KEY"));
    expect(choice?.querySelector("input")?.checked).toBe(false);
    click(choice?.querySelector("input"));
    expect(await start()).toEqual([expect.objectContaining({ secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401", "sec_01935b4e-7c2a-7d10-8f3e-00000000f402"] })]);
  });

  it("渡すシークレットが無ければ、渡した値の説明を出さない", async () => {
    const onlyMissing = SECRETS.filter((secret) => !secret.has_value);
    for (const secrets of [[], onlyMissing]) {
      const { host } = await show(feedOf(), undefined, () => secrets);
      expect(host.textContent).not.toContain("渡した値は");
    }
  });

  it("リポジトリを替えると読み直し、前のリポジトリで選んだものを送らない", async () => {
    const repositories = ["acme/web", "acme/api"].map((github_repo, i) => ({ project_id: PROJECT, github_repo, primary: i === 0 }));
    const { host, field, start } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never, repositories: repositories as never }), () => READY, () => SECRETS);
    click(host.querySelector('[data-part="secrets-ask"] input'));
    const select = field("リポジトリ") as unknown as HTMLSelectElement;
    await act(async () => {
      select.value = "acme/api";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(await start()).toEqual([expect.objectContaining({ repository: "acme/api", secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401"] })]);
  });

  it("渡るシークレットを読めなければそう書き、選択を送らずに始められる", async () => {
    const { host, start } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never }), () => READY, () => null);
    expect(host.querySelector('[data-part="secrets-unread"]')).not.toBeNull();
    const [sent] = await start();
    expect(sent).toMatchObject({ repository: "acme/web" });
    expect(sent).not.toHaveProperty("secret_ids");
  });

  it("何も書かずに「このプロジェクトの設定」を開いたら、書きかけを残さない（#2319）", async () => {
    const { host, keep } = await show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never }));
    click(host.querySelector('[data-part="project-settings"]'));
    expect(keep.mock.calls).toEqual([[null]]);
  });

  describe("前のセッションから続ける（#1162）", () => {
    const BEFORE = "ses_01935b4e-7c2a-7d10-8f3e-00000000e403";
    const OTHER_MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
    const handoff = (over: Record<string, unknown> = {}) => ({ machine_id: MACHINE, session_id: BEFORE, short_id: 12, session_name: "ログインの改善", session_state: "stopped", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: "2026-01-02T23:50:00.000Z", received_at: "2026-01-02T23:51:00.000Z", ...over });
    const open = (rows: () => unknown[] | null, over: object = {}, machines: unknown[] = [], draft?: NewSessionDraft) =>
      show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE, ...over }), ...machines] as never }), () => READY, () => [], () => true, Promise.resolve(), () => [], rows, undefined, draft);
    const choose = (host: HTMLElement, name: string) => click(host.querySelector(`[data-handoff="${name}"] input`));

    it("選んだリポジトリの引継ぎ文書を、最後に書いた時刻の新しい順に、名前・短いセッション ID・目的・マシンと並べる。既定は選ばずに始める", async () => {
      const { host, start } = await open(() => [handoff({ name: "old", written_at: "2026-01-01T00:00:00.000Z" }), handoff()]);
      expect([...host.querySelectorAll("[data-handoff]")].map((l) => l.getAttribute("data-handoff"))).toEqual(["organizer-acme", "old"]);
      expect(host.querySelector('[data-handoff="organizer-acme"]')?.textContent).toContain("ログインの改善 S12 ・ ログインの改善を続ける ・ acme-pc");
      const [sent] = await start();
      expect(sent).not.toHaveProperty("continue_from");
    });

    it("引継ぎ文書を切っていたら、残りの数と全部を見る方法を出す。残りの数が無ければ出さない（#4027）", async () => {
      const cut = await open(() => [handoff({ handoffs_remaining: 4 }), handoff({ name: "old" })]);
      const note = (host: HTMLElement) => host.querySelector('[data-part="handoffs"] [data-part="remaining"]')?.textContent;
      expect(note(cut.host)).toContain("ほかに 4 件あります。");
      expect(note(cut.host)).toContain(".ndf/handoff/ の引継ぎ文書を一覧にして");
      const whole = await open(() => [handoff()]);
      expect([whole.host.querySelectorAll("[data-handoff]").length, note(whole.host)]).toEqual([1, undefined]);
    });

    it("選ぶと、前のセッションと文書の名前を送る", async () => {
      const { host, start } = await open(() => [handoff()]);
      choose(host, "organizer-acme");
      expect(await start()).toEqual([expect.objectContaining({ continue_from: { session_id: BEFORE, name: "organizer-acme" } })]);
    });

    it("「このプロジェクトの設定」を開くと選んだ文書も残し、残した書きかけで開き直すと選んだままになる（#2319）", async () => {
      const before = await open(() => [handoff()]);
      choose(before.host, "organizer-acme");
      click(before.host.querySelector('[data-part="project-settings"]'));
      const kept = before.keep.mock.lastCall![0]!;
      const { start } = await open(() => [handoff()], {}, [], kept);
      expect(await start()).toEqual([expect.objectContaining({ continue_from: { session_id: BEFORE, name: "organizer-acme" } })]);
    });

    it("前のセッションが動いていれば停止すると出し、前のマシンがつながっていなければ、つながったときに停止すると出す", async () => {
      const running = await open(() => [handoff({ session_state: "running" })]);
      choose(running.host, "organizer-acme");
      expect(running.host.querySelector('[data-part="handoff-stops"]')?.textContent).toBe("始めると、前のセッション S12 を停止します");
      const away = await open(() => [handoff({ session_state: "running", machine_id: OTHER_MACHINE })], {}, [machine("acme-old", { machine_id: OTHER_MACHINE, state: "offline" })]);
      choose(away.host, "organizer-acme");
      expect(away.host.querySelector('[data-part="handoff-stops"]')?.getAttribute("data-away")).toBe("true");
      const stopped = await open(() => [handoff()]);
      choose(stopped.host, "organizer-acme");
      expect(stopped.host.querySelector('[data-part="handoff-stops"]')).toBeNull();
    });

    it("引継ぎ文書を扱えない nd ランタイムのマシンでは選べず、更新を案内して、選ばずに始める", async () => {
      const { host, start } = await open(() => [handoff()], { handoff: false });
      expect(host.querySelector<HTMLFieldSetElement>('[data-part="handoffs"]')?.disabled).toBe(true);
      expect(host.querySelector('[data-part="handoff-outdated"] [data-machine-fix="outdated"]')).not.toBeNull();
      const [sent] = await start();
      expect(sent).not.toHaveProperty("continue_from");
    });

    it("文書が 1 つも無いか、読めなければ欄を出さず、ふつうに始められる", async () => {
      for (const rows of [() => [], () => null]) {
        const { host, start } = await open(rows);
        expect(host.querySelector('[data-part="handoffs"]')).toBeNull();
        const [sent] = await start();
        expect(sent).toMatchObject({ repository: "acme/web" });
      }
    });
  });

  describe("クラウドの 1 時間の証明（#1008）", () => {
    const CLOUDS = [
      { cloud: "aws", delivery: "always" },
      { cloud: "gcp", delivery: "ask" },
    ];
    const ROLE_SECRET = { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f405", holder: "user", name: "AWS_ROLE_ARN", kind: "env", delivery: "always", has_value: true };
    const open = (over: object = {}, secrets: unknown[] = [], clouds: () => unknown[] | null = () => CLOUDS) => show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE, ...over })] as never }), () => READY, () => secrets, () => true, Promise.resolve(), clouds);

    it("渡るクラウドと選ぶクラウドと権限の注意を出し、いつも渡すものと選んだものだけを送る", async () => {
      const { host, start } = await open();
      expect(host.querySelector('[data-part="clouds-given"]')?.textContent).toBe("AWS");
      expect(host.querySelector('[data-part="clouds-risk"]')).not.toBeNull();
      expect(host.querySelector('[data-part="clouds-outdated"]')).toBeNull();
      const choice = [...host.querySelectorAll('[data-part="clouds-ask"] label')].find((l) => l.textContent?.includes("Google Cloud"));
      expect(choice?.querySelector("input")?.checked).toBe(false);
      click(choice?.querySelector("input"));
      expect(await start()).toEqual([expect.objectContaining({ clouds: ["aws", "gcp"] })]);
    });

    it("同じ名前のシークレットを渡すクラウドには、シークレットを優先すると出す", async () => {
      const { host } = await open({}, [ROLE_SECRET]);
      expect([...host.querySelectorAll('[data-part="clouds-preferred"]')].map((p) => p.textContent)).toEqual([expect.stringContaining("AWS")]);
    });

    it("証明を受け取れない nd ランタイムのマシンでは、更新を案内する", async () => {
      const { host } = await open({ cloud_tokens: false });
      expect(host.querySelector('[data-part="clouds-outdated"]')).not.toBeNull();
    });

    it("設定のあるクラウドが無ければ何も出さず、読めなければそう書いて、選択を送らずに始められる", async () => {
      const none = await open({}, [], () => []);
      expect(none.host.querySelector('[data-part="clouds"]')).toBeNull();
      const unread = await open({}, [], () => null);
      expect(unread.host.querySelector('[data-part="clouds-unread"]')).not.toBeNull();
      const [sent] = await unread.start();
      expect(sent).not.toHaveProperty("clouds");
    });
  });
});

describe("準備のページ", () => {
  const show = async (over: Record<string, unknown>) => {
    const { client, calls } = clientOf({
      "session_containers.list": () => ({ ok: true, items: [container(SELF, over)], next_cursor: null }),
      "session_containers.resume": () => ({ ok: true, item: { session_id: SELF, state: "resuming" } }),
      "session_secrets.list": () => ({ ok: true, items: [], next_cursor: null }),
      "session_clouds.list": () => ({ ok: true, items: [], next_cursor: null }),
    });
    const { host } = render(<SessionPreparing client={client as never} io={screenIo} machineId={MACHINE} sessionId={SELF} />);
    await settleAll();
    const stepOf = (step: string) => host.querySelector<HTMLElement>(`[data-step="${step}"]`)?.dataset["stepState"];
    return { host, stepOf, calls };
  };
  beforeEach(() => {
    Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
  });

  it("失敗したら、段階と直し方を出し、「やり直す」で同じセッションの再開を送る", async () => {
    const { host, stepOf, calls } = await show({ state: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } });
    expect(host.querySelector("h2")!.textContent).toBe("準備に失敗しました");
    expect(stepOf("access")).toBe("failed");
    expect(host.querySelector('[data-part="prep-problem"]')!.textContent).toContain("PC の GitHub のログインが必要です");
    click(buttonNamed(host, "やり直す"));
    await settleAll();
    expect(calls.filter(({ name }) => name === "session_containers.resume").map(({ item }) => item)).toEqual([{ machine_id: MACHINE, session_id: SELF }]);
  });

  it.each([
    [true, "自動で続けます"],
    [false, "「やり直す」を押すと、始められます"],
  ])("ストレージが空くのを待つ間は、失敗と出さず、待てばよいことを出し、「やり直す」を送れる（自動で続く: %s。#4265）", async (resumes, next) => {
    const { host, stepOf, calls } = await show({ state: "failed", step: "container", problem: { code: "storage_low", text: "", waiting: { resumes } } });
    expect(host.querySelector("h2")!.textContent).toBe("始められるのを待っています");
    expect(stepOf("container")).toBe("pending");
    const notice = host.querySelector('[data-part="prep-problem"]')!;
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("頼んだものは残っています");
    expect(notice.textContent).toContain(next);
    expect(host.textContent).not.toContain("失敗");
    click(buttonNamed(host, "やり直す"));
    await settleAll();
    expect(calls.filter(({ name }) => name === "session_containers.resume")).toHaveLength(1);
  });

  it("待っても通らない上限では、失敗として、今の値・上限・減らし方を出す（#4265）", async () => {
    const { host } = await show({ state: "failed", step: "container", problem: { code: "storage_low", text: "", capacity: { now: 95, limit: 90, unit: "GB", reduce: "remove" } } });
    expect(host.querySelector("h2")!.textContent).toBe("準備に失敗しました");
    expect(host.querySelector('[data-part="prep-problem"][role="alert"]')!.textContent).toMatch(/今の値: 95.*上限: 90.*使わないものを削除/u);
  });

  it("「やり直す」で準備が終わったら、会話へ移る（#2802）", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let row = container(SELF, { state: "failed", step: "claude", problem: { code: "claude_failed", text: "" } });
      let conversations: unknown[] = [];
      const { client } = clientOf({
        "session_containers.list": () => ({ ok: true, items: [row], next_cursor: null }),
        "session_containers.resume": () => ({ ok: true, item: { session_id: SELF, state: "resuming" } }),
        "session_secrets.list": () => ({ ok: true, items: [], next_cursor: null }),
        "session_clouds.list": () => ({ ok: true, items: [], next_cursor: null }),
        "local_sessions.list": () => ({ ok: true, items: conversations, next_cursor: null }),
      });
      const { host } = render(
        <>
          <SessionPreparing client={client as never} io={screenIo} machineId={MACHINE} sessionId={SELF} />
          <Where />
        </>,
      );
      await settleAll();
      const before = whereIn(host);
      click(buttonNamed(host, "やり直す"));
      await settleAll();
      row = container(SELF);
      conversations = [{ machine_id: MACHINE, container_id: SELF, session_id: "talk-1", agent_id: null, role: "organizer", started_at: "2026-01-03T00:00:00.000Z", state: { kind: "waiting" } }];
      await act(async () => void vi.advanceTimersByTime(2000));
      await settleAll();
      expect(before).not.toContain("talk-1");
      expect(whereIn(host)).toContain("talk-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Docker のサイドカーの段階は、その段階にいるときだけ出し、クローンの失敗と見せない（#1886）", async () => {
    const failed = await show({ state: "failed", step: "sidecar", problem: { code: "container_failed", text: "docker-daemon.json: Permission denied" } });
    expect([failed.stepOf("repository"), failed.stepOf("sidecar")]).toEqual(["done", "failed"]);
    expect(failed.host.querySelector('[data-part="prep-problem"] pre')!.textContent).toContain("docker-daemon.json");
    // 直し方のヘルプへは、サイドカーの失敗からだけつなぐ（#2837）
    expect(failed.host.querySelector('[data-part="docker-help"]')!.getAttribute("href")).toBe("/help/docker-sidecar");
    expect((await show({ state: "failed", step: "container", problem: { code: "container_failed", text: "" } })).host.querySelector('[data-part="docker-help"]')).toBeNull();
    expect((await show({ state: "preparing", step: "repository" })).stepOf("sidecar")).toBeUndefined();
  });

  it("移動済みのセッションは、準備の途中と見せず、再開を出さない（#2247）", async () => {
    const { host } = await show({ state: "moved" });
    expect(host.querySelector("h2")!.textContent).toBe("このセッションは停止しています");
    expect(host.textContent).not.toContain("初回はイメージの取得に数分かかります");
    expect(buttonNamed(host, "再開")).toBeUndefined();
  });
});

describe("開始のページ", () => {
  const reply = (items: unknown[]) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items, next_cursor: null }] } });
  const show = (feed: SessionFeed, issues: unknown[] | null, cleanup: Partial<SessionCleanup> = {}) => {
    const call = vi.fn(async () => (issues === null ? { kind: "network" } : reply(issues)));
    const onFill = vi.fn();
    const { host } = render(
      <SessionFeedContext value={feed}>
        <SessionCleanupContext value={{ kept: [], discard: () => {}, cancel: () => {}, dismiss: () => {}, ...cleanup }}>
          <SessionStartPanel client={{ call } as never} io={IO as never} machineId={MACHINE} containerId={SELF} onFill={onFill} />
        </SessionCleanupContext>
      </SessionFeedContext>,
    );
    return { host, call, onFill };
  };
  const settle = () => act(async () => {});

  it("未着手の Issue があれば開発を勧め、押すと指示の文を入力欄へ渡すだけで送らない", async () => {
    const { host, call, onFill } = show(feedOf({ containers: [container(SELF)] as never }), [{}, {}]);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("openIssues");
    expect(host.textContent).toContain("未着手の Issue があります（2 件）");
    click(host.querySelector("[data-suggestion]"));
    expect(onFill).toHaveBeenCalledWith("自分が担当者の未着手の Issue を整理して、実行する順番の案を見せてください。確認後に開発を始めてください。");
    click(host.querySelector('[data-other="investigate"]'));
    expect(onFill).toHaveBeenLastCalledWith("次の不具合の原因を調査してください。");
    expect(call.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["issue_candidates.list"]);
  });

  describe("担当者で分けた Issue の数（#2235）", () => {
    // 担当者の絞りごとの答え。1 件目の答えは次のページを持つ
    const showBy = (issues: Record<string, number>, login: string | undefined) => {
      const call = vi.fn(async (_name: string, [item]: { assignee?: string; cursor?: string }[]) => {
        const n = issues[item?.assignee ?? "all"] ?? 0;
        const items = Array.from({ length: item?.cursor === undefined ? Math.min(n, 100) : n - 100 }, () => ({}));
        return { kind: "response", result: { ok: true, results: [{ ok: true, items, next_cursor: item?.cursor === undefined && n > 100 ? "next" : null }] } };
      });
      const onFill = vi.fn();
      const facts = { ndf: true, branches: [], ...(login === undefined ? {} : { github_login: login }) };
      const { host } = render(
        <SessionFeedContext value={feedOf({ containers: [container(SELF, { repository_facts: facts })] as never })}>
          <SessionStartPanel client={{ call } as never} io={IO as never} machineId={MACHINE} containerId={SELF} onFill={onFill} />
        </SessionFeedContext>,
      );
      return { host, onFill };
    };

    it("見出しは本人の担当の数にし、担当者のいない Issue の数と棚卸しの入口を別に出す。100 件を超えても数える", async () => {
      const { host, onFill } = showBy({ "acme-dev": 2, "(none)": 130, all: 200 }, "acme-dev");
      await settle();
      expect(host.querySelector("h2")?.textContent).toBe("未着手の Issue があります（2 件）");
      const note = host.querySelector('[data-part="unassigned"]');
      expect(note?.textContent).toContain("130 件");
      click(note?.querySelector("button") ?? null);
      expect(onFill).toHaveBeenCalledWith(expect.stringContaining("担当者のいない Issue を棚卸しして"));
    });

    it("担当者のいない Issue が無ければ、その行を出さない", async () => {
      const { host } = showBy({ "acme-dev": 2 }, "acme-dev");
      await settle();
      expect(host.querySelector('[data-part="unassigned"]')).toBeNull();
    });

    it("本人の名前を知らせない前の nd ランタイムでは、今までどおり全部を数える", async () => {
      const { host } = showBy({ "acme-dev": 2, "(none)": 3, all: 7 }, undefined);
      await settle();
      expect(host.querySelector("h2")?.textContent).toBe("未着手の Issue があります（7 件）");
      expect(host.querySelector('[data-part="unassigned"]')).toBeNull();
    });
  });

  it("前のセッションから続けたセッションでは、続きから始める文を勧め、押すとフロントで組んだ文を入力欄へ渡すだけで送らない。前のセッションを再開する勧めは出さない（#1162）", async () => {
    const BEFORE = "ses_01935b4e-7c2a-7d10-8f3e-00000000e403";
    const containers = [container(SELF, { continue_from: { session_id: BEFORE, name: "organizer-acme" } }), container(BEFORE, { state: "stopped", short_id: 12 })];
    const { host, onFill } = show(feedOf({ containers: containers as never }), [{}, {}]);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("continued");
    expect(host.querySelector("[data-suggestion]")?.textContent).toContain("前のセッション（S12）の続きから始める");
    click(host.querySelector("[data-suggestion]"));
    expect(onFill).toHaveBeenCalledWith("前のセッション（S12）の引継ぎ文書 .ndf/handoff/organizer-acme.md を読み、「次に実行するコマンド」から続けてください。");
  });

  it("Issue が無ければ相談を勧める", async () => {
    const { host } = show(feedOf({ containers: [container(SELF)] as never }), []);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("noIssues");
  });

  it("NDF の設定が無いリポジトリでは、Issue があってもセットアップを勧める", async () => {
    const { host, onFill } = show(feedOf({ containers: [container(SELF, { repository_facts: { ndf: false, branches: [] } })] as never }), [{}]);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("ndfMissing");
    expect(host.textContent).toContain("このリポジトリは NDF の設定がまだありません");
    click(host.querySelector("[data-suggestion]"));
    expect(onFill).toHaveBeenCalledWith(expect.stringContaining("NDF をセットアップしてください"));
  });

  it("同じリポジトリを別のセッションが実行していれば、そのセッションを開くよう勧める", async () => {
    const other = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
    const discard = vi.fn();
    const { host } = show(feedOf({ containers: [container(SELF), container(other)] as never }), [{}], { discard });
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("runningElsewhere");
    // 押すと、今の空のセッションを片付けることを、押す前に書く
    expect(host.querySelector("[data-suggestion]")?.textContent).toContain("空のセッションは自動で削除します");
    click(host.querySelector("[data-suggestion]"));
    expect(discard).toHaveBeenCalledWith(expect.objectContaining({ session_id: SELF }), expect.objectContaining({ session_id: other }));
  });

  it("停止中のセッションを再開できないマシンなら、押せなくして理由を出す。中断したキューが無ければ、あるとは書かない", async () => {
    const other = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
    const { host } = show(feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE, state: "offline" })] as never, containers: [container(SELF), container(other, { state: "stopped" })] as never }), []);
    await settle();
    const suggestion = host.querySelector<HTMLButtonElement>('[data-suggestion="stopped"]')!;
    expect(suggestion.disabled).toBe(true);
    expect(host.querySelector(`#${CSS.escape(suggestion.getAttribute("aria-describedby")!)}`)?.textContent).toContain("オフライン");
    expect(host.querySelector('[data-part="resume-block"] [data-machine-fix="offline"]')?.getAttribute("href")).toBe(`/me/machines?machine=${MACHINE}&item=environment`);
    expect(host.textContent).toContain("停止中のセッションがあります");
    expect(host.textContent).not.toContain("中断した");
  });

  describe("停止中のセッションの再開（#868・#897）", () => {
    const STOPPED = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
    const ASK = { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "ask", has_value: true };
    const open = async ({ secrets = [] as unknown[], resumed = { ok: true, item: { session_id: STOPPED, state: "resuming" } } as unknown } = {}) => {
      Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
      const items = (rows: unknown[]) => () => ({ ok: true, items: rows, next_cursor: null });
      const { client, calls } = clientOf({ "issue_candidates.list": items([]), "session_secrets.list": items(secrets), "session_clouds.list": items([]), "session_containers.resume": () => resumed });
      const discard = vi.fn();
      const feed = feedOf({ machines: [machine("acme-pc", { machine_id: MACHINE })] as never, containers: [container(SELF), container(STOPPED, { state: "stopped", consultation: null })] as never });
      const { host } = render(
        <SessionFeedContext value={feed}>
          <SessionCleanupContext value={{ kept: [], discard, cancel: () => {}, dismiss: () => {} }}>
            <SessionStartPanel client={client as never} io={screenIo} machineId={MACHINE} containerId={SELF} onFill={vi.fn()} />
            <Where />
          </SessionCleanupContext>
        </SessionFeedContext>,
      );
      await settleAll();
      const press = async (element: Element | null | undefined) => (click(element), await settleAll());
      return { host, discard, press, suggestion: () => host.querySelector('[data-suggestion="stopped"]'), sent: () => calls.filter(({ name }) => name === "session_containers.resume").map(({ item }) => item) };
    };

    it("1 回押すと再開を送り、受け付けられたら今の空のセッションを片付けに回して、準備のページへ移る", async () => {
      const { host, discard, press, suggestion, sent } = await open();
      await press(suggestion());
      expect(sent()).toEqual([{ machine_id: MACHINE, session_id: STOPPED }]);
      expect(discard).toHaveBeenCalledWith(expect.objectContaining({ session_id: SELF }), expect.objectContaining({ session_id: STOPPED }));
      expect(whereIn(host)).toBe(`/m/${MACHINE}/c/${STOPPED}/sessions/${STOPPED}`);
    });

    it("選んで渡すシークレットがあれば先に選ばせ、やめれば何も始めない（#1539）", async () => {
      const { host, discard, press, suggestion, sent } = await open({ secrets: [ASK] });
      await press(suggestion());
      const dialog = () => host.querySelector<HTMLElement>("dialog");
      expect(dialog()!.textContent).toContain("ACME_REGISTRY_TOKEN");
      await press(buttonNamed(dialog()!, "キャンセル"));
      expect([dialog(), sent(), discard.mock.calls]).toEqual([null, [], []]);
      await press(suggestion());
      click(dialog()!.querySelector("input"));
      await press(buttonNamed(dialog()!, "再開"));
      expect(sent()).toEqual([{ machine_id: MACHINE, session_id: STOPPED, secret_ids: [ASK.secret_id] }]);
    });

    it("断られたら、理由を出して今のセッションに残り、片付けない", async () => {
      const { host, discard, press, suggestion } = await open({ resumed: { ok: false, status: 409, reason: "containers_unavailable", message: "" } });
      await press(suggestion());
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(discard).not.toHaveBeenCalled();
      expect(whereIn(host)).toBe("/");
    });
  });

  it("テーマの相談の会話では、別のセッションが同じリポジトリを実行していても、キューの案内と開発の作業の選択肢を出さず、Issue も読まない（#1416）", async () => {
    const other = "ses_01935b4e-7c2a-7d10-8f3e-00000000e402";
    const consultation = { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000f001", web: false, push: null };
    const { host, call } = show(feedOf({ containers: [container(SELF, { consultation }), container(other)] as never }), [{}]);
    await settle();
    expect(host.querySelector("[data-part=start]")).toBeNull();
    expect(host.textContent).not.toContain("別のセッションがキューを実行しています");
    expect(host.querySelector("[data-other]")).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("判定できないときは、分からないと示し、勧める作業を出さない", async () => {
    const { host } = show(feedOf({ containers: [container(SELF)] as never }), null);
    await settle();
    expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("unknown");
    expect(host.querySelector("[data-suggestion]")).toBeNull();
    expect(host.querySelector("[data-other]")).toBeNull();
  });

  // NOTE: 現状固定（#4277 のリファクタリングの前に、入口ごとに何を出すかを固定する）。根拠は仕様でなく今の出力
  describe("入口ごとに出すもの（現状固定）", () => {
    const panel = (containers: unknown[], { guided = false, state = null as unknown } = {}) => {
      const call = vi.fn(async () => reply([{}, {}]));
      const [onFill, cancel] = [vi.fn(), vi.fn()];
      const at = { pathname: "/start", search: "?a=1", state };
      const State = () => <output data-at={JSON.stringify([useLocation().pathname, useLocation().search, useLocation().state])} />;
      const { host } = render(
        <SessionFeedContext value={feedOf({ containers: containers as never })}>
          <SessionCleanupContext value={{ kept: [], discard: () => {}, cancel, dismiss: () => {} }}>
            <SessionStartPanel client={{ call } as never} io={IO as never} machineId={MACHINE} containerId={SELF} onFill={onFill} guided={guided} />
            <State />
          </SessionCleanupContext>
        </SessionFeedContext>,
        {},
        at,
      );
      return { host, call, onFill, cancel, at: () => JSON.parse(host.querySelector("[data-at]")!.getAttribute("data-at")!) as unknown };
    };

    it("テーマから始めたときの文を 1 回だけ入力欄へ入れ、履歴の値を消す。元のセッションは片付けない", async () => {
      const { onFill, cancel, at } = panel([container(SELF)], { state: { fill: "テーマの続き" } });
      await settle();
      expect(onFill.mock.calls).toEqual([["テーマの続き"]]);
      expect(at()).toEqual(["/start", "?a=1", null]);
      expect(cancel).toHaveBeenCalledWith({ machine_id: MACHINE, session_id: SELF });
    });

    it("最初の 1 件の案内と重なる勧めは出さず、ほかの作業だけを出す", async () => {
      const { host } = panel([container(SELF)], { guided: true });
      await settle();
      expect(host.querySelector("[data-part=start]")?.getAttribute("data-situation")).toBe("openIssues");
      expect([...host.querySelectorAll("[data-suggestion], h2")]).toEqual([]);
      expect(host.querySelectorAll("[data-other]")).toHaveLength(4);
    });

    it("一覧に無いセッションでは、何も出さず、Issue も読まない", async () => {
      const { host, call } = panel([]);
      await settle();
      expect(host.querySelector("[data-part=start]")).toBeNull();
      expect(call).not.toHaveBeenCalled();
    });

    it("ミッションのセッションでは、開発の作業の案内を出さず、ミッションの入口を出す", async () => {
      const { host, call } = panel([container(SELF, { consultation: { mission: true } })]);
      await settle();
      expect(host.querySelector("[data-part=start]")).toBeNull();
      expect(host.querySelector("[data-part]")).not.toBeNull();
      expect(call.mock.calls.map((c) => (c as unknown[])[0])).not.toContain("issue_candidates.list");
    });
  });
});
