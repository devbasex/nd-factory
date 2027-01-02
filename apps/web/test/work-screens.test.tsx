import githubDoc from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import plansDoc from "@nd-factory/contracts/generated/dummy/setting_plans.list.json";
import backupDoc from "@nd-factory/contracts/generated/dummy/settings_backups.get.json";
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json";
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json";
import { capacityFor } from "@nd-factory/contracts/capacity";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { machineSettingsPath } from "../src/routes/route-table.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { onStaleReads } from "../src/screens/shared/stale-reads.ts";
import { fillOf } from "../src/screens/work/mission-start.tsx";
import { MyWork } from "../src/screens/work/my-work.tsx";
import { ThemeScreen } from "../src/screens/work/theme.tsx";
import { capacityTextOf, capacityWords } from "./support/capacity.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// ndf-home のリポジトリの登録とテーマ（docs/nd-factory/detail/work-repository.md）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Doc = { normal: Row[]; edge: Row[] };
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const REPOSITORY = { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/old-name", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] };
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });

const frameOf = (solo: boolean): FrameState => ({
  projectNames: new Map(),
  projectTeams: new Map(),
  teams: [{ team_id: TEAM, name: "acme", my_role: "owner", ...(solo ? { solo } : {}) }],
  role: () => "owner",
});

const installation = (over: Row) => ({ ...((githubDoc as unknown as { normal: { items: Row[] }[] }).normal[0]!.items[0] as Row), state: "active", repositories: ["acme/notes", "acme/web"], private_repositories: ["acme/notes"], readers: null, ...over });

async function openWork(handlers: Record<string, (item: Row) => unknown>, frame: FrameState, projectId: string | null = null, reload = () => {}, feed: SessionFeed = NO_FEED, screenIo = io) {
  const { client, calls } = clientOf({ "repositories.list": () => list([REPOSITORY]), "secrets.list": () => list([]), "setting_plans.list": () => list([]), "notification_targets.list": () => list([]), ...handlers });
  const { host } = render(
    <SessionFeedContext value={feed}>
      <MyWork client={client as unknown as RouteClient<"R14">} io={screenIo} frame={frame} projectId={projectId} reload={reload} />
    </SessionFeedContext>,
    {},
    "/me?item=work",
  );
  await settle();
  return { host, calls };
}

async function openTheme(item: Row) {
  const { client } = clientOf({ "themes.get": () => ({ ok: true, item }) });
  const { host } = render(
    <ThemeScreen client={client as unknown as RouteClient<"R24">} io={io} role="unknown" frame={frameOf(true)} self={null} params={{ projectId: PROJECT, themeId: String(item["theme_id"]) }} />,
  );
  await settle();
  return host;
}

beforeEach(() => installLocks());
afterEach(unmountAll);

describe("ndf-home のリポジトリの登録", () => {
  it("1 人だけのチームが無ければ、ほかのチームがあっても、まずそれを作り、枠の一覧を読み直させる", async () => {
    const reloadPlaces = vi.fn();
    const stop = onStaleReads(["teams.list", "projects.list"], reloadPlaces);
    const { host, calls } = await openWork({ "teams.create": () => ({ ok: true, item: { team_id: TEAM } }) }, frameOf(false));
    expect(calls).toEqual([]);
    click(buttonNamed(host, "登録を始める"));
    await settle();
    expect(calls[0]).toMatchObject({ name: "teams.create", item: { name: "ndf-home", solo: true } });
    expect(reloadPlaces).toHaveBeenCalled();
    stop();
  });

  it("private でないリポジトリは選べず理由を出し、private なら読める人の数を見せてから登録する", async () => {
    const reload = vi.fn();
    const { host, calls } = await openWork(
      {
        "github_installations.list": (item) => list([installation(item["readers_of"] === undefined ? {} : { readers: 3 })]),
        "work_repositories.create": () => ({ ok: true, item: { project_id: PROJECT, team_id: TEAM } }),
      },
      frameOf(true),
      null,
      reload,
    );
    const open = host.querySelector<HTMLInputElement>('input[value="acme/web"]')!;
    expect(open.disabled).toBe(true);
    expect(open.closest("label")?.textContent).toContain("非公開（private）でないため、登録できません");
    expect(buttonNamed(host, "登録する")).toBeUndefined();
    click(host.querySelector('input[value="acme/notes"]'));
    await settle();
    expect(host.querySelector('[data-part="readers"]')?.textContent).toContain("3 人");
    click(buttonNamed(host, "登録する"));
    await settle();
    expect(calls.at(-1)).toMatchObject({ name: "work_repositories.create", item: { team_id: TEAM, github_repo: "acme/notes" } });
    expect(reload).toHaveBeenCalled();
  });

  it.each([
    ["中身があれば、つながずに空いている名前で作らせる", false, "create", "ndf-home の印（ndf-home.json）がありません"],
    ["空なら、そのまま使ってよいかを聞いてから登録する", true, "adopt", "example-user/ndf-home は空です"],
  ] as const)("印の無い同じ名前のリポジトリは、%s", async (_name, empty, plan, text) => {
    const { host, calls } = await openWork(
      {
        "ndf_homes.list": () => list([{ github_repo: "example-user/ndf-home", mark: "none", empty, private: true }]),
        "github_installations.list": () => list([]),
        "work_repositories.create": () => ({ ok: true, item: { project_id: PROJECT, team_id: TEAM } }),
      },
      frameOf(true),
    );
    const card = host.querySelector<HTMLElement>('[data-part="ndf-home-plan"]')!;
    expect(card.dataset["plan"]).toBe(plan);
    expect(card.textContent).toContain(text);
    expect(buttonNamed(card, "接続する")).toBeUndefined();
    if (empty) click(buttonNamed(card, "このまま使う"));
    else expect(card.querySelector("input")!.value).toBe("ndf-home-2");
    await settle();
    expect(calls.filter((c) => c.name === "work_repositories.create").map((c) => c.item["github_repo"])).toEqual(empty ? ["example-user/ndf-home"] : []);
  });

  it("選んだ後に公開へ変わっていれば、断られた理由を出す", async () => {
    const { host } = await openWork(
      { "github_installations.list": () => list([installation({ readers: 1 })]), "work_repositories.create": () => ({ ok: false, status: 409, reason: "repository_not_private" }) },
      frameOf(true),
    );
    click(host.querySelector('input[value="acme/notes"]'));
    await settle();
    expect(host.querySelector('[data-part="readers"]')?.textContent).toContain("あなただけです");
    click(buttonNamed(host, "登録する"));
    await settle();
    expect(host.textContent).toContain("GitHub で非公開（private）と確認できないリポジトリは使えません");
  });
});

