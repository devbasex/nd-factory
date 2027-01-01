// @vitest-environment jsdom
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json";
import { act, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { NewSessionDialog, NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { useGive, useResume } from "../src/screens/local/session-secrets.tsx";
import { SetupContext } from "../src/screens/setup/setup-feed.ts";
import { SetupScreen } from "../src/screens/setup/setup.tsx";
import { ThemeList } from "../src/screens/work/theme-list.tsx";
import { installLocks } from "./support/signout-env.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, digested, io, settle } from "./support/screen-io.ts";

// 始める・再開する所と会話の見出しのアカウントグループ（docs/nd-factory/work-teams.md の「セッションが使うものの決め方」）

type Row = Record<string, unknown>;
const [TEAM = "", WEB = "", SHOP = "", HOME = ""] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", ...[1, 2, 3].map((n) => `prj_01935b4e-7c2a-7d10-8f3e-00000000a10${n}`)];
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const STARTED = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const FIRST = { account_group: "default", name: "自社" } as const;
const B = { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "取引先 B" } as const;
const ON = new Map([["account_groups", true]]);
const OFF = new Map([["account_groups", false]]);
const list = (items: readonly unknown[]) => ({ ok: true, items, next_cursor: null });

let made = 0;
/** 自分のセッション。後に書いたものほど、後に始めた */
const session = (project_id: string, account_group: string | undefined, over: Row = {}): Row => {
  made += 1;
  return { machine_id: MACHINE, session_id: `ses_01935b4e-7c2a-7d10-8f3e-00000000e5${String(made).padStart(2, "0")}`, project_id, repository: "acme/web", state: "stopped", consultation: null, short_id: made, created_at: new Date(Date.UTC(2026, 0, 2, 0, made)).toISOString(), updated_at: "2026-01-02T23:00:00.000Z", ...(account_group === undefined ? {} : { account_group }), ...over };
};
const feedOf = (containers: readonly Row[] = [], groups: readonly Row[] = [FIRST, B], over: Row = {}): SessionFeed =>
  ({
    ...NO_FEED,
    kind: "ready",
    projectsRead: "read",
    machines: [{ machine_id: MACHINE, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, cloud_tokens: true, handoff: true, containers: "ready", enabled_team_ids: null, free_memory_bytes: 4 * 1024 ** 3, places: [] }],
    projects: [[WEB, "acme-web"], [SHOP, "shop-b"], [HOME, "ndf-home"]].map(([project_id, name]) => ({ project_id, team_id: TEAM, name })),
    repositories: [[WEB, "acme/web"], [SHOP, "acme/shop"], [HOME, "acme/ndf-home"]].map(([project_id, github_repo]) => ({ project_id, github_repo, primary: true })),
    containers,
    accountGroups: { read: "read", groups, reload: () => {} },
    ...over,
  }) as unknown as SessionFeed;

const sec = (n: number) => `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`;
const secret = (n: number, name: string, over: Row = {}) => ({ secret_id: sec(n), holder: "user", name, kind: "env", delivery: "always", has_value: true, ...over });
/** 指したアカウントグループで渡るもの */
const secretsOf = (item: Row) => list([secret(1, item["account_group"] === B.account_group ? "ONLY_B" : item["account_group"] === "default" ? "ONLY_FIRST" : "PLAIN"), secret(2, "SHARED", { any_group: true })]);
const READY = ["github", "claude"].map((kind) => ({ kind, name: null, state: "ready", usage_percent: null, resets_at: null }));

const serve = (handlers: Record<string, (item: Row) => unknown> = {}) => {
  const started = () => ({ ok: true, item: { session_id: STARTED, state: "preparing" } });
  const { client, calls } = clientOf({
    "users.get": () => ({ ok: true, item: { work_project_id: HOME } }),
    "ndf_auths.get": () => ({ ok: true, item: { statuses: READY, reported_at: null, logins: [] } }),
    "repositories.get": () => ({ ok: true, item: { private: true } }),
    "session_handoffs.list": () => list([]),
    "session_clouds.list": () => list([]),
    "session_secrets.list": secretsOf,
    "session_containers.create": started,
    "consultations.create": started,
    ...handlers,
  });
  return { client: client as never, sent: (name: string) => calls.filter((call) => call.name === name).map(({ item }) => item) };
};

const field = (host: HTMLElement, label: string) => {
  const id = [...host.querySelectorAll("label")].find((l) => l.textContent === label)?.htmlFor;
  return id === undefined ? null : host.querySelector<HTMLSelectElement>(`#${CSS.escape(id)}`);
};
const groupIn = (host: HTMLElement) => field(host, "アカウントグループ");
const pick = async (select: HTMLSelectElement | null, value: string) => {
  act(() => {
    select!.value = value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
};
const press = async (host: HTMLElement, name: string) => {
  click(buttonNamed(host, name));
  await digested();
  await settle();
};

beforeEach(() => {
  made = 0;
  installLocks();
});
afterEach(() => unmountAll());

describe("始めるダイアログ", () => {
  const open = async (feed: SessionFeed, { flags = ON, handlers = {}, from }: { flags?: ReadonlyMap<string, boolean>; handlers?: Parameters<typeof serve>[0]; from?: Row } = {}) => {
    const { client, sent } = serve(handlers);
    let setFeed: (next: SessionFeed) => void = () => {};
    function Shown() {
      const [shown, set] = useState(feed);
      setFeed = set;
      return <NewSessionDialog open onClose={() => {}} feed={shown} teamId={null} owned={[]} {...(from === undefined ? {} : { from: from as never })} />;
    }
    const { host } = render(
      <FeatureFlagsContext value={flags}>
        <NewSessionWriterContext value={{ client, io }}>
          <Shown />
        </NewSessionWriterContext>
      </FeatureFlagsContext>,
    );
    await settle();
    const arrive = async (next: SessionFeed) => {
      act(() => setFeed(next));
      await settle();
    };
    const given = () => [...host.querySelectorAll('[data-part="secrets-given"] li')].map((li) => li.textContent);
    return { host, sent, arrive, given, start: () => buttonNamed(host, "開始")!, note: () => host.querySelector('[data-part="start-group-note"]')?.textContent };
  };

  it("本人がそのプロジェクトで最後に始めたセッションのものを初めから選び、プロジェクトを選び直すと入れ替わる。初めてのプロジェクトは空で、選ぶまで始められない", async () => {
    const { host, sent, start, note } = await open(feedOf([session(WEB, B.account_group), session(WEB, "default")]));
    expect(groupIn(host)?.value).toBe("default");
    expect(note()).toContain("前に acme-web で使ったもの");
    await pick(groupIn(host), B.account_group);

    await pick(field(host, "プロジェクト"), SHOP);
    expect(groupIn(host)?.value).toBe("");
    expect(note()).toContain("このプロジェクトでは初めてです");
    expect(start().disabled).toBe(true);

    // 戻すと、選び直したものでなく、前に使ったものになる
    await pick(field(host, "プロジェクト"), WEB);
    expect(groupIn(host)?.value).toBe("default");
    await pick(field(host, "プロジェクト"), SHOP);
    await pick(groupIn(host), B.account_group);
    await press(host, "開始");
    expect(sent("session_containers.create")).toEqual([expect.objectContaining({ project_id: SHOP, account_group: B.account_group, secret_ids: [sec(1), sec(2)] })]);
  });

  it.each([
    ["AI が引き継いで始めた", session(WEB, B.account_group, { account_group_inherited: true })],
    ["相談の", session(WEB, B.account_group, { consultation: { theme_id: "thm_1", mission: true } })],
    ["別のプロジェクトの", session(SHOP, B.account_group)],
  ])("%sセッションのものは、次に選んでおくものに入れない", async (_name, other) => {
    const mine = session(WEB, "default", { created_at: "2026-01-01T00:00:00.000Z" });
    expect(groupIn((await open(feedOf([mine, other]))).host)?.value).toBe("default");
    expect(groupIn((await open(feedOf([other]))).host)?.value).toBe("");
  });

  it.each([["選ばずに始めた", "none"], ["消したグループの", "acg_01935b4e-7c2a-7d10-8f3e-00000000fa09"]])("最後が%sセッションなら、空にして選ばせる", async (_name, used) => {
    const { host, start } = await open(feedOf([session(WEB, B.account_group), session(WEB, used)]));
    expect(groupIn(host)?.value).toBe("");
    expect(start().disabled).toBe(true);
  });

  it("前のセッションから続けるときは、元のセッションのものを選んでおく", async () => {
    const source = session(WEB, B.account_group);
    const handoff = { machine_id: MACHINE, session_id: source["session_id"], short_id: 1, session_name: null, session_state: "stopped", repository: "acme/web", name: "organizer", purpose: "続ける", written_at: null, received_at: "2026-01-02T00:00:00.000Z" };
    const { host, sent, note } = await open(feedOf([source, session(WEB, "default")]), { handlers: { "session_handoffs.list": () => list([handoff]) } });
    expect(groupIn(host)?.value).toBe("default");
    click(host.querySelector('[data-handoff="organizer"] input'));
    await settle();
    expect(groupIn(host)?.value).toBe(B.account_group);
    expect(note()).toContain("続ける元のセッション");
    await press(host, "開始");
    expect(sent("session_containers.create")).toEqual([expect.objectContaining({ account_group: B.account_group, continue_from: { session_id: source["session_id"], name: "organizer" } })]);
  });

  it("選んだもので渡るシークレットの名前が並び、選び直すと並びも変わる。空の間は、選ぶと出ることを知らせる", async () => {
    const { host, given } = await open(feedOf());
    expect(given()).toEqual([]);
    expect(host.querySelector('[data-part="secrets-unchosen"]')).not.toBeNull();
    await pick(groupIn(host), "default");
    expect(given()).toEqual(["ONLY_FIRST ・ アカウント", "SHARED ・ アカウント ・ どのグループでも使う"]);
    await pick(groupIn(host), B.account_group);
    expect(given()).toEqual(["ONLY_B ・ アカウント", "SHARED ・ アカウント ・ どのグループでも使う"]);
    expect(host.querySelector('[data-part="secrets-unchosen"]')).toBeNull();
  });

  it("ミッションのセッションは、いつも空から選ばせ、選んだもので渡る名前を出して始める", async () => {
    const { host, sent, start, given } = await open(feedOf([session(WEB, "default"), session(HOME, B.account_group, { consultation: { theme_id: "thm_1", mission: true } })]));
    await press(host, "ミッションモード");
    expect(groupIn(host)?.value).toBe("");
    expect(start().disabled).toBe(true);
    await pick(groupIn(host), B.account_group);
    expect(given()).toEqual(["ONLY_B ・ アカウント", "SHARED ・ アカウント ・ どのグループでも使う"]);
    expect(sent("session_secrets.list").at(-1)).toEqual({ project_id: HOME, repository: "acme/ndf-home", account_group: B.account_group, mission: true });
    await press(host, "開始");
    expect(sent("consultations.create")).toEqual([expect.objectContaining({ project_id: HOME, account_group: B.account_group })]);
  });

  it.each([
    ["トグルが Off なら 2 つ以上の人", OFF, [FIRST, B]],
    ["1 つだけの人", ON, [FIRST]],
  ] as const)("%sには「グループ」の語も欄も出さず、指定もせずに始められる", async (_name, flags, groups) => {
    const { host, sent } = await open(feedOf([session(WEB, "default")], groups), { flags });
    expect(host.textContent).not.toContain("グループ");
    await press(host, "開始");
    await press(host, "ミッションモード");
    expect(host.textContent).not.toContain("グループ");
    await press(host, "開始");
    const items = [...sent("session_containers.create"), ...sent("consultations.create"), ...sent("session_secrets.list")];
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.filter((item) => "account_group" in item || "mission" in item)).toEqual([]);
  });

  it("いくつあるかが分からない間は始めさせず、読めなければ理由を出し、読めたら始められる", async () => {
    const unread = (read: string) => feedOf([], [], { accountGroups: { read, groups: [], reload: () => {} } });
    const { host, arrive, start } = await open(unread("reading"));
    expect(start().disabled).toBe(true);
    await arrive(unread("failed"));
    expect(start().disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await arrive(feedOf([], [FIRST]));
    expect(start().disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

const within = (node: ReactNode, feed: SessionFeed, flags: ReadonlyMap<string, boolean> = ON) =>
  render(
    <FeatureFlagsContext value={flags}>
      <SessionFeedContext value={feed}>{node}</SessionFeedContext>
    </FeatureFlagsContext>,
  );

describe("テーマとフォルダから始めるミッション", () => {
  const open = async (groups: readonly Row[]) => {
    const { client, sent } = serve({ "themes.list": () => (themesListDoc as unknown as { normal: unknown[] }).normal[0] });
    const { host } = within(<ThemeList client={client} io={io} projectId={HOME} onRepository={() => {}} />, feedOf([session(HOME, B.account_group, { consultation: { theme_id: "thm_1", mission: true } })], groups));
    await settle();
    return { host, sent };
  };

  it("2 つ以上の人は選ぶまで始められず、始めたセッションは選んだものを使う", async () => {
    const { host, sent } = await open([FIRST, B]);
    expect(buttonNamed(host, "テーマにする")?.disabled).toBe(true);
    expect(host.textContent).toContain("アカウントグループを選ぶと押せます");
    await pick(groupIn(host), B.account_group);
    await press(host, "テーマにする");
    expect(sent("consultations.create")).toEqual([expect.objectContaining({ folder: "memo", account_group: B.account_group })]);
  });

  it("1 つだけの人は、選ばずに始められる", async () => {
    const { host, sent } = await open([FIRST]);
    expect(host.textContent).not.toContain("グループ");
    await press(host, "テーマにする");
    expect(sent("consultations.create")).toEqual([expect.not.objectContaining({ account_group: expect.anything() })]);
  });
});

describe("セットアップからの開始", () => {
  const open = async (groups: readonly Row[], remaining: number) => {
    const { client, sent } = serve();
    const steps = [{ id: "session" as const, state: remaining === 0 ? ("done" as const) : ("open" as const) }];
    const auths = new Map([[MACHINE, { statuses: READY }]]) as never;
    const setup = { progress: { path: "first" as const, steps, remaining, joined: [], beginner: false }, active: true, reload: () => {}, installations: [], auths, passHome: () => {}, passAccount: () => {}, passRepository: () => {}, start: null, chooseStart: () => {} };
    const { host } = within(
      <SetupContext value={setup}>
        <SetupScreen client={client} clients={{ team: client, machine: client, session: client, account: client }} io={io} frame={{ teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }] } as never} online />
      </SetupContext>,
      feedOf([], groups),
      new Map([...ON, ["mission_scenarios", true]]),
    );
    await settle();
    return { host, sent };
  };

  it.each([
    ["最初のセッション", 1, "セッションを開始", "session_containers.create"],
    ["残りの設定を続けるミッション", 0, "残りの設定を続ける", "consultations.create"],
  ] as const)("%sも、2 つ以上の人は選ぶまで始められず、選んだものを使う。1 つだけの人は選ばずに始められる", async (_name, remaining, button, operation) => {
    const two = await open([FIRST, B], remaining);
    expect(buttonNamed(two.host, button)?.disabled).toBe(true);
    await pick(groupIn(two.host), B.account_group);
    await press(two.host, button);
    expect(two.sent(operation)).toEqual([expect.objectContaining({ account_group: B.account_group })]);

    const one = await open([FIRST], remaining);
    expect(one.host.textContent).not.toContain("グループ");
    await press(one.host, button);
    expect(one.sent(operation)).toEqual([expect.not.objectContaining({ account_group: expect.anything() })]);
  });
});

describe("始めた後の名前", () => {
  const SESSION = { machine_id: MACHINE, container_id: STARTED, session_id: "claude-1", place: { name: "web" }, place_state: "running", agent_id: null, name: "ログインの改善", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, status: null, state: null, open_questions: [] };
  const headOf = (used: string | undefined, groups: readonly Row[]) => {
    const container = session(WEB, used, { session_id: STARTED });
    const { client } = serve();
    const props = { client, io, machine: null, session: SESSION, project: { project_id: WEB, name: "acme-web" }, branch: null, state: "idle", ended: false, container, control: null, noticesDocked: false, reload: () => {}, panelToggle: null, detailToggle: null, onScenarios: null } as unknown as Parameters<typeof LocalSessionHead>[0];
    return within(<LocalSessionHead {...props} />, feedOf([container], groups), OFF).host.querySelector("header")!.textContent!;
  };

  it.each([
    ["使っているもの", B.account_group, "取引先 B ・ acme-web"],
    ["初めのもの", "default", "自社 ・ acme-web"],
    ["選ばずに始めた", "none", "アカウントグループなし ・ acme-web"],
    ["消したもの", "acg_01935b4e-7c2a-7d10-8f3e-00000000fa09", "削除したアカウントグループ ・ acme-web"],
  ])("会話の見出しに、2 つ以上の人には%sの名前を、プロジェクトの前に出す", (_name, used, shown) => {
    expect(headOf(used, [FIRST, B])).toContain(shown);
  });

  it("1 つだけの人の見出しには出さない", () => {
    expect(headOf("default", [FIRST])).not.toMatch(/グループ|自社/);
  });

  const ASK = secret(3, "ASKED", { delivery: "ask" });
  function Buttons({ client, container }: { client: never; container: Row }) {
    const resume = useResume(client, () => {});
    const give = useGive(client, () => {});
    return (
      <>
        <button onClick={() => resume.press(container as never)}>再開を押す</button>
        <button onClick={() => give.press(container as never)}>渡すを押す</button>
        {resume.dialog}
        {give.dialog}
      </>
    );
  }
  const openResume = async (used: string, groups: readonly Row[], button = "再開を押す") => {
    const { client, sent } = serve({ "session_secrets.list": () => list([ASK]) });
    const { host } = within(<Buttons client={client} container={session(WEB, used)} />, feedOf([], groups), OFF);
    await press(host, button);
    return { host, asked: sent("session_secrets.list") };
  };

  it("再開のダイアログに、2 つ以上の人には使っているものの名前を出し、そのグループで渡せるものを読む", async () => {
    const { host, asked } = await openResume(B.account_group, [FIRST, B]);
    expect(host.querySelector('[data-part="resume-group"]')?.textContent).toContain("取引先 B");
    expect(asked).toEqual([{ project_id: WEB, repository: "acme/web", account_group: B.account_group }]);
    expect((await openResume(B.account_group, [FIRST, B], "渡すを押す")).asked).toEqual(asked);
  });

  it.each([["選ばずに始めた", "none"], ["使っていたものを消した", "acg_01935b4e-7c2a-7d10-8f3e-00000000fa09"]])("%sセッションの再開では、グループを指さずに読む", async (_name, used) => {
    expect((await openResume(used, [FIRST, B])).asked).toEqual([{ project_id: WEB, repository: "acme/web" }]);
  });

  it("1 つだけの人の再開のダイアログには「グループ」の語を出さない", async () => {
    const { host } = await openResume("default", [FIRST]);
    expect(host.querySelector("dialog")?.textContent).toContain("ASKED");
    expect(host.textContent).not.toContain("グループ");
  });
});
