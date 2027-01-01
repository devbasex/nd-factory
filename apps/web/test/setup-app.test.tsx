import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATED_SESSION, type FirstSetupWorld, firstSetupState, PROJECT, TEAM } from "../e2e/support/first-setup.ts";
import { listOf, type LocalWorld, newWorld, sessionRow } from "../e2e/support/local-server.ts";
import { SELF, USER_ID } from "../e2e/support/network.ts";
import { all, button, field, link, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { at, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, received, settle } from "./support/whole-app.tsx";

// サインイン直後のセットアップ（#630・#1542）・ビギナーモードのセットアップ（#1708）・「残りの設定を続ける」（#2189）を、フロントの全体を描いて確かめる。
// 済んだかは今の状態から決めるので、作り物のサーバーの答えを変えて進める。ステップの状態の分かれ道は setup-steps のテスト、
// サインインから最初のセッションまでの通しは e2e の budget.spec.ts の F1、ビギナーモードの配置と新しいタブは beginner-setup.spec.ts が見る

type Row = Record<string, unknown>;
const open = (path: string, world: LocalWorld): Promise<unknown> => openWorld(path, world, { samples: false });
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const step = (id: string) => () => one(`[data-setup-step="${id}"]`);
const steps = () => all("[data-setup-step]").map((e) => e.dataset["setupStep"]);
const stepsAre = (...ids: string[]) => settle(() => expect(steps()).toEqual(ids));
const stateIs = (id: string, state: string) => settle(() => expect(step(id)().dataset["stepState"]).toBe(state));
const shows = (find: () => HTMLElement, ...texts: string[]) => settle(() => texts.forEach((text) => expect(textOf(find())).toContain(text)));
const entries = () => all('[data-part="setup-entry"]').map(textOf);

/** App のインストールを頼み、GitHub から戻る */
async function installApp(world: LocalWorld, back: (path: string) => Promise<unknown> = (path) => open(path, world)): Promise<void> {
  await on(() => button("GitHub App インストール", step("github")())).click();
  await settle(() => expect(sent(world, "github_installations.start")).toHaveLength(1));
  const { state } = (world.replies["github_installations.start"] as { item: { state: string } }).item;
  await until(() => expect(JSON.stringify(sessionStorage)).toContain(state));
  await back(`/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${state}`);
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await open("/setup", await firstSetupState());
  await until(() => void step("team")(), 50_000);
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MEMBER = { team_id: TEAM, name: "globex", my_role: "member" };
const AUTHS = (machine_id: unknown) => ({
  ok: true,
  item: { machine_id, statuses: [["github", null], ["claude", "main"]].map(([kind, name]) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-03T00:00:00.000Z", running_sessions: 0, unused: [], logins: [] },
});
/** まだ何も無い利用者。チームのほかは、マシンもセッションも無い */
function freshWorld(teams: readonly unknown[]): LocalWorld {
  const world = newWorld({ session: null });
  world.replies = Object.fromEntries(["projects", "repositories", "machines", "local_sessions", "session_containers", "github_installations"].map((name) => [`${name}.list`, listOf([])]));
  world.replies["teams.list"] = listOf(teams);
  return world;
}

describe("サインイン直後のセットアップ（#630・#1542）", () => {
  it("最初の 1 人は、チーム・GitHub・PC を同じページの中で済ませ、NDF の認証は押さずに始まるページへ移る", async () => {
    const world = await firstSetupState();
    await open("/", world);
    await at("/setup");
    await shows(() => one("main"), "nd-factory へようこそ");
    expect(steps()).toHaveLength(6);
    expect(entries()).toEqual([expect.stringContaining("あと 6 ステップ")]);
    expect(step("github")().dataset["stepState"]).toBe("blocked");

    // 名前の入った欄の「作成」をその場で押し、ダイアログを開かない
    await settle(() => expect((field("名前", step("team")()) as HTMLInputElement).value).not.toBe(""));
    await on(() => button("作成", step("team")())).click();
    await stateIs("team", "done");
    noDialog();
    // 持ち主のチームができても、サーバーの側の無い月間上限額の入口は「あとで設定できること」に出さない（#958）
    await shows(() => one(".nd-setup-later"), "メンバーを招待");
    expect(textOf(one(".nd-setup-later"))).not.toContain("月間上限額");

    // 承認を待つ間も、PC の登録へ進める。最初のセッションは待つ
    await stateIs("machine", "open");
    await shows(step("session"), "「GitHub App 連携」を済ませると進められます");
    // GitHub から戻ると、設定でなくセットアップへ戻り、選ぶ欄を出さずに接続まで済む
    await installApp(world);
    await stateIs("github", "done");
    expect(url()).toBe("/setup");
    expect(sent(world, "github_installations.link")).toEqual([expect.objectContaining({ team_id: TEAM, installation_id: 1001, repository_ids: [2001] })]);

    await shows(() => one('[data-part="machine-register"]', step("machine")()), "nd-runtime setup --code");
    world.machineSide("installed");
    await received(() => expect(step("machine")().dataset["stepState"]).toBe("done"));
    expect(url()).toBe("/setup");
    expect(link("認証を設定する", step("auth")()).getAttribute("href")).toBe(`/me?item=auth&machine=${String(world.machine["machine_id"])}&start=1`);
  });

  it("プロジェクトを作った後にセッションを始められなくても、プロジェクトを残し、同じ所の「セッションを開始」で作り直さずに始める", async () => {
    const world = await firstSetupState({ sessionFails: 1, authReady: true });
    world.machineSide("installed");
    await open("/setup", world);
    await on(() => button("作成", step("team")())).click();
    await installApp(world);
    await stateIs("session", "open");
    await shows(() => one('[data-part="first-session-plan"]'), "プロジェクト「web」（メインのリポジトリは acme/web）を作成し、acme-pc で開始します。");
    await on(() => button("プロジェクトを作成してセッションを開始", step("session")())).click();
    // 開始は断られた。プロジェクトは残り、同じ所に「セッションを開始」が出る
    await on(() => button("セッションを開始", step("session")())).click();
    await shows(() => one("main"), "セッションを準備しています");
    expect(sent(world, "projects.create")).toHaveLength(1);
    expect(sent(world, "session_containers.create").map((item) => item["project_id"])).toEqual([PROJECT, PROJECT]);
  });

  it("招待された人は、チームの作成と GitHub との接続を出さず、チームのプロジェクトで「セッションを開始」だけを押して始め、済むと入口が消える", async () => {
    const world = freshWorld([MEMBER]);
    const machine = world.machine["machine_id"];
    await open("/", world);
    await at("/setup");
    await shows(() => one("main"), "globex に参加しました");
    await stepsAre("join", "machine", "auth", "session");
    await stateIs("join", "done");
    expect(textOf(step("join")())).toContain("参加するチーム: globex");
    expect(entries()).toEqual([expect.stringContaining("あと 3 ステップ")]);
    // 持ち主のチームが無いので、GitHub の導入は読まない
    expect(sent(world, "github_installations.list")).toEqual([]);

    Object.assign(world.replies, {
      "machines.list": listOf([world.machine]),
      "ndf_auths.get": AUTHS(machine),
      "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "globex-web", shared_document_repository: null }]),
      "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "globex/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
      "session_containers.create": { ok: true, item: { session_id: CREATED_SESSION, state: "preparing" } },
    });
    await open("/setup", world);
    await shows(() => one('[data-part="first-session-plan"]'), "プロジェクト「globex-web」（メインのリポジトリは globex/web）を、acme-pc で開始します。");
    await on(() => button("セッションを開始", step("session")())).click();
    await settle(() => expect(sent(world, "session_containers.create")).toEqual([expect.objectContaining({ project_id: PROJECT, repository: "globex/web", machine_id: machine })]));
    expect(sent(world, "projects.create")).toEqual([]);

    world.replies["local_sessions.list"] = listOf([sessionRow()]);
    await open("/setup", world);
    await shows(() => one("main"), "セットアップが完了しました");
    expect(entries()).toEqual([]);
    await open("/", world);
    await settle(() => void one(".nd-sessions [data-local-session]"));
    expect(url()).not.toBe("/setup");
  });
});

describe("用意するもの（#3954）", () => {
  const list = () => one('[data-part="setup-preparations"]') as HTMLDetailsElement;
  const items = () => all("[data-preparation]", list()).map((e) => e.dataset["preparation"]);
  const opened = (expected: boolean) => settle(() => expect(list().open).toBe(expected));

  it("ビギナーモードのトグルがオフでも、開いた一覧に、自分では用意できないものを先に並べ、1 つ済むと畳む", async () => {
    await open("/setup", await firstSetupState());
    await opened(true);
    expect(items()).toEqual(["organization", "pcAdmin", "claude", "computer", "docker", "space", "github"]);
    await shows(list, "Docker 26 以上", "空き容量 30 GB 以上", "256 GB より小さいディスクでは、少なくて済みます");
    expect(textOf(list())).not.toContain("進め方を設定で変更する");
    await on(() => button("作成", step("team")())).click();
    await stateIs("team", "done");
    await opened(false);
  });

  it("宛先ごとの依頼文を、開いているページの URL を入れて写し、写したことを伝える", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    // jsdom に無い
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await open("/setup", await firstSetupState());
    await opened(true);
    const organization = () => one('[data-preparation="organization"]');
    await on(() => button("依頼文をコピー（GitHub の組織の管理者の承認）", organization())).click();
    await settle(() => expect(textOf(one('[role="status"]', organization()))).toBe("コピーしました"));
    const [request] = writeText.mock.calls[0]!;
    expect(request).toContain("GitHub App をインストールする承認をお願いします");
    expect(request).toContain(`サービスの URL: ${window.location.origin}\n`);
    // 写せなくても選んで写せるよう、同じ文をページにも出す
    expect(one(".nd-setup-request", organization()).textContent).toBe(request);
  });

  it("招待された人には、チームへの参加が済んでいても開いて出し、組織の承認を出さない", async () => {
    await open("/setup", freshWorld([MEMBER]));
    await stateIs("join", "done");
    await opened(true);
    expect(items()).toEqual(["pcAdmin", "claude", "computer", "docker", "space", "github"]);
  });
});

describe("「残りの設定を続ける」（#2189）", () => {
  const [SOLO, WORK, MISSION] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a002", "prj_01935b4e-7c2a-7d10-8f3e-00000000a102", "ses_01935b4e-7c2a-7d10-8f3e-00000000e431"];
  const continuing = () => one('[data-part="setup-continue"]');

  // セットアップを終えた、招待された人。home は ndf-home をつないであるか
  function finishedWorld(home: boolean): LocalWorld {
    const world = freshWorld([MEMBER, ...(home ? [{ team_id: SOLO, name: "acme-dev", my_role: "member", solo: true }] : [])]);
    Object.assign(world.replies, {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: home ? WORK : undefined } },
      "machines.list": listOf([world.machine]),
      "ndf_auths.get": AUTHS(world.machine["machine_id"]),
      "projects.list": listOf(home ? [{ project_id: WORK, team_id: SOLO, name: "ndf-home", shared_document_repository: null }] : []),
      "local_sessions.list": listOf([sessionRow()]),
      "themes.list": listOf([]),
      "local_inputs.list": listOf([]),
      "feature_flags.get": { ok: true, item: { flags: [{ name: "mission_scenarios", on: true }] } },
    });
    return world;
  }

  it("1 回押すと、ミッションのセッションの「シナリオ」に「設定を進める」の一覧が出る。会話への文も設定も送らない", async () => {
    const world = finishedWorld(true);
    const machine_id = world.machine["machine_id"];
    const written = () => world.calls.map(({ name }) => name).filter((name) => /\.(create|update|delete|apply|revert)$/.test(name) && !name.startsWith("sessions."));
    world.replies["consultations.create"] = () => {
      // 準備が済み、会話ができたところまで進める
      const at = "2026-01-02T23:59:00.000Z";
      world.replies["session_containers.list"] = listOf([{ machine_id, session_id: MISSION, project_id: WORK, repository: "acme/ndf-home", branch: `mission/${MISSION}`, name: "設定を進める", short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c431", web: false, mission: true, push: null }, state: "running", step: null, problem: null, unsaved: null, created_at: at, updated_at: at }]);
      world.replies["local_sessions.list"] = listOf([sessionRow({ container_id: MISSION, place: { name: "ndf-home" }, place_state: "running", session_id: "claude-1" })]);
      return { ok: true, item: { session_id: MISSION, state: "preparing" } };
    };
    await open("/setup", world);
    await settle(() => expect((button("残りの設定を続ける", continuing()) as HTMLButtonElement).disabled).toBe(false));
    expect(written()).toEqual([]);
    await on(() => button("残りの設定を続ける", continuing())).click();
    await received(() => expect(textOf(one('.nd-panel[data-panel="scenarios"] [aria-label="設定を進める"]'))).toContain("初期設定"));
    expect((one(".nd-composer textarea") as HTMLTextAreaElement).value).toBe("");
    expect(written()).toEqual(["consultations.create"]);
    expect(sent(world, "consultations.create")).toEqual([expect.objectContaining({ project_id: WORK, machine_id })]);
  });

  it("ndf-home がまだ無ければ、ndf-home を作成して接続する案内を出す", async () => {
    await open("/setup", finishedWorld(false));
    await settle(() => void link("ndf-home を接続", continuing()));
    expect(all("button", continuing()).map(textOf)).not.toContain("残りの設定を続ける");
  });
});

describe("ビギナーモードのセットアップ（#1708）", () => {
  const radio = (name: string) => () => {
    const found = (all('input[type="radio"]') as HTMLInputElement[]).find((input) => textOf(input.labels?.[0]).startsWith(name));
    if (found === undefined) throw new Error(`無い: ${name}`);
    return found;
  };
  const current = () => one('[data-setup-step][aria-current="step"]');
  const currentIs = (id: string) => settle(() => expect(all('[data-setup-step][aria-current="step"]').map((e) => e.dataset["setupStep"])).toEqual([id]));
  const preparing = () => all('[data-part="setup-preparations"]');

  // 進め方を持つアカウントを、まだ何も無い 1 人目のオーナーの世界に足す。mode が null ならまだ選んでいない
  async function openBeginner({ mode = null, on: toggled = true, idp = "google", invited = false }: { mode?: string | null; on?: boolean; idp?: string; invited?: boolean } = {}): Promise<FirstSetupWorld> {
    const world = await firstSetupState();
    const account = { mode, version: 1 };
    world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.beginner_mode", on: toggled }] } };
    world.replies["users.get"] = () => ({ ok: true, item: { ...SELF, logins: SELF.logins.map((login) => ({ ...login, idp })), guide_mode: account.mode ?? "standard", guide_mode_chosen: account.mode !== null, version: account.version } });
    world.replies["users.update"] = (item: Row) => {
      Object.assign(account, { mode: item["guide_mode"], version: account.version + 1 });
      return { ok: true, item: { version: account.version } };
    };
    if (invited) world.replies = { ...world.replies, "teams.list": listOf([MEMBER]) };
    await openAs(world, "/");
    await at("/setup");
    return world;
  }
  /** 起動が読む進め方も、アカウントの今の値にして開く */
  const openAs = (world: FirstSetupWorld, path: string) => {
    const { guide_mode, logins } = (world.replies["users.get"] as () => { item: { guide_mode: "beginner" | "standard"; logins: typeof SELF.logins } })().item;
    return openWorld(path, world, { samples: false, self: { guide_mode, ...(logins.some(({ idp }) => idp === "github") ? { github_signin: true } : { github_signin: undefined }) } });
  };

  it("進め方を選んでから、用意するものを見て、ステップを 1 つずつ開く。GitHub を開いても、本人が済んだと押すまで進まない", async () => {
    const opened = vi.fn((_url: string) => null);
    vi.stubGlobal("open", opened);
    const world = await openBeginner();
    await shows(() => one("main"), "進め方を選んでください", "後からいつでも変更できます");
    expect([radio("ビギナーモード")().checked, radio("通常モード")().checked]).toEqual([false, false]);
    expect([steps(), preparing()]).toEqual([[], []]);
    // 選ぶと、費用と年齢の条件を、始める前に出す
    await on(radio("ビギナーモード")).click();
    await shows(() => one('[data-part="setup-preparations"]'), "Claude の有料の契約", "全員（18 歳以上）", "18 歳未満の方は、今は最後まで進めません");
    await on(() => button("セットアップへ進む")).click();
    await stepsAre("team", "account", "repository", "github", "machine", "auth", "session");
    // 進んだ後は畳んで置き、進め方を変える道を残す
    expect(preparing().map((e) => (e as HTMLDetailsElement).open)).toEqual([false]);
    expect(textOf(preparing()[0])).toContain("進め方を設定で変更する");
    expect(sent(world, "users.update").map((item) => item["guide_mode"])).toEqual(["beginner"]);
    await shows(current, "次にすること: チームを作成", "1 人でも使えます");
    await shows(() => one(".nd-setup-later"), "ndf-home を作成");
    await on(() => button("作成", current())).click();

    await currentIs("account");
    await on(() => button("これから作成する", current())).click();
    expect(all("li", current()).filter((e) => e.dataset["setupStep"] === undefined)).toHaveLength(5);
    await on(() => button("GitHub の登録ページを開く", current())).click();
    await on(() => button("アカウントを作成した", current())).click();

    await currentIs("repository");
    expect((field("リポジトリの名前", current()) as HTMLInputElement).value).toBe("my-first-app");
    await on(() => button("GitHub で作成", current())).click();
    expect(opened.mock.calls.map(([to]) => to)).toEqual(["https://github.com/signup", expect.stringMatching(/^https:\/\/github\.com\/new\?(?=.*name=my-first-app)(?=.*visibility=private)/)]);
    await currentIs("repository");
    await on(() => button("リポジトリを作成した", current())).click();

    // 接続を待つ間は、進められる後のステップを名前から開ける
    await currentIs("github");
    await settle(() => expect(all('[role="img"], img', current()).map((e) => e.getAttribute("aria-label") ?? e.getAttribute("alt"))).toEqual([expect.stringMatching(/Only select repositories.*my-first-app/)]));
    expect(all("button", step("session")())).toEqual([]);
    await on(() => button("PC を登録", step("machine")())).click();
    await currentIs("machine");
    expect(all(".nd-setup-body")).toHaveLength(1);
    // OS ごとに、ターミナルの開き方と貼り付け方を出す
    const terminal = () => one('[data-part="terminal-steps"]', current());
    await on(() => button("macOS", current())).click();
    await shows(terminal, "Command + V");
    await on(() => button("Windows（WSL2）", current())).click();
    await shows(terminal, "Ubuntu");

    // 開き直しても選び直しにならず、続きから始まる
    await openAs(world, "/setup");
    await currentIs("github");
    await stateIs("repository", "done");
    world.machineSide("installed");
    await installApp(world, (path) => openAs(world, path));
    await currentIs("auth");
    await shows(current, "GitHub の許可は", "Claude の許可は");
  });

  it("通常モードを選ぶと、用意するものを見た後に今までの 6 つのステップを出し、開き直しても選び直しにならない", async () => {
    const world = await openBeginner();
    await on(radio("通常モード")).click();
    await on(() => button("セットアップへ進む")).click();
    const standard = ["team", "home", "github", "machine", "auth", "session"];
    await stepsAre(...standard);
    expect(all('[aria-current="step"]')).toEqual([]);
    await stateIs("home", "open");
    await openAs(world, "/setup");
    await stepsAre(...standard);
  });

  it("GitHub でサインインした人には、アカウントのステップが済んで見える", async () => {
    await openBeginner({ mode: "beginner", idp: "github" });
    await stateIs("account", "done");
  });

  it("招待された人には、チームとリポジトリのステップを出さない", async () => {
    await openBeginner({ mode: "beginner", invited: true });
    await shows(() => one("main"), "globex に参加しました");
    await stepsAre("account", "machine", "auth", "session");
    await currentIs("account");
  });

  it("トグルが Off なら、進め方を聞かず、今までのステップを出す", async () => {
    await openBeginner({ on: false });
    await settle(() => expect(steps()).toHaveLength(6));
    expect(textOf(one("main"))).not.toContain("進め方を選んでください");
  });
});
