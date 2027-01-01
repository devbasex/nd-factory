import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { firstSetupState, PROJECT, TEAM } from "../e2e/support/first-setup.ts";
import { listOf, type LocalWorld, newWorld, sessionRow } from "../e2e/support/local-server.ts";
import { USER_ID } from "../e2e/support/network.ts";
import { all, button, link, on, one, textOf } from "./support/app-dom.ts";
import { at, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, received, settle } from "./support/whole-app.tsx";

// 始まりの選択（#3953。docs/nd-factory/first-guide.md の「始まりの選択」）を、フロントの全体を描いて確かめる。
// 並びとステップの状態の分かれ道は setup-steps のテスト、トップ（R2）は home のテスト、選ばずに進む通しの操作の数は e2e の budget.spec.ts の F1 が見る

const [SOLO, WORK, MISSION] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a002", "prj_01935b4e-7c2a-7d10-8f3e-00000000a102", "ses_01935b4e-7c2a-7d10-8f3e-00000000e431"];
const INVITATION = "inv_01935b4e-7c2a-7d10-8f3e-00000000b201";
const OWNER = { team_id: TEAM, name: "acme", my_role: "owner" };
const MEMBER = { team_id: TEAM, name: "globex", my_role: "member" };
const REPOSITORY = { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] };

const open = (path: string, world: LocalWorld) => openWorld(path, world, { samples: false });
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const steps = () => all("[data-setup-step]").map((e) => e.dataset["setupStep"]);
const step = (id: string) => () => one(`[data-setup-step="${id}"]`);
const starts = () => all("[data-start]").map((e) => e.dataset["start"]);
const start = (id: string) => () => one(`[data-start="${id}"]`);
const startsAre = (...ids: string[]) => settle(() => expect(starts()).toEqual(ids));
const pressed = () => all('[data-start][aria-pressed="true"]').map((e) => e.dataset["start"]);

