import githubDoc from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import backupDoc from "@nd-factory/contracts/generated/dummy/settings_backups.get.json";
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json";
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { onStaleReads } from "../src/screens/shared/stale-reads.ts";
import { fillOf } from "../src/screens/work/mission-start.tsx";
import { MyWork } from "../src/screens/work/my-work.tsx";
import { ThemeScreen } from "../src/screens/work/theme.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// ndf-home のリポジトリの登録とテーマ（docs/nd-factory/detail/work-repository.md）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Doc = { normal: Row[]; edge: Row[] };
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const REPOSITORY = { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/old-name", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] };
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });

// 端末のデータの口の作り物。写しは持たず、書き込みの記録だけを受ける
const DEVICE = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
};

const io = {
  online: () => true,
  readTime: async () => null,
  device: DEVICE,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

const frameOf = (solo: boolean): FrameState => ({
  projectNames: new Map(),
  projectTeams: new Map(),
  teams: [{ team_id: TEAM, name: "acme", my_role: "owner", ...(solo ? { solo } : {}) }],
  role: () => "owner",
});

function clientOf(handlers: Record<string, (item: Row) => unknown>) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [handlers[name]!(items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  };
  return { client, calls };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};

const installation = (over: Row) => ({ ...((githubDoc as unknown as { normal: { items: Row[] }[] }).normal[0]!.items[0] as Row), state: "active", repositories: ["acme/notes", "acme/web"], private_repositories: ["acme/notes"], readers: null, ...over });

async function openWork(handlers: Record<string, (item: Row) => unknown>, frame: FrameState, projectId: string | null = null, reload = () => {}, feed: SessionFeed = NO_FEED, isBackupOn = false) {
  const { client, calls } = clientOf({ "repositories.list": () => list([REPOSITORY]), "secrets.list": () => list([]), ...handlers });
  const { host } = render(
    <FeatureFlagsContext value={new Map([["settings_backup", isBackupOn]])}>
      <SessionFeedContext value={feed}>
        <MyWork client={client as unknown as RouteClient<"R14">} io={io} frame={frame} projectId={projectId} reload={reload} />
      </SessionFeedContext>
    </FeatureFlagsContext>,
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
  const open = (get: () => unknown, over: Record<string, (item: Row) => unknown> = {}, isOn = true) =>
    openWork({ "themes.list": () => (themesListDoc as unknown as Doc).normal[0]!, "settings_backups.get": get, ...over }, frameOf(true), PROJECT, () => {}, NO_FEED, isOn);
  const section = (host: HTMLElement) => host.querySelector('[data-section="work-backup"]');
  const stateOf = (host: HTMLElement) => section(host)?.querySelector("[data-backup-state]")?.getAttribute("data-backup-state");
  const dialog = () => document.querySelector("dialog");
  const sent = (calls: { name: string; item: Row }[]) => calls.filter((c) => c.name === "settings_backups.overwrite").map((c) => c.item);
  const OVERWRITE = "こちらで上書きする";

  it("トグルが Off なら、欄を出さず、控えの操作を呼ばない", async () => {
    const { host, calls } = await open(() => backup("stopped"), {}, false);
    expect(section(host)).toBeNull();
    expect(calls.filter((c) => c.name.startsWith("settings_backups."))).toEqual([]);
  });

  it("ndf-home を登録する前は、トグルが On でも読まない", async () => {
    const { host, calls } = await openWork({}, frameOf(false), null, () => {}, NO_FEED, true);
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
    expect(buttonNamed(host, "取り込む")).toBeUndefined();
    click(buttonNamed(host, OVERWRITE));
    expect(sent(calls)).toEqual([]);
    click(buttonNamed(dialog()!, OVERWRITE));
    await settle();
    expect(sent(calls)).toEqual([expect.objectContaining({ project_id: PROJECT, commit: COMMIT })]);
    expect(stateOf(host)).toBe("pending");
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

  it("控えを読めなければ、状態の代わりに理由を出す", async () => {
    const { host } = await open(() => ({ ok: false, status: 409, reason: "repository_not_private" }));
    expect(stateOf(host)).toBeUndefined();
    expect(section(host)?.querySelector('[data-reason="repository_not_private"]')).not.toBeNull();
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