describe("今の ndf-home と登録の解除", () => {
  const THEMES = { "themes.list": () => (themesListDoc as unknown as Doc).normal[0]! };
  const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
  const session = (n: number, over: Row): Row => ({ machine_id: MACHINE, session_id: `ses_01935b4e-7c2a-7d10-8f3e-00000000e42${n}`, project_id: PROJECT, repository: "acme/notes", name: `考えごと ${n}`, state: "stopped", step: null, unsaved: null, ...over });
  const feedOf = (containers: Row[]): SessionFeed => ({ ...NO_FEED, kind: "ready", machines: [{ machine_id: MACHINE, state: "online", paused: false, containers: "ready", enabled_team_ids: null }], containers }) as unknown as SessionFeed;
  const open = (containers: Row[], over: Record<string, (item: Row) => unknown> = {}) => openWork({ ...THEMES, "work_repositories.delete": () => ({ ok: true, item: { project_id: PROJECT } }), "session_containers.stop": () => ({ ok: true, item: {} }), ...over }, frameOf(true), PROJECT, () => {}, feedOf(containers));
  const dialog = () => document.querySelector("dialog");
  const removals = (calls: { name: string; item: Row }[]) => calls.filter((c) => c.name === "work_repositories.delete").map((c) => c.item);

  it("GitHub の今の名前とリンクを出し、失うものが無ければ確かめずに解除する", async () => {
    const { host, calls } = await open([]);
    expect(host.querySelector('[data-section="work-now"] a')?.getAttribute("href")).toBe("https://github.com/acme/notes");
    click(buttonNamed(host, "登録を解除"));
    await settle();
    expect(dialog()).toBeNull();
    expect(removals(calls)).toEqual([{ project_id: PROJECT, repo_id: REPOSITORY.repo_id }]);
  });

  it("GitHub から読めなくても、登録したときの名前を出して解除できる", async () => {
    const { host, calls } = await open([], { "themes.list": () => ({ ok: false, status: 409, reason: "documents_unreadable" }) });
    expect(host.querySelector('[data-section="work-now"] a')?.textContent).toBe("acme/old-name");
    click(buttonNamed(host, "登録を解除"));
    await settle();
    expect(removals(calls)).toHaveLength(1);
  });

  it("動いているセッションがあれば送らず、理由・名前・止める入口と、push していない変更を出す", async () => {
    const { host, calls } = await open([session(1, { state: "running" }), session(2, { unsaved: { changes: 0, commits: 3, stashes: 0, unknown: false } }), session(3, {}), session(4, { state: "running", project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a012" })]);
    expect(host.querySelector('[data-part="blocking-sessions"]')).toBeNull();
    click(buttonNamed(host, "登録を解除"));
    await settle();
    expect(removals(calls)).toEqual([]);
    const names = (part: string) => [...host.querySelectorAll(`[data-part="${part}"] li a`)].map((a) => a.textContent);
    expect(names("active-sessions")).toEqual(["考えごと 1"]);
    expect(names("unpushed-sessions")).toEqual(["考えごと 2"]);
    expect(host.querySelector('[data-part="unpushed"]')?.textContent).toContain("push していないコミット 3 件");
    click(buttonNamed(host, "停止"));
    await settle();
    expect(calls.at(-1)).toMatchObject({ name: "session_containers.stop", item: { machine_id: MACHINE, session_id: session(1, {})["session_id"] } });
  });

  it("止めてあるセッションとシークレットがあれば、失うものを具体的に確かめてから解除する", async () => {
    const { host, calls } = await open([session(1, { stop_left: { unpushed: [{ repository: "notes", branch: "mission/1", reason: "rejected" }], runs: [] } })], { "secrets.list": () => list([{ name: "NOTES_TOKEN" }]) });
    click(buttonNamed(host, "登録を解除"));
    await settle();
    expect(removals(calls)).toEqual([]);
    expect(dialog()?.querySelector('[data-part="lost-sessions"]')?.textContent).toMatch(/考えごと 1.*mission\/1/);
    expect(dialog()?.querySelector('[data-part="lost-secrets"]')?.textContent).toContain("NOTES_TOKEN");
    click(buttonNamed(dialog()!, "登録を解除"));
    await settle();
    expect(removals(calls)).toHaveLength(1);
  });

  it("サーバーが動いているセッションで断ったら、その理由を出す", async () => {
    const { host } = await open([], { "work_repositories.delete": () => ({ ok: false, status: 409, reason: "sessions_not_stopped" }) });
    click(buttonNamed(host, "登録を解除"));
    await settle();
    expect(host.querySelector('[data-section="work-now"] [role="alert"]')?.textContent).toContain("動いているセッションがあるため");
  });
});

describe("設定の控えの状態", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const backup = (state: string, written_at: string | null = "2026-01-02T03:04:00.000Z", commit = COMMIT) => ({ ok: true, item: { ...((backupDoc as unknown as { normal: { item: Row }[] }).normal[0]!.item), commit, backup: { state, written_at } } });
  const open = (get: () => unknown, over: Record<string, (item: Row) => unknown> = {}) =>
    openWork({ "themes.list": () => (themesListDoc as unknown as Doc).normal[0]!, "settings_backups.get": get, ...over }, frameOf(true), PROJECT);
  const section = (host: HTMLElement) => host.querySelector('[data-section="work-backup"]');
  const stateOf = (host: HTMLElement) => section(host)?.querySelector("[data-backup-state]")?.getAttribute("data-backup-state");
  const dialog = () => document.querySelector("dialog");
  const sent = (calls: { name: string; item: Row }[]) => calls.filter((c) => c.name === "settings_backups.overwrite").map((c) => c.item);
  const OVERWRITE = "こちらで上書きする";

  it("ndf-home を登録する前は、控えを読まない", async () => {
    const { host, calls } = await openWork({}, frameOf(false));
    expect(section(host)).toBeNull();
    expect(calls).toEqual([]);
  });

  it.each(["pending", "written"])("%s なら、状態と書いた時刻だけを出し、上書きの入口を出さない", async (state) => {
    const { host } = await open(() => backup(state));
    expect(stateOf(host)).toBe(state);
    expect(section(host)?.querySelector("time")?.getAttribute("datetime")).toBe("2026-01-02T03:04:00.000Z");
    expect(buttonNamed(host, OVERWRITE)).toBeUndefined();
  });

  it("1 度も書いていなければ、時刻を出さない", async () => {
    const { host } = await open(() => backup("pending", null));
    expect(stateOf(host)).toBe("pending");
    expect(section(host)?.querySelector("time")).toBeNull();
  });

  it("止まった控えは、確かめてから、見た控えのコミットで上書きし、状態を読み直す", async () => {
    let state = "stopped";
    const { host, calls } = await open(() => backup(state), { "settings_backups.overwrite": () => ((state = "pending"), { ok: true, item: { project_id: PROJECT } }) });
    expect(section(host)?.textContent).toContain("ほかで変わった控えがあります");
    // 選ぶまでは、差分も出さず、どちらの操作も呼ばない
    expect(buttonNamed(host, "取り込む")).toBeDefined();
    expect(host.querySelector("[data-difference]")).toBeNull();
    expect(calls.filter((c) => /^settings_backups\.(?!get)|^setting_plans\.(?!list)/.test(c.name))).toEqual([]);
    click(buttonNamed(host, OVERWRITE));
    expect(sent(calls)).toEqual([]);
    click(buttonNamed(dialog()!, OVERWRITE));
    await settle();
    expect(sent(calls)).toEqual([expect.objectContaining({ project_id: PROJECT, commit: COMMIT })]);
    expect(stateOf(host)).toBe("pending");
    // 上書きを選んだ控えの差分は、書かれるまでの間も勧めない
    expect(host.querySelector("[data-difference]")).toBeNull();
  });

  it("見た後に控えが変わって断られたら、理由を出し、読み直したコミットでもう一度選べる", async () => {
    const NEXT = "f".repeat(40);
    let commit = COMMIT;
    const { host, calls } = await open(() => backup("stopped", null, commit), { "settings_backups.overwrite": () => ((commit = NEXT), { ok: false, status: 409, reason: "state_mismatch" }) });
    for (const _ of [1, 2]) {
      click(buttonNamed(host, OVERWRITE));
      click(buttonNamed(dialog()!, OVERWRITE));
      await settle();
    }
    expect(section(host)?.querySelector('[role="alert"]')?.textContent).toContain("上書きしませんでした");
    expect(sent(calls).map((item) => item["commit"])).toEqual([COMMIT, NEXT]);
  });

  it("読む間に登録を解除していれば、見出しごと出さない", async () => {
    const { host } = await open(() => ({ ok: false, status: 404, reason: "not_found" }));
    expect(section(host)).toBeNull();
  });

  it("つながらず写しも無ければ、その旨だけを出す", async () => {
    const { host } = await openWork({ "themes.list": () => (themesListDoc as unknown as Doc).normal[0]! }, frameOf(true), PROJECT, undefined, undefined, { ...io, online: () => false });
    expect(section(host)?.textContent).toBe("設定の控えオンラインになると表示できます");
  });

  const FEED = { ...NO_FEED, kind: "ready", machines: [{ machine_id: "mch_a", state: "offline" }], repositories: [{ project_id: PROJECT, github_repo: "acme/ndf-home" }] } as unknown as SessionFeed;
  const openWith = (get: () => unknown, feed: SessionFeed) => openWork({ "themes.list": () => (themesListDoc as unknown as Doc).normal[0]!, "settings_backups.get": get }, frameOf(true), PROJECT, undefined, feed);

  it.each([
    ["repository_not_private", "visibility", "/settings"],
    ["documents_unreadable", "app", "/settings/installations"],
  ])("%s で控えを読めなければ、理由と、GitHub で確かめる一手を出す", async (reason, next, path) => {
    const { host } = await openWith(() => ({ ok: false, status: 409, reason }), FEED);
    const link = section(host)?.querySelector(`[data-next="${next}"] a`);
    expect(link?.getAttribute("href")).toMatch(new RegExp(`^https://github\\.com/[^/]+/[^/]+${path}$`));
  });

  it("まだ書いていない控えがあって PC がつながっていなければ、理由と接続の確認を出す", async () => {
    const { host } = await openWith(() => backup("pending"), FEED);
    expect(section(host)?.querySelector('[data-part="machine-offline"]')?.textContent).toContain("PC に接続できません");
    unmountAll();
    const written = await openWith(() => backup("written"), FEED);
    expect(section(written.host)?.querySelector('[data-part="machine-offline"]')).toBeNull();
  });

  const pcs = (...machines: [state: string, settings_backup: boolean | undefined][]) =>
    ({ ...FEED, machines: machines.map(([state, settings_backup], n) => ({ machine_id: `mch_${n}`, name: `acme-pc-${n}`, state, settings_backup })) }) as unknown as SessionFeed;
  const outdated = (host: HTMLElement) => section(host)?.querySelector('[data-part="backup-outdated"]') ?? null;

  it("つながっている PC があり、控えを書ける PC が 1 台も無ければ、更新が要ることと、更新する所を出す", async () => {
    const { host } = await openWith(() => backup("pending", null), pcs(["online", false], ["offline", false]));
    expect(outdated(host)?.textContent).toContain("nd ランタイムが古いため");
    expect(outdated(host)?.querySelector('[data-next="update"] a')?.getAttribute("href")).toBe(machineSettingsPath(undefined));
    expect(section(host)?.querySelector('[data-part="machine-offline"]')).toBeNull();
  });

  it.each<[string, string, SessionFeed]>([
    ["つながっている PC が書ける", "pending", pcs(["online", true], ["online", false])],
    ["書ける PC がつながっていない", "pending", pcs(["online", false], ["offline", true])],
    ["書けるか分からない PC がある", "pending", pcs(["online", undefined])],
    ["控えを書いてある", "written", pcs(["online", false])],
    ["控えが止まっている", "stopped", pcs(["online", false])],
  ])("%s ときは、更新が要る表示を出さない", async (_name, state, feed) => {
    const { host } = await openWith(() => backup(state), feed);
    expect(stateOf(host)).toBe(state);
    expect(outdated(host)).toBeNull();
  });

  it("つながっている PC が無ければ、書けない PC だけでも、更新でなく接続の確認を出す", async () => {
    const { host } = await openWith(() => backup("pending"), pcs(["offline", false]));
    expect(outdated(host)).toBeNull();
    expect(section(host)?.querySelector('[data-part="machine-offline"]')?.textContent).toContain("PC に接続できません");
    expect(section(host)?.querySelector('[data-part="machine-offline"] [data-next="connect"] a')).not.toBeNull();
  });

  it("上書きをほかの理由で断られたら、その理由を出す", async () => {
    const { host } = await open(() => backup("stopped"), { "settings_backups.overwrite": () => ({ ok: false, status: 409, reason: "repository_not_private" }) });
    click(buttonNamed(host, OVERWRITE));
    click(buttonNamed(dialog()!, OVERWRITE));
    await settle();
    expect(section(host)?.querySelector('[role="alert"]')?.textContent).toContain("非公開（private）と確認できないリポジトリは使えません");
    expect(section(host)?.querySelector('[data-part="refusal-next"]')?.getAttribute("data-next")).toBe("visibility");
  });

  it("止まった控えに次にすることを 2 つ並べ、「取り込む」で差分を出した後は「こちらで上書きする」だけを残す", async () => {
    const { host } = await open(() => backup("stopped"));
    const buttons = () => [...section(host)!.querySelectorAll("button")].map((e) => e.textContent).slice(0, 2);
    expect(buttons()).toEqual(["取り込む", OVERWRITE]);
    click(buttonNamed(host, "取り込む"));
    expect(buttons()[0]).toBe(OVERWRITE);
    expect(host.querySelector("[data-difference]")).not.toBeNull();
  });

  it("控えを読めなければ、状態の代わりに理由を出す", async () => {
    const { host } = await open(() => ({ ok: false, status: 409, reason: "repository_not_private" }));
    expect(stateOf(host)).toBeUndefined();
    expect(section(host)?.querySelector('[data-reason="repository_not_private"]')).not.toBeNull();
  });
});

describe("控えからの取り込み", () => {
  const ITEM = (backupDoc as unknown as { normal: { item: Row }[] }).normal[0]!.item;
  const PLAN = (plansDoc as unknown as { edge: { items: Row[] }[] }).edge.flatMap(({ items }) => items).find((plan) => plan["session_id"] === undefined)! as Row & { changes: Row[] };
  const target = (n: number) => ({ destination_id: `dst_01935b4e-7c2a-7d10-8f3e-00000000f30${n}`, kind: "slack", last4: `ab0${n}`, show_details: false, digest: false, digest_hours: [9] });
  type World = { backup: Row; plans: Row[] };

  // サーバーの状態を持つ作り物。案を作ると案の一覧に出て、確定すると変更の状態が変わる
  async function open(over: Partial<World>, handlers: Record<string, (item: Row) => unknown> = {}) {
    const world: World = { backup: { ...ITEM, project_id: PROJECT, backup: { state: "pending", written_at: null } }, plans: [], ...over };
    const opened = await openWork(
      {
        "themes.list": () => (themesListDoc as unknown as Doc).normal[0]!,
        "settings_backups.get": () => ({ ok: true, item: world.backup }),
        "setting_plans.list": () => list(world.plans),
        "setting_plans.import": () => ((world.plans = [PLAN]), { ok: true, item: { plan_id: PLAN["plan_id"], refused: [], secrets: [] } }),
        "setting_plans.apply": (item) => {
          world.plans = world.plans.map((plan) => ({ ...plan, changes: (plan["changes"] as Row[]).map((change, index) => (index === item["index"] ? { ...change, state: "applied" } : change)) }));
          return { ok: true, item: { plan_id: item["plan_id"], index: item["index"] } };
        },
        "settings_backups.complete_import": () => ((world.backup = { ...world.backup, backup: { state: "pending", written_at: null }, differences: [], secrets: [] }), { ok: true, item: { project_id: PROJECT } }),
        ...handlers,
      },
      frameOf(true),
      PROJECT,
    );
    const sent = (name: string) => opened.calls.filter((c) => c.name === name).map((c) => c.item);
    return { ...opened, world, sent };
  }
  const submit = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => /^選んだ \d+ 件を取り込む/.test(button.textContent ?? ""));
  const confirm = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => button.textContent?.startsWith("確定する"));
  const change = (host: HTMLElement, kind: string) => host.querySelector(`[data-change="${kind}"]`)!;
  const choose = (host: HTMLElement, teamId: string) => {
    const select = change(host, "project_create").querySelector("select")!;
    act(() => {
      select.value = teamId;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };
  const stopped = { ...ITEM, project_id: PROJECT };

  it("別のサーバーの控えをつなぐと差分が出て、選んだ項目だけを、見たコミットで案にする", async () => {
    const { host, sent } = await open({});
    expect([...host.querySelectorAll("[data-difference]")].map((row) => row.getAttribute("data-difference"))).toEqual(["ndf_user/0", "account/0", "teams/0", "projects/0"]);
    expect(host.querySelector('[data-difference="ndf_user/0"]')?.textContent).toContain("run.repairs: なし → 3");
    expect(host.querySelector('[data-difference="projects/0"]')?.textContent).toContain("acme-sales");
    click(host.querySelector('[data-difference="teams/0"] input'));
    click(submit(host));
    await settle();
    expect(sent("setting_plans.import")).toEqual([
      { commit: ITEM["commit"], items: [{ file: "ndf_user", index: 0 }, { file: "account", index: 0 }, { file: "projects", index: 0 }], idempotency_key: expect.any(String) },
    ]);
    expect(host.querySelector('[data-part="import-plan"]')).not.toBeNull();
  });

  it("シークレットは名前だけを、取り込めない項目は理由だけを出す", async () => {
    const files = (ITEM["files"] as Row[]).map((file) => (file["file"] === "teams" ? { file: "teams", state: "refused", reason: "not_json" } : file));
    const { host } = await open({ backup: { ...stopped, backup: { state: "pending", written_at: null }, files, refused: [{ file: "ndf_user", index: 1, reason: "secret_like", key: null }] } });
    expect([...host.querySelectorAll('[data-part="import-secrets"] li')].map((li) => li.textContent)).toEqual(["NPM_TOKEN"]);
    expect([...host.querySelectorAll('[data-part="import-refused"] li')].map((li) => li.textContent)).toEqual(["チーム: ファイルの形式が正しくありません", "ndf設定 の 2 番目: 秘密の値のような文字が含まれています"]);
  });

  it("アカウントグループが当たらないシークレットには、登録するときに選ぶことを添える", async () => {
    const secret = (ITEM["secrets"] as Row[])[0]!;
    const { host } = await open({ backup: { ...stopped, backup: { state: "pending", written_at: null }, secrets: [secret, { ...secret, index: 1, account_group: "choose" }] } });
    const [plain, choose] = [...host.querySelectorAll('[data-part="import-secrets"] li')].map((li) => li.textContent);
    expect(plain).toBe("NPM_TOKEN");
    expect(choose).toMatch(/^NPM_TOKEN.*アカウントグループを選/);
  });

  it("案は選んだ変更だけを確定し、プロジェクトは本人がチームを選ぶまで送らない", async () => {
    const { host, sent } = await open({ plans: [PLAN] });
    expect(confirm(host)?.textContent).toContain("1 件");
    click(change(host, "ndf_user_setting").querySelector("input"));
    expect(confirm(host)?.disabled).toBe(true);
    choose(host, TEAM);
    click(confirm(host));
    await settle();
    expect(sent("setting_plans.apply")).toEqual([expect.objectContaining({ plan_id: PLAN["plan_id"], index: 1, change: { ...(PLAN.changes[1]!["change"] as Row), team_id: TEAM } })]);
    // 止まった控えでなければ、取り込みの終わりは知らせない
    expect(sent("settings_backups.complete_import")).toEqual([]);
    expect(change(host, "project_create").getAttribute("data-state")).toBe("applied");
  });

  it("通知の受け取り方は、どの通知先に当てるかを本人が選んだものだけを送る", async () => {
    const changes = [1, 2].map((n) => ({ change: { kind: "notification_target", destination_id: target(n).destination_id, show_details: true, digest: true, digest_hours: [9] }, before: { show_details: false, digest: false, digest_hours: [9] }, names: { team: null, project: null, machine: null }, state: "open" }));
    const { host, sent } = await open({ plans: [{ ...PLAN, changes }] }, { "notification_targets.list": () => list([target(1), target(2)]) });
    expect(confirm(host)?.disabled).toBe(true);
    const second = [...host.querySelectorAll('[data-change="notification_target"]')].find((row) => row.textContent?.includes("ab02"))!;
    click(second.querySelector("input"));
    click(confirm(host));
    await settle();
    expect(sent("setting_plans.apply").map((item) => item["index"])).toEqual([1]);
  });

  it("止まった控えは「取り込む」で差分を出し、1 件ずつ確定した後に取り込みを終える", async () => {
    const { host, calls, sent } = await open({ backup: stopped });
    click(buttonNamed(host, "取り込む"));
    click(submit(host));
    await settle();
    choose(host, TEAM);
    click(confirm(host));
    await settle();
    expect(sent("setting_plans.apply").map((item) => item["index"])).toEqual([0, 1]);
    expect(sent("settings_backups.complete_import")).toEqual([{ project_id: PROJECT, commit: ITEM["commit"] }]);
    expect(calls.findLastIndex((c) => c.name === "setting_plans.apply")).toBeLessThan(calls.findIndex((c) => c.name === "settings_backups.complete_import"));
    expect(host.querySelector("[data-backup-state]")?.getAttribute("data-backup-state")).toBe("pending");
    expect(sent("settings_backups.overwrite")).toEqual([]);
  });

  it("取り込んでいないものが残っていれば、控えは止まったままで、残りの選び方を知らせる", async () => {
    const { host } = await open({ backup: stopped, plans: [PLAN] }, { "settings_backups.complete_import": () => ({ ok: false, status: 409, reason: "settings_backup_not_imported" }) });
    click(confirm(host));
    await settle();
    expect(host.querySelector('[data-part="finish-note"]')?.textContent).toContain("まだ取り込んでいないものがある");
    expect(host.querySelector("[data-backup-state]")?.getAttribute("data-backup-state")).toBe("stopped");
    expect(buttonNamed(host, "こちらで上書きする")).toBeDefined();
  });

  it("確定が断られたら、残りを送らず、取り込みも終えない", async () => {
    const { host, sent } = await open({ backup: stopped, plans: [PLAN] }, { "setting_plans.apply": () => ({ ok: false, status: 409, reason: "state_mismatch" }) });
    choose(host, TEAM);
    click(confirm(host));
    await settle();
    expect(sent("setting_plans.apply")).toHaveLength(1);
    expect(sent("settings_backups.complete_import")).toEqual([]);
    expect(host.querySelector('[data-part="apply-note"][role="alert"]')).not.toBeNull();
    // 差分へ戻って選び直せる
    click(buttonNamed(host, "項目を選び直す"));
    click(buttonNamed(host, "取り込む"));
    expect(submit(host)).toBeDefined();
  });

  it("残っているものが無い止まった控えは、「取り込む」だけで取り込みを終える", async () => {
    const { host, sent } = await open({ backup: { ...stopped, differences: [], secrets: [] } });
    click(buttonNamed(host, "取り込む"));
    await settle();
    expect(sent("settings_backups.complete_import")).toHaveLength(1);
  });

  it("案に入れなかった項目は、選んだときの見出しと理由だけを出す", async () => {
    const { host } = await open({}, { "setting_plans.import": () => ({ ok: true, item: { plan_id: null, refused: [{ file: "projects", index: 0, change: null, reason: "repository_not_allowed" }], secrets: [] } }) });
    click(submit(host));
    await settle();
    expect(host.querySelector('[data-part="import-left"] li')?.textContent).toMatch(/acme-web.*このリポジトリは登録できません/);
    expect(host.querySelector('[data-part="import-plan"]')).toBeNull();
  });

  it("上限で案に入れなかった項目が続いたら、終わりの行に、今の値・上限・減らし方を 1 回だけ出す", async () => {
    const capacity = capacityFor("setting_import_changes", 12, 10);
    const refused = [0, 1].map((index) => ({ file: "teams", index, change: "team_create", reason: "too_many_changes", capacity }));
    const { host } = await open({}, { "setting_plans.import": () => ({ ok: true, item: { plan_id: null, refused, secrets: [] } }) });
    click(submit(host));
    await settle();
    const rows = [...host.querySelectorAll('[data-part="import-left"] li')];
    expect(rows.map(capacityTextOf)).toEqual([undefined, capacityWords(capacity)]);
  });

  it("見た後に控えが進んで断られたら、理由を出し、読み直した控えのコミットで選び直せる", async () => {
    const NEXT = "f".repeat(40);
    let commit = String(ITEM["commit"]);
    const { host, sent } = await open({}, {
      "settings_backups.get": () => ({ ok: true, item: { ...stopped, backup: { state: "pending", written_at: null }, commit } }),
      "setting_plans.import": () => ((commit = NEXT), { ok: false, status: 409, reason: "state_mismatch" }),
    });
    for (const _ of [1, 2]) {
      click(submit(host));
      await settle();
    }
    expect(host.querySelector('[data-part="import-note"]')?.textContent).toContain("控えの状態が変わったため");
    expect(sent("setting_plans.import").map((item) => item["commit"])).toEqual([ITEM["commit"], NEXT]);
  });

  it("このサーバーが書いた控えとの違いが、まだ書いていない自分の変更だけなら、差分を勧めない", async () => {
    const written_at = (ITEM["files"] as Row[])[0]!["written_at"];
    const { host } = await open({ backup: { ...stopped, backup: { state: "pending", written_at } } });
    expect(host.querySelector("[data-difference]")).toBeNull();
  });
});

describe("別のリポジトリへの変更", () => {
  const NEXT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a0f3";
  const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
  const session = (state: string): Row => ({ machine_id: MACHINE, session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e421", project_id: PROJECT, repository: "acme/notes", name: "考えごと", state, step: null, unsaved: null });
  const feedOf = (containers: Row[]): SessionFeed => ({ ...NO_FEED, kind: "ready", machines: [{ machine_id: MACHINE, state: "online", paused: false, containers: "ready", enabled_team_ids: null }], containers }) as unknown as SessionFeed;
  const frame = (): FrameState => ({ ...frameOf(true), projectTeams: new Map([[PROJECT, TEAM]]) });
  const open = (containers: Row[], over: Record<string, (item: Row) => unknown> = {}) =>
    openWork(
      {
        "themes.list": () => (themesListDoc as unknown as Doc).normal[0]!,
        "ndf_homes.list": () => list([{ github_repo: "acme/notes", mark: "current", empty: false, private: true }, { github_repo: "acme/ndf-home-2", mark: "current", empty: false, private: true }]),
        "github_installations.list": () => list([installation({ repositories: ["acme/notes", "acme/web", "acme/plans"], private_repositories: ["acme/notes", "acme/plans"], readers: 1 })]),
        "work_repositories.update": () => ({ ok: true, item: { project_id: NEXT, new_repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a022" } }),
        ...over,
      },
      frame(),
      PROJECT,
      () => {},
      feedOf(containers),
    );
  const changes = (calls: { name: string; item: Row }[]) => calls.filter((c) => c.name === "work_repositories.update").map((c) => c.item);
  const choose = async (host: HTMLElement) => {
    click(buttonNamed(host, "別のリポジトリに変更"));
    await settle();
  };

  it("今の ndf-home を候補に出さず、印のある別のものにつなぐ", async () => {
    const { host, calls } = await open([]);
    expect(host.querySelector('[data-part="home-change"]')).toBeNull();
    await choose(host);
    expect(host.querySelector('[data-part="ndf-home-plan"]')?.textContent).toContain("acme/ndf-home-2");
    expect(host.querySelector<HTMLInputElement>('input[value="acme/notes"]')?.closest("label")?.textContent).toContain("今の ndf-home のため、選べません");
    click(buttonNamed(host, "接続する"));
    await settle();
    expect(changes(calls)).toEqual([{ project_id: PROJECT, repo_id: REPOSITORY.repo_id, github_repo: "acme/ndf-home-2" }]);
  });

  it("今あるものから選んで変えられ、断られたら理由を出す", async () => {
    const { host, calls } = await open([], { "work_repositories.update": () => ({ ok: false, status: 409, reason: "repository_not_private" }) });
    await choose(host);
    click(host.querySelector('input[value="acme/plans"]'));
    await settle();
    click(buttonNamed(host, "このリポジトリに変更"));
    await settle();
    expect(changes(calls)).toMatchObject([{ github_repo: "acme/plans" }]);
    expect(host.textContent).toContain("GitHub で非公開（private）と確認できないリポジトリは使えません");
  });

  it("動いているセッションがあれば、選ぶ所を開かず、理由と止める入口を出す", async () => {
    const { host, calls } = await open([session("running")]);
    await choose(host);
    expect(host.querySelector('[data-part="home-change"]')).toBeNull();
    expect(host.querySelector('[data-part="active-sessions"]')?.textContent).toContain("動いているセッションがあるため");
    expect(buttonNamed(host, "停止")).toBeDefined();
    expect(changes(calls)).toEqual([]);
  });

  it("失うものがあれば、変更の題と失うものの名前で確かめてから変える", async () => {
    const { host, calls } = await open([session("stopped")], { "secrets.list": () => list([{ name: "NOTES_TOKEN" }]) });
    await choose(host);
    click(buttonNamed(host, "接続する"));
    await settle();
    expect(changes(calls)).toEqual([]);
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toMatch(/別のリポジトリに変更しますか.*考えごと.*NOTES_TOKEN/);
    click(buttonNamed(dialog, "別のリポジトリに変更"));
    await settle();
    expect(changes(calls)).toHaveLength(1);
  });
});

describe("テーマの一覧", () => {
  const open = (reply: Row) => openWork({ "themes.list": () => reply }, frameOf(true), PROJECT);

  it("テーマと、まだテーマにしていないフォルダを並べる", async () => {
    const { host } = await open((themesListDoc as unknown as Doc).normal[0]!);
    expect([...host.querySelectorAll("[data-theme]")].map((e) => e.getAttribute("data-theme"))).toEqual(["support/theme.md", "onboarding/theme.md"]);
    expect(host.querySelector("[data-theme] a")?.getAttribute("href")).toMatch(new RegExp(`^/p/${PROJECT}/themes/thm_`));
    expect(host.querySelector("[data-folder] a")?.getAttribute("href")).toBe(`/p/${PROJECT}/docs?path=memo%2FREADME.md`);
    expect(host.querySelector('[data-part="exposed"]')).toBeNull();
  });

  it("private でなくなったら警告し、ID の無いテーマと出していない数を伝える", async () => {
    const { host } = await open((themesListDoc as unknown as Doc).edge[0]!);
    expect(host.querySelector('[data-part="exposed"]')?.textContent).toContain("acme/notes");
    expect(host.querySelector("[data-theme]")?.textContent).toContain("正しい ID が無い");
    expect(host.querySelector("[data-theme] a")?.getAttribute("href")).toContain("/docs?path=support%2Ftheme.md");
    expect(host.textContent).toContain("ほかに 3 件あります");
    expect(host.textContent).toContain("一部だけを受け取りました");
  });
});

describe("テーマ", () => {
  it("決まった順に節を並べ、欠けた節は「まだありません」と出し、文書を文書ビューアで開く", async () => {
    const host = await openTheme((themesGetDoc as unknown as { normal: { item: Row }[] }).normal[0]!.item);
    expect([...host.querySelectorAll("[data-section]")].map((s) => s.getAttribute("data-section"))).toEqual(["aim", "decisions", "undecided", "next", "handed", "documents"]);
    expect(host.querySelector('[data-section="handed"]')?.textContent).toBe("渡したものまだありません");
    expect(host.querySelector('[data-section="decisions"]')?.textContent).toContain("理由: 誤った返事を出したときの影響が大きい");
    expect(host.querySelector('[data-section="documents"] a')?.getAttribute("href")).toBe(`/p/${PROJECT}/docs?path=support%2Fsurvey.md`);
  });

  it("決まった見出しに当たらない節も、落とさずに出す", async () => {
    const host = await openTheme((themesGetDoc as unknown as { edge: { item: Row }[] }).edge[0]!.item);
    expect([...host.querySelectorAll('[data-section="other"] h2')].map((h) => h.textContent)).toEqual(["メモ", "参考"]);
    expect(host.querySelector('[data-part="exposed"]')).not.toBeNull();
  });
});

describe("ミッションのセッションへ渡す文（#1596）", () => {
  it("準備の場所へ渡した文だけを、会話の入力欄へ入れる。無いか形が違えば入れない", () => {
    expect(fillOf({ fill: "テーマの続きを考えます" })).toBe("テーマの続きを考えます");
    expect(fillOf({ fill: "" })).toBeNull();
    expect(fillOf({ fill: 1 })).toBeNull();
    expect(fillOf(null)).toBeNull();
    expect(fillOf({ showList: true })).toBeNull();
  });
});