const flagsOf = (flags: Record<string, boolean>) => ({ ok: true, item: { flags: Object.entries(flags).map(([name, isOn]) => ({ name, on: isOn })) } });
/** 個別に設定していない環境の値（定義の既定値）にする。onboarding は、会話で新しく作るシナリオのトグル */
const turnOn = <W extends LocalWorld>(world: W, { onboarding = true } = {}): W => {
  world.replies["feature_flags.get"] = flagsOf({ first_guide: FEATURE_FLAGS.first_guide.defaultValue, onboarding });
  return world;
};
const AUTHS = (machine_id: unknown) => ({
  ok: true,
  item: { machine_id, statuses: [["github", null], ["claude", "main"]].map(([kind, name]) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-03T00:00:00.000Z", running_sessions: 0, unused: [], logins: [] },
});

/** セッションのほかの準備が済んだ利用者。home は ndf-home をつないであるか */
function readyWorld({ home = false, onboarding = true } = {}): LocalWorld {
  const world = turnOn(newWorld({ session: null }), { onboarding });
  const installation = { installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web"], private_repositories: [], readers: null };
  Object.assign(world.replies, {
    "teams.list": listOf([OWNER, ...(home ? [{ team_id: SOLO, name: "acme-dev", my_role: "owner", solo: true }] : [])]),
    "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: home ? WORK : undefined } },
    "github_installations.list": (item: Record<string, unknown>) => listOf(item["team_id"] === TEAM ? [installation] : []),
    "machines.list": listOf([world.machine]),
    "ndf_auths.get": AUTHS(world.machine["machine_id"]),
    "projects.list": listOf(home ? [{ project_id: WORK, team_id: SOLO, name: "ndf-home", shared_document_repository: null }] : []),
    "repositories.list": listOf(home ? [{ ...REPOSITORY, project_id: WORK, github_repo: "acme/ndf-home" }] : []),
    "local_sessions.list": listOf([]),
    "session_containers.list": listOf([]),
    "themes.list": listOf([]),
    "local_inputs.list": listOf([]),
    "projects.create": { ok: true, item: { project_id: PROJECT, team_id: TEAM } },
    "session_containers.create": { ok: true, item: { session_id: MISSION, state: "preparing" } },
  });
  return world;
}
/** ミッションのセッションの開始を受け付け、会話ができたところまで進める */
function acceptMission(world: LocalWorld): void {
  const machine_id = world.machine["machine_id"];
  const time = "2026-01-02T23:59:00.000Z";
  world.replies["consultations.create"] = () => {
    world.replies["session_containers.list"] = listOf([{ machine_id, session_id: MISSION, project_id: WORK, repository: "acme/ndf-home", branch: `mission/${MISSION}`, name: "新しく作成", short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c431", web: false, mission: true, push: null }, state: "running", step: null, problem: null, unsaved: null, created_at: time, updated_at: time }]);
    world.replies["local_sessions.list"] = listOf([sessionRow({ container_id: MISSION, place: { name: "ndf-home" }, place_state: "running", session_id: "claude-1" })]);
    return { ok: true, item: { session_id: MISSION, state: "preparing" } };
  };
}
/** シナリオの「新しく作成」が開いた会話へ移るまで、「ミッションモード」の語が一度も出ない */
async function landsInScenarios(world: LocalWorld): Promise<void> {
  await received(() => {
    expect(document.body.textContent).not.toContain("ミッションモード");
    expect(all('.nd-panel[data-panel="scenarios"] [data-part="new-making"] [data-scenario]')).not.toEqual([]);
  });
  expect(sent(world, "consultations.create")).toEqual([expect.objectContaining({ project_id: WORK, name: "新しく作成" })]);
}

vi.setConfig({ testTimeout: 30_000 });
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  // 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
  await open("/setup", await firstSetupState());
  await until(() => void step("team")(), 50_000);
  await closeApp();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("セットアップの初め", () => {
  it("2 つの始まりが選ばれていない形で出て、選ばなくても今の 6 つのステップを進められる", async () => {
    await open("/", turnOn(await firstSetupState()));
    await at("/setup");
    await startsAre("existing", "new");
    expect(pressed()).toEqual([]);
    expect(steps()).toEqual(["team", "home", "github", "machine", "auth", "session"]);
    await on(() => button("作成", step("team")())).click();
    await settle(() => expect(step("team")().dataset["stepState"]).toBe("done"));
    await settle(() => expect(step("github")().dataset["stepState"]).toBe("open"));
  });

  it("「新しく作る」を選ぶと GitHub の作成ページで作るステップが増え、「作成した」で接続へ進む。開き直しても残り、「今ある」へ戻すと消える", async () => {
    const world = turnOn(await firstSetupState());
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await open("/setup", world);
    await on(start("new")).click();
    await settle(() => expect(steps()).toEqual(["team", "home", "repository", "github", "machine", "auth", "session"]));
    await on(() => button("作成", step("team")())).click();
    await settle(() => expect(step("github")().dataset["stepState"]).toBe("blocked"));
    await on(() => button("GitHub で作成", step("repository")())).click();
    expect(String(opened.mock.calls[0]![0])).toMatch(/^https:\/\/github\.com\/new\?.*name=my-first-app/);
    await on(() => button("リポジトリを作成した", step("repository")())).click();
    await settle(() => expect(step("github")().dataset["stepState"]).toBe("open"));

    await open("/setup", world);
    await settle(() => expect(pressed()).toEqual(["new"]));
    await on(start("existing")).click();
    await settle(() => expect(steps()).not.toContain("repository"));
  });

  it("トグルが Off なら、選択を出さず、今の形のままにする", async () => {
    const world = await firstSetupState();
    world.replies["feature_flags.get"] = flagsOf({ first_guide: false, onboarding: true });
    localStorage.setItem("nd-first-guide-start", "new");
    await open("/setup", world);
    await settle(() => expect(steps()).toEqual(["team", "home", "github", "machine", "auth", "session"]));
    expect(starts()).toEqual([]);
  });
});

describe("準備が済み、セッションが無い人の最後のステップ", () => {
  it("2 つが出て、「今ある」は今の開始のボタンを 1 回押すだけで始まる。ndf-home では始めない", async () => {
    const world = readyWorld({ home: true });
    await open("/setup", world);
    await startsAre("existing", "new");
    await on(() => button("プロジェクトを作成してセッションを開始", start("existing")())).click();
    await settle(() => expect(sent(world, "session_containers.create")).toEqual([expect.objectContaining({ project_id: PROJECT, repository: "acme/web" })]));
    expect(sent(world, "projects.create")).toEqual([expect.objectContaining({ team_id: TEAM, primary_repository: "acme/web" })]);
    expect(sent(world, "consultations.create")).toEqual([]);
  });

  it("「新しく作る」は、会話で作れれば、ミッションモードを選ばせずに、シナリオの開いた会話へ移る", async () => {
    const world = readyWorld({ home: true });
    acceptMission(world);
    await open("/setup", world);
    await settle(() => expect((button("新しく作成", start("new")()) as HTMLButtonElement).disabled).toBe(false));
    await on(() => button("新しく作成", start("new")())).click();
    await landsInScenarios(world);
    expect(sent(world, "session_containers.create")).toEqual([]);
  });

  it.each([
    ["ndf-home が無い", { home: false }],
    ["シナリオのトグルが Off", { home: true, onboarding: false }],
  ])("%s人の「新しく作る」は GitHub の作成ページで作る欄をその場に出し、使えるようにすると、そのリポジトリで始められる", async (_name, given) => {
    const world = readyWorld(given);
    const state = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    const repository = (repository_id: number, name: string, linked: boolean) => ({ repository_id, name, linked, elsewhere: false, uses: [] });
    Object.assign(world.replies, {
      "github_installations.start": { ok: true, item: { state, install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${state}`, authorize_url: `https://github.com/login/oauth/authorize?state=${state}` } },
      "github_installations.verify": { ok: true, item: { state, installations: [{ installation_id: 1001, account: "acme", linked: true, selection: "selected", repositories: [repository(2001, "acme/web", true), repository(2002, "acme/my-first-app", false)] }] } },
      "github_installations.link": () => {
        world.replies["github_installations.list"] = (item: Record<string, unknown>) => listOf(item["team_id"] === TEAM ? [{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web", "acme/my-first-app"], private_repositories: [], readers: null }] : []);
        return { ok: true, item: { team_id: TEAM, installation_id: 1001 } };
      },
    });
    vi.spyOn(window, "open").mockReturnValue({ closed: false, close: () => {}, location: { replace: () => {} } } as never);
    await open("/setup", world);
    await settle(() => expect((button("新しく作成", start("new")()) as HTMLButtonElement).disabled).toBe(false));
    await on(() => button("新しく作成", start("new")())).click();
    await on(() => button("GitHub で作成", start("new")())).click();
    await on(() => button("作成したリポジトリを使えるようにする", start("new")())).click();
    await until(() => expect(JSON.stringify(sessionStorage)).toContain(state));
    expect(sent(world, "consultations.create")).toEqual([]);

    await open(`/github/return?code=acme-code&installation_id=1001&setup_action=update&state=${state}`, world);
    await settle(() => expect(sent(world, "github_installations.link")).toEqual([expect.objectContaining({ repository_ids: [2001, 2002] })]));
    await settle(() => expect(textOf(one('[data-part="first-session-plan"]', start("existing")()))).toContain("acme/my-first-app"));
    expect(all('[data-part="start-create"]')).toEqual([]);
  });
});

describe("招待された人", () => {
  const invited = `/t/${TEAM}?invitation=${INVITATION}`;
  const accepting = async (accepted: unknown) => {
    const world = turnOn(await firstSetupState());
    world.replies["invitations.accept"] = accepted;
    await open(invited, world);
    await settle(() => void button("招待を承認"));
    return world;
  };

  it("招待リンクを開いて参加していない人に、招待のページへ戻る道が先頭に出る。ほかの利用者が開いた招待では出ない", async () => {
    const world = await accepting({ ok: true, item: {} });
    await open("/setup", world);
    await startsAre("join", "existing", "new");
    expect(link("招待のページを開く", start("join")()).getAttribute("href")).toBe(invited);

    const key = "nd-opened-invitation";
    localStorage.setItem(key, JSON.stringify({ ...(JSON.parse(localStorage.getItem(key)!) as object), userId: "usr_other" }));
    await open("/setup", world);
    await startsAre("existing", "new");
  });

  it("期限切れと分かった招待の道は消える", async () => {
    const world = await accepting({ ok: false, status: 409, reason: "invitation_expired" });
    await on(() => button("招待を承認")).click();
    await settle(() => expect(sent(world, "invitations.accept")).toHaveLength(1));
    await settle(() => void one('[role="alert"]'));
    await open("/setup", world);
    await startsAre("existing", "new");
  });

  it("参加すると「参加済み」になり、前に選んだ始まりを残さず、そのチームの手順を続ける。自分で始める道を選ぶと、チームを作る所からになる", async () => {
    localStorage.setItem("nd-first-guide-start", "new");
    const world = await accepting({ ok: true, item: {} });
    world.replies = { ...world.replies, "teams.list": listOf([MEMBER]) };
    await on(() => button("招待を承認")).click();
    await settle(() => expect(url()).toBe(`/t/${TEAM}`));
    await open("/setup", world);
    await startsAre("join", "existing", "new");
    expect(textOf(start("join")())).toContain("参加済み");
    expect(steps()).toEqual(["join", "machine", "auth", "session"]);
    await on(start("existing")).click();
    await settle(() => expect(step("team")().dataset["stepState"]).toBe("open"));
    await on(start("join")).click();
    await settle(() => expect(steps()).toEqual(["join", "machine", "auth", "session"]));
  });
});
