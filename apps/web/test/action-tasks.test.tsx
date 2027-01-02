import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupResultText } from "../../../packages/contracts/test/fixtures/cloud-setup-result.ts";
import { ACTION_TASKS, type ActionCounter, type ActionTarget, type ActionTaskName, assertActions, countTaskActions } from "../e2e/support/action-tasks.ts";
import { listOf, type LocalWorld, newWorld, sessionRow } from "../e2e/support/local-server.ts";
import { changesOf, MACHINE, ndfSettingsWorld, PROJECT as NDF_PROJECT, SES as NDF_SESSION, TURNS } from "../e2e/support/ndf-settings-world.ts";
import { SECRETS_PROJECT, secretsWorld, TALK_PATH, talkOfProject } from "../e2e/support/secrets-world.ts";
import { all, button, dialog, field, link, nameOf, named, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { closeApp, openApp, openWorld, receive, settle } from "./support/whole-app.tsx";

// 主な作業のアクションの数（docs/nd-factory/fewer-actions.md の「アクション」）。どの作業も、会話か一覧を開いている所から始め、終わりの表示まで進める。
// フロントの全体をスマートフォンの幅の形で描く。サインインから最初のセッションまで（F1）は、本物のブラウザーで通す e2e/budget.spec.ts が数える

type Task = Exclude<ActionTaskName, `F1 ${string}`>;

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const STARTED = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const TOKEN = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
const SECRET_NAME = "ACME_API_KEY";
const SECRET_VALUE = "example-secret-value";

// ---- 始める所 ----

const sentItems = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);
const called = (world: LocalWorld, name: string) => sentItems(world, name).length > 0;
const ownTeam = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
const setting = (id: string) => one(`main [data-item="${id}"]`);
const at = (path: string) => settle(() => expect(window.location.pathname + window.location.search).toBe(path));

/** アカウントのメニューを開いて、行を押す */
async function fromAccount(user: ActionCounter, row: (menu: HTMLElement) => HTMLElement): Promise<void> {
  await user.press(on(() => one(".nd-account > button")));
  await user.press(on(() => row(one(".nd-account"))));
}

/** 見本のデータのホームから、アカウントのメニューで設定へ移り、項目を開く */
async function openItem(user: ActionCounter, row: (menu: HTMLElement) => HTMLElement, id: string): Promise<void> {
  await openApp("/");
  await fromAccount(user, row);
  await user.press(on(() => one(":scope > button", setting(id))));
}

/** registered なら、自分のシークレットを 1 件、projects へ渡すように登録してある。シークレットの項目まで進む */
async function openMySecrets(user: ActionCounter, registered = false, projects: readonly string[] = [SECRETS_PROJECT]) {
  const world = secretsWorld();
  if (registered) world.calls.push({ name: "secrets.create", item: { holder: "user", name: SECRET_NAME, kind: "env", delivery: "always", value: SECRET_VALUE, project_ids: projects } });
  await openWorld("/", world);
  await fromAccount(user, (menu) => link("シークレット", menu));
  return { world, secrets: () => one('[data-part="secrets"]', setting("secrets")) };
}

/** プロジェクトの作業は、そのプロジェクトのセッションの会話を開いている所から、見出しのプロジェクトの名前で設定を開いて始める */
async function openProjectFromTalk(user: ActionCounter): Promise<LocalWorld> {
  const world = talkOfProject(SECRETS_PROJECT);
  await openWorld(TALK_PATH, world);
  await user.press(on(() => one('.nd-local-head [data-part="project"]')));
  await at(`/p/${SECRETS_PROJECT}/settings`);
  return world;
}

const containerRow = (id: string, state: string) => ({ machine_id: MACHINE, session_id: id, project_id: SECRETS_PROJECT, repository: "acme/web", branch: null, state, step: state === "preparing" ? "image" : state === "resuming" ? "claude" : null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: "2026-01-02T23:00:00.000Z", updated_at: `2026-01-02T23:${state === "stopped" ? "30" : "10"}:00.000Z` });

/** フロントから始めたセッションの会話を開く。一覧の行は、送った指示に合わせて変わる */
async function openTalk(rows: (world: LocalWorld) => readonly unknown[], replies: Record<string, unknown>): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "web" }, place_state: "running", session_id: "claude-1" }) });
  Object.assign(world.replies, {
    "teams.list": ownTeam,
    "projects.list": listOf([{ project_id: SECRETS_PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    ...replies,
  });
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf(rows(world)) });
  await openWorld(`/m/${MACHINE}/c/${CONTAINER}/sessions/claude-1`, world, { samples: false });
  await settle(() => void one(".nd-local-head"));
  return world;
}

/** アカウントのメニューの「ndf設定」を開き、キーの一部で検索する。1 件に絞れると、その行が開いて値の欄が出る */
async function searchNdfSetting(user: ActionCounter, scope?: string) {
  const world = ndfSettingsWorld();
  await openWorld("/", world);
  await fromAccount(user, (menu) => link("ndf設定", menu));
  if (scope !== undefined) {
    await user.press(on(() => button(scope, named('[role="group"]', "スコープ"))));
    // 切り替わる前の欄へ打つと、入れた語が切り替えで消える
    await settle(() => expect(button(scope).getAttribute("aria-pressed")).toBe("true"));
  }
  await user.fill(on(() => field("設定を検索")), "fix_turns");
  return { world, edit: () => one(`[data-ndf-key="${TURNS}"] [data-part="ndf-edit"]`) };
}

/** 登録の欄を埋めて「登録」を押す。一覧に無いものは、検索に入れた語が名前になる */
async function registerSecret(user: ActionCounter, secrets: () => HTMLElement): Promise<void> {
  await user.fill(on(() => field("ツールを検索", secrets())), SECRET_NAME);
  await user.fill(on(() => field(/^何のキーか/, secrets())), "見本の用途");
  await user.fill(on(() => field("値", secrets())), SECRET_VALUE);
  await user.press(on(() => button("登録", secrets())));
  await settle(() => void one(`[data-secret="${SECRET_NAME}"]`, secrets()));
}

/** ツールの名前から登録する。用途は初めから入っている */
async function registerTool(user: ActionCounter, secrets: () => HTMLElement): Promise<void> {
  await user.press(on(() => one('[data-tool="openai"]', secrets())));
  await user.fill(on(() => field("API キー", secrets())), SECRET_VALUE);
  await user.press(on(() => button("登録", secrets())));
  await settle(() => void one('[data-secret="OPENAI_API_KEY"]', secrets()));
}

let copied: string[] = [];

const TASKS: Record<Task, (user: ActionCounter) => Promise<void>> = {
  // 「次へ」で続けて許可が始まり、GitHub はコードを写して開く 1 つのボタン、Claude は入っている名前 main で始まる。決まった行き先なので、外のリンクの確認は出ない
  "M2 登録した PC の NDF の認証（GitHub と Claude 1 件）を許可する": async (user) => {
    const opened: string[] = [];
    vi.stubGlobal("open", (url?: string | URL) => (opened.push(String(url)), null));
    const [githubSite, claudeSite] = ["https://github.com/login/device", "https://claude.ai/oauth/authorize?code=true&state=example"];
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
    const now = new Date().toISOString();
    const status = (kind: string, name: string | null = null) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null });
    const login = (n: number, over: object) => ({ login_id: `aul_01935b4e-7c2a-7d10-8f3e-00000000e80${n}`, removal: false, state: "waiting", user_code: null, public_key: null, problem: null, phase: null, build_steps: null, image_started_at: null, phase_reported_at: null, created_at: now, expires_at: "2099-01-03T00:10:00.000Z", ...over });
    const done = { state: "succeeded", url: null, user_code: null, public_key: null };
    let allowed = false;
    const world = newWorld();
    const count = (name: string) => sentItems(world, name).length;
    // 始めたログインと、相手のサービスで許可したかに合わせて、PC が知らせる状態を変える
    const auths = () => {
      const github = login(1, { kind: "github", name: null, url: githubSite, user_code: "ABCD-1234", ...(allowed ? done : {}) });
      const claude = login(2, { kind: "claude", name: "main", url: claudeSite, public_key: publicKey, ...(count("ndf_auth_logins.code") > 0 ? done : {}) });
      return {
        statuses: [...(allowed ? [status("github")] : []), ...(count("ndf_auth_logins.code") > 0 ? [status("claude", "main")] : [])],
        logins: [claude, github].slice(2 - Math.min(2, count("ndf_auth_logins.create"))),
      };
    };
    Object.assign(world.replies, {
      "teams.list": ownTeam,
      "projects.list": listOf([]),
      "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
      "machine_registrations.create": { ok: true, item: { machine_id: MACHINE, code: "example-registration-code-1", confirm_code: "123456", commands: { macos: "nd-runtime setup", linux: "nd-runtime setup" }, expires_at: "2099-01-03T00:10:00.000Z" } },
      "machine_registrations.get": { ok: true, item: { machine_id: MACHINE, step: "ready", name: "acme-pc", os: "linux", update: false, attempts_left: 3, containers: "ready", runtime_outdated: false, expires_at: "2099-01-03T00:10:00.000Z" } },
      "ndf_auth_logins.create": () => ({ ok: true, item: { login_id: login(count("ndf_auth_logins.create"), {}).login_id, state: "requested" } }),
      "ndf_auth_logins.code": { ok: true, item: { login_id: login(2, {}).login_id, state: "sent" } },
      "ndf_auths.get": () => ({ ok: true, item: { machine_id: MACHINE, reported_at: now, running_sessions: 0, unused: [], ...auths() } }),
    });
    await openWorld("/me/machines/new", world, { samples: false });
    await user.press(on(() => link("次へ: NDF の認証を設定")));
    const setup = () => one('[data-part="auth-setup-wizard"]');
    await user.press(on(() => button(/コードをコピーして許可の画面を開く/, setup())));
    expect(opened).toEqual([githubSite]);
    expect(copied).toEqual(["ABCD-1234"]);
    noDialog();
    allowed = true;
    const claude = on(() => button("許可の画面を開く", setup()));
    await user.waitBack(claude);
    expect(sentItems(world, "ndf_auth_logins.create")).toMatchObject([{ machine_id: MACHINE, kind: "github" }, { machine_id: MACHINE, kind: "claude", name: "main" }]);
    await user.press(claude);
    expect(opened).toEqual([githubSite, claudeSite]);
    noDialog();
    // Claude で許可し、認証コードを持って戻る
    const code = on(() => field("認証コード", setup()));
    await user.waitBack(code);
    await user.fill(code, "example-auth-code");
    await user.press(on(() => button("登録", setup())));
    await settle(() => expect(textOf(one('[data-part="auth-setup"]'))).toContain("の認証がそろいました"));
  },
  // チェックを外すと確認を出さずに「終わるまで続ける」でオフにする
  "M3 使用するチームを 1 つオフにする": async (user) => {
    await openItem(user, (menu) => link("所有PC", menu), "teams");
    const box = () => field("acme-lab", setting("teams")) as HTMLInputElement;
    await settle(() => expect(box().checked).toBe(true));
    await user.press(on(box));
    await settle(() => expect(textOf(setting("teams"))).toContain("使用するチームを保存しました"));
    noDialog();
  },
  // 要対応があれば、アカウントのメニューの一番上の 1 件から、直す項目へ直に移る
  "M4 nd ランタイムを更新する（自動の更新がオフ）": async (user) => {
    const world = newWorld();
    world.machine = { ...world.machine, runtime_outdated: true, runtime_update: { available_version: "0.2.0", supported: true, auto: false, state: null } };
    Object.assign(world.replies, { "teams.list": ownTeam, "projects.list": listOf([]), "session_queues.list": listOf([]), "machine_runtime.update": { ok: true, item: { machine_id: MACHINE, version: "0.2.0" } } });
    await openWorld("/", world);
    await fromAccount(user, (menu) => link("PC の動作環境に対応が必要です", one('[data-account="attention"]', menu)));
    await user.press(on(() => button("更新する", one('[data-part="runtime-update"]', setting("environment")))));
    await settle(() => expect(called(world, "machine_runtime.update")).toBe(true));
  },
  // 理由の種類は「使わなくなった」を選んでおく。会話が読めなくなり戻せないので、確認は残す
  "M5 PC の登録を解除する": async (user) => {
    await openItem(user, (menu) => link("所有PC", menu), "removal");
    await user.press(on(() => button("登録を解除", setting("removal"))));
    await settle(() => expect((one("select", dialog()) as HTMLSelectElement).value).toBe("no_longer_used"));
    await user.press(on(() => button("登録を解除", dialog())));
    await settle(noDialog);
  },
  // 登録を押すと、ツールの検索と一覧が先に出る。ツールは選ばず、渡すプロジェクトは候補が 1 つなので選んである
  "A1 自分のシークレットを 1 件登録する": async (user) => {
    const { world, secrets } = await openMySecrets(user);
    await user.press(on(() => button("シークレットを登録", secrets())));
    await registerSecret(user, secrets);
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "user", name: SECRET_NAME, project_ids: [SECRETS_PROJECT] })]);
  },
  "A9 自分のシークレットをツールから 1 件登録する": async (user) => {
    const { world, secrets } = await openMySecrets(user);
    await user.press(on(() => button("シークレットを登録", secrets())));
    await registerTool(user, secrets);
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ name: "OPENAI_API_KEY", tool: "openai", description: "OpenAI API のモデルの呼び出し" })]);
  },
  // 行の「値を入れ替える」で、詳細と値の欄が一度に開く
  "A2 自分のシークレットの値を変える": async (user) => {
    const { world, secrets } = await openMySecrets(user, true);
    await user.press(on(() => button(`${SECRET_NAME} の値を入れ替える`, secrets())));
    await user.fill(on(() => field("新しい値", secrets())), SECRET_VALUE);
    await user.press(on(() => button("入れ替える", secrets())));
    await settle(() => expect(textOf(secrets())).toContain("値を入れ替えました"));
    expect(sentItems(world, "secrets.update")).toEqual([{ holder: "user", secret_id: expect.any(String), value: SECRET_VALUE, version: 1 }]);
  },
  // 行を押してチェックを変えるだけで保存する
  "A8 自分のシークレットを渡すプロジェクトを足す": async (user) => {
    const { world, secrets } = await openMySecrets(user, true, []);
    await user.press(on(() => one(`[data-secret="${SECRET_NAME}"] [data-open]`, secrets())));
    await user.press(on(() => field("acme-web", secrets())));
    await settle(() => expect(textOf(secrets())).toContain("acme-web へ渡すようにしました"));
    expect(sentItems(world, "secrets.update")).toEqual([{ holder: "user", secret_id: expect.any(String), project_ids: [SECRETS_PROJECT], version: 1 }]);
  },
  // 値は二度と表示できず戻せないので、削除の確認は残す。削除は詳細の終わりにある
  "A3 自分のシークレットを削除する": async (user) => {
    const { world, secrets } = await openMySecrets(user, true);
    await user.press(on(() => one(`[data-secret="${SECRET_NAME}"] [data-open]`, secrets())));
    await user.press(on(() => button("削除", secrets())));
    await user.press(on(() => button("削除", dialog())));
    await settle(() => expect(all(`[data-secret="${SECRET_NAME}"]`)).toEqual([]));
    expect(sentItems(world, "secrets.delete")).toHaveLength(1);
  },
  // アカウントのメニューの「通知」から直に開く。URL を写すのは Slack の側でしか発行できないので残る
  "A4 Slack の通知先を追加する": async (user) => {
    await openApp("/");
    await fromAccount(user, (menu) => link("通知", menu));
    // 見本の通知先は 2 つある
    const targets = () => all('[data-part="notification-targets"] [data-target]', setting("notifications"));
    await settle(() => expect(targets()).toHaveLength(2));
    await user.press(on(() => button("Slack を追加", setting("notifications"))));
    await user.fill(on(() => field(/^Slack の Incoming Webhook の URL/, dialog())), ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/"));
    await user.press(on(() => button("追加", dialog())));
    await settle(() => expect(targets()).toHaveLength(3));
  },
  // 戻せるので確認を出さない。だれに読まれうるかは、切り替えの説明にいつも書く
  "A5 通知に詳しい内容を出す": async (user) => {
    await openApp("/");
    await fromAccount(user, (menu) => link("通知", menu));
    const show = () => button("詳しい内容を表示する", setting("notifications"));
    await settle(() => expect(textOf(document.getElementById(show().getAttribute("aria-describedby")!))).toContain("Slack のプレビューを見た人"));
    await user.press(on(show));
    await settle(() => expect(textOf(setting("notifications"))).toContain("次の通知から、詳しい内容を表示します"));
    noDialog();
  },
  // 新しくつなぐときは確認を出さない。IdP から戻ると、つないだアカウントの名前と「連携を解除」が出る（IdP の中の手は数えない）
  "A7 サインイン方法をもう 1 つつなぐ": async (user) => {
    await openApp("/?scenario=empty");
    await fromAccount(user, (menu) => link(/^設定/, menu));
    await user.press(on(() => one(":scope > button", setting("logins"))));
    await user.press(on(() => button("GitHub と連携する", setting("logins"))));
    // ダミーの IdP は、戻った状態を置いてページを読み込み直す
    await settle(() => expect(sessionStorage.getItem("nd.dummy.link")).not.toBeNull());
    await openApp(window.location.pathname + window.location.search);
    await settle(() => expect(textOf(one('[data-part="link-note"]'))).toContain("GitHub の ops@example.com と連携しました"));
    button("連携を解除", one('[data-part="link"]'));
    noDialog();
  },
  // 招く欄は項目の中にあり、「招待してリンクをコピー」の 1 回で招いてリンクを写す。写したリンクは nd-factory の外で相手へ送る（数えない）
  "T1 チームに人を招待する": async (user) => {
    await openItem(user, (menu) => one('[data-account="team"]', menu), "members");
    const invite = () => one('[data-part="invite"]', setting("members"));
    await user.fill(on(() => field("メールアドレス", invite())), "invited-1@example.com");
    await user.press(on(() => button("招待してリンクをコピー", invite())));
    await settle(() => expect(all('main [data-part="note"]').map(textOf)).toContain("招待しました。リンクをコピーしたので、相手に送ってください"));
    expect(copied.join()).toContain("?invitation=inv_");
  },
  // GitHub のページ（外の手。数えない）で「選んだリポジトリだけ」を許して戻ると、選ぶ欄を出さずにそのまま接続する
  "T2 チームを GitHub と接続する（GitHub で選んだリポジトリだけを許す）": async (user) => {
    const flow = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    const world = secretsWorld();
    const repositories = ["acme/web", "acme/docs"].map((name, k) => ({ repository_id: 2001 + k, name, linked: false, elsewhere: false, uses: [] }));
    Object.defineProperties(world.replies, Object.getOwnPropertyDescriptors({
      "github_installations.start": { ok: true, item: { state: flow, install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${flow}`, authorize_url: `https://github.com/login/oauth/authorize?state=${flow}` } },
      "github_installations.verify": { ok: true, item: { state: flow, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "selected", repositories }] } },
      "github_installations.link": { ok: true, item: { team_id: TEAM, installation_id: 1001 } },
    }));
    await openWorld("/", world);
    await fromAccount(user, (menu) => one('[data-account="team"]', menu));
    await user.press(on(() => one(":scope > button", setting("github"))));
    await user.press(on(() => button("GitHub App インストール", setting("github"))));
    await settle(() => expect(sessionStorage.getItem("nd.github")).toContain(flow));
    await openWorld(`/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${flow}`, world);
    await settle(() => expect(textOf(one('[data-part="github-note"]', setting("github")))).toBe("GitHub App に接続しました"));
    expect(sentItems(world, "github_installations.link")).toEqual([expect.objectContaining({ installation_id: 1001, repository_ids: [2001, 2002] })]);
  },
  // メインのリポジトリを先に選ぶと、その名前が名前の欄に入っている
  "T3 プロジェクトを作成する": async (user) => {
    await openApp("/");
    await user.press(on(() => one(".nd-teams > button")));
    await user.press(on(() => one('a[href*="new=1"]')));
    const projects = () => one('main [data-settings="projects"]');
    await user.press(on(() => all('input[type="radio"]', projects()).filter((e) => nameOf(e) === "メイン")[2]!));
    await settle(() => expect((field("名前", projects()) as HTMLInputElement).value).toBe("docs"));
    await user.press(on(() => button("作成", projects())));
    await settle(() => void setting("danger"));
  },
  // 選んだら足し、「追加」は押さない
  "T4 プロジェクトにリポジトリを追加する": async (user) => {
    const world = await openProjectFromTalk(user);
    world.replies["repositories.add"] = { ok: true, item: { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a110", project_id: SECRETS_PROJECT } };
    await user.press(on(() => button("リポジトリを追加", one("main"))));
    await user.press(on(() => named('[role="option"]', "acme/docs", one('[data-part="add"]', setting("repositories")))));
    await settle(() => expect(all('main [data-save-result] [role="status"]').map(textOf)).toContain("acme/docs: リポジトリを追加しました"));
    expect(sentItems(world, "repositories.add")).toEqual([expect.objectContaining({ project_id: SECRETS_PROJECT, github_repo: "acme/docs" })]);
  },
  // 登録の欄は A1 と同じ。行のボタンが、項目と登録の欄をまとめて開く
  "T5 プロジェクトのシークレットを 1 件登録する": async (user) => {
    const world = await openProjectFromTalk(user);
    await user.press(on(() => one('[data-part="quick"] button', setting("secrets"))));
    await registerSecret(user, () => setting("secrets"));
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "project", project_id: SECRETS_PROJECT, name: SECRET_NAME })]);
  },
  // まだ設定していないので、「管理者に頼む」は開いている。依頼文のコピーと、管理者の返事を写すことは数えない
  "T6 プロジェクトに AWS の連携を設定する": async (user) => {
    const world = await openProjectFromTalk(user);
    world.replies["cloud_federations.update"] = { ok: true, item: { project_id: SECRETS_PROJECT, version: 2 } };
    await user.press(on(() => one(".nd-settings-head", setting("cloud-federation"))));
    const aws = () => one('[data-cloud="aws"]', setting("cloud-federation"));
    // 管理者は、届いた依頼文のスクリプトの値で答える
    await settle(() => void one('[data-part="cloud-admin"] pre', aws()));
    const sent = one('[data-part="cloud-admin"] pre', aws()).textContent;
    const valueOf = (name: string) => new RegExp(`^${name}='(.+)'$`, "m").exec(sent)![1]!;
    const reply = setupResultText({ cloud: "aws", issuer: valueOf("issuer"), subject: valueOf("subject"), account: { number: "123456789012", id: null }, candidates: [{ value: "arn:aws:iam::123456789012:role/acme-deploy" }] });
    await user.fill(on(() => field(/^管理者から届いた文字/, aws())), reply);
    await user.press(on(() => button("保存", aws())));
    await settle(() => expect(sentItems(world, "cloud_federations.update")).toEqual([expect.objectContaining({ project_id: SECRETS_PROJECT, cloud: "aws", role_arn: "arn:aws:iam::123456789012:role/acme-deploy" })]));
  },
  // 候補を選んでもすぐ保存せず、読める人の数を見てから決める
  "T7 プロジェクトの共有文書の置き場を決める": async (user) => {
    const world = await openProjectFromTalk(user);
    world.replies["shared_document_places.update"] = { ok: true, item: { project_id: SECRETS_PROJECT, version: 2 } };
    await user.press(on(() => one('[data-part="quick"] button', setting("shared-documents"))));
    await user.press(on(() => one('[data-part="below"] input[type="radio"]:enabled', setting("shared-documents"))));
    await user.press(on(() => button("このリポジトリを使用", setting("shared-documents"))));
    await settle(() => expect(sentItems(world, "shared_document_places.update")).toEqual([expect.objectContaining({ project_id: SECRETS_PROJECT })]));
  },
  "T8 プロジェクトのシークレットをツールから 1 件登録する": async (user) => {
    const world = await openProjectFromTalk(user);
    await user.press(on(() => one('[data-part="quick"] button', setting("secrets"))));
    await registerTool(user, () => setting("secrets"));
    expect(sentItems(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "project", project_id: SECRETS_PROJECT, name: "OPENAI_API_KEY", tool: "openai" })]);
  },
  "N1 ndf 設定の値を自分のすべての PC で変える（ユーザー）": async (user) => {
    const { world, edit } = await searchNdfSetting(user);
    await user.fill(on(() => field("値（回）", edit())), "4");
    await user.press(on(() => button("保存", edit())));
    await settle(() => expect(textOf(edit())).toContain("変更を保存しました"));
    expect(sentItems(world, "ndf_setting_changes.create")).toMatchObject([{ machine_id: MACHINE, scope: "user", key: TURNS, value: "4", expected: "3" }]);
  },
  // 値の横の「Pull Request を作成」で、変更に加える手を挟まずに 1 回で出す
  "N2 ndf 設定の値をリポジトリで変える（Pull Request）": async (user) => {
    const { world, edit } = await searchNdfSetting(user, "リポジトリ");
    await user.fill(on(() => field("値（回）", edit())), "8");
    await user.press(on(() => button("Pull Request を作成", edit())));
    await settle(() => expect(textOf(edit())).toContain("PC が Pull Request を作成します"));
    expect(sentItems(world, "ndf_setting_pulls.create")).toMatchObject([{ project_id: NDF_PROJECT, machine_id: MACHINE, place: NDF_SESSION, changes: [{ key: TURNS, value: "8", expected: "5" }] }]);
  },
  // 削除は戻せるので確認を出さない。次に効く値はボタンの横に書いてある
  "N3 ndf 設定のユーザーの値を削除する": async (user) => {
    const { world, edit } = await searchNdfSetting(user);
    await settle(() => void one('[data-part="ndf-remove-note"]', edit()));
    world.replies["ndf_setting_changes.get"] = changesOf([], { user_values: [] });
    await user.press(on(() => button("値を削除", edit())));
    await settle(() => expect(textOf(edit())).toContain("値の削除を保存しました"));
    noDialog();
    expect(sentItems(world, "ndf_setting_changes.create")).toMatchObject([{ scope: "user", key: TURNS, value: null, expected: "3" }]);
  },
  // スマートフォンの幅では、会話の下端の帯の「新しいセッション」から、一覧へ移らずに始める
  // 最初の 1 件の案内（first-guide.md）に沿う。GitHub で設定の Pull Request をマージする手は外の手なので数えない。送った後は、Pull Request ができるまで押すものが無い
  "F2 最初のセッションが始まってから最初の Issue の PR ができるまで（案内に沿う・承認の範囲は後で決める・Issue は 1 件を選ぶ）": async (user) => {
    const at = "2026-01-02T23:00:00.000Z";
    const given: { pull: string; merged: boolean; task: object | null } = { pull: "handed", merged: false, task: null };
    const run = { repo: "web", github: "acme/web", issue: 12, title: "ボタンの文言", result: "running", step: null, reason: null, pr: 15, usd: 0, started_at: at, updated_at: at, steps: null };
    const facts = () => ({ ndf: given.merged, branches: [], github_login: "octocat", approval_elsewhere: false });
    const world = await openTalk(() => [{ ...containerRow(CONTAINER, "running"), repository_facts: facts() }], {
      "feature_flags.get": { ok: true, item: { flags: [{ name: "first_guide", on: true }] } },
      "first_guides.get": () => ({ ok: true, item: { guide: { closed: false, task: given.task, seen_at: null, created_at: at }, reads_default_branch: true } }),
      "ndf_setting_changes.get": () => ({ ok: true, item: { machine_id: MACHINE, repository_writable: true, user_values: [], user_problems: [], changes: [], pulls: [{ change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000e601", repository: "acme/web", changes: [], prepare: true, state: given.pull, number: given.pull === "open" ? 1 : null, conflicts: [], problem: null, text: "", created_at: at, updated_at: at }] } }),
      "issue_candidates.list": (item: { assignee?: string }) => listOf(item.assignee === "octocat" ? [{ project_id: SECRETS_PROJECT, repository: "acme/web", issue: "acme/web#12", number: 12, title: "ボタンの文言", url: "https://github.com/acme/web/issues/12", author: null, milestone: null, rank: null, updated_at: at }] : []),
      "session_queues.list": () => listOf(given.task === null ? [] : [{ machine_id: MACHINE, session_id: CONTAINER, received_at: at, queue: { state: null, reason: null, concurrency: 1, running: 1, items: [], runs: [run] } }]),
      "local_inputs.list": listOf([]),
      "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e901", state: "pending" } },
    });
    const step = (name: string) => one(`[data-guide-step="${name}"]`);
    // 1・2. セッションの準備と、設定の Pull Request ができるのを待って開く
    await settle(() => expect(one('[data-part="setup-pull"]').dataset["pull"]).toBe("preparing"));
    given.pull = "open";
    await receive();
    const pull = on(() => link("Pull Request #1 を開く", step("setup")));
    await user.waitBack(pull);
    await user.press(pull);
    // 3・4. GitHub でマージして戻り、案内に届くのを待って、承認の範囲を後に回す
    given.merged = true;
    await receive();
    const later = on(() => button("あとで決める", step("approval")));
    await user.waitBack(later);
    await user.press(later);
    // 5・6. Issue を選ぶと頼む文が入力欄に入る。送るのは本人
    await user.press(on(() => one('[data-issue="12"]', step("task"))));
    await user.press(on(() => button("送る", one(".nd-composer"))));
    await settle(() => expect(JSON.stringify(sentItems(world, "local_inputs.create"))).toContain("Issue #12 だけを進めてください"));
    // Pull Request ができた実行が届いても、本人の答えを待つ段は無い
    given.task = { project_id: SECRETS_PROJECT, repository: "acme/web", number: 12, tracker: null, pr: 15, started_at: at, finished_at: null };
    await receive();
    await settle(() => expect(step("task").dataset["view"]).toBe("running"));
  },
  "S1 新しいセッションを始める": async (user) => {
    // 必須の NDF の認証（GitHub と Claude）がそろったマシンだけを始める先に選べる
    const ready = (kind: string) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null });
    const world = await openTalk((now) => [containerRow(CONTAINER, "running"), ...(called(now, "session_containers.create") ? [containerRow(STARTED, "preparing")] : [])], {
      "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: SECRETS_PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
      "ndf_auths.get": { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map(ready), reported_at: "2026-01-02T23:10:00.000Z", running_sessions: 1, unused: [], logins: [] } },
      "session_containers.create": { ok: true, item: { session_id: STARTED, state: "preparing" } },
    });
    await user.press(on(() => one('[data-nav="new-session"]')));
    // PC の認証を読み終えて PC が選ばれるまでは、「開始」を押しても何も始めない
    await settle(() => expect((field("PC", dialog()) as HTMLSelectElement).value).toBe(MACHINE));
    await user.press(on(() => button("開始", dialog())));
    await settle(() => expect(all("h1, h2").map(textOf)).toContain("セッションを準備しています"));
    expect(called(world, "session_containers.create")).toBe(true);
  },
  // 渡せる候補が 1 件なら選んである。渡すと取り戻せないので、名前を見せて「渡す」を押す手は残す
  "S4 動いているセッションにシークレットを渡す（候補 1 件）": async (user) => {
    const world = await openTalk(() => [containerRow(CONTAINER, "running")], {
      "session_secrets.list": listOf([{ secret_id: TOKEN, holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "ask", has_value: true }]),
      "session_secrets.give": { ok: true, item: { session_id: CONTAINER, state: "running" } },
    });
    const head = () => one(".nd-local-head");
    await user.press(on(() => button(/の操作$/, head())));
    await user.press(on(() => button("シークレットを渡す", head())));
    await settle(() => expect((field(/ACME_REGISTRY_TOKEN/, dialog()) as HTMLInputElement).checked).toBe(true));
    await user.press(on(() => button("渡す", dialog())));
    await settle(() => expect(textOf(head())).toContain("このセッションに渡すシークレットに追加しました"));
    expect(sentItems(world, "session_secrets.give")).toEqual([{ machine_id: MACHINE, session_id: CONTAINER, secret_ids: [TOKEN] }]);
  },
  // 停止は再開すれば続けられるので確認を出さず、止まると「再開」が出る
  "S5 セッションを停止する": async (user) => {
    await openTalk((world) => [containerRow(CONTAINER, called(world, "session_containers.stop") ? "stopped" : "running")], { "session_containers.stop": { ok: true, item: { session_id: CONTAINER, state: "stopping" } } });
    await user.press(on(() => button(/の操作$/, one(".nd-local-head"))));
    await user.press(on(() => button("停止", one(".nd-local-head"))));
    await settle(() => void one('[data-control="resume"]'));
    noDialog();
  },
  // 選ぶもの（開始時に選んだ回だけ渡すもの）が無ければ、渡すものを見せるダイアログを出さずに再開する
  "S6 停止中のセッションを再開する（いつも渡すシークレットだけ）": async (user) => {
    const world = await openTalk((now) => [containerRow(CONTAINER, called(now, "session_containers.resume") ? "resuming" : "stopped")], {
      "session_containers.resume": { ok: true, item: { session_id: CONTAINER, state: "resuming" } },
      "session_secrets.list": listOf([{ secret_id: TOKEN, holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true }]),
    });
    await user.press(on(() => one('[data-control="resume"]')));
    await settle(() => expect(all("h1, h2").map(textOf)).toContain("セッションを準備しています"));
    expect(sentItems(world, "session_containers.resume")).toEqual([{ machine_id: MACHINE, session_id: CONTAINER, secret_ids: [TOKEN] }]);
  },
};

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  await openApp("/");
  await closeApp();
}, 60_000);
beforeEach(() => {
  copied = [];
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text: string) => void copied.push(text) }, configurable: true });
});
afterEach(async () => {
  await closeApp();
  Reflect.deleteProperty(window.navigator, "clipboard");
});

const inBrowser = (name: ActionTaskName): name is Extract<ActionTaskName, `F1 ${string}`> => name.startsWith("F1 ");

describe("主な作業のアクションの数", () => {
  for (const { name, actions } of ACTION_TASKS) {
    if (inBrowser(name)) continue;
    it(`${name} はアクション ${actions} で終わる`, async () => {
      const user = countTaskActions();
      await TASKS[name](user);
      assertActions(name, user.count(), actions);
    });
  }

  it("アクションは、押す・選ぶ・入れる・待って戻るを 1 つずつ数え、決めた数より増えても減っても落ちる", async () => {
    const act1 = async () => {};
    const target: ActionTarget = { click: act1, fill: act1, selectOption: act1, waitFor: act1 };
    const user = countTaskActions();
    await user.press(target);
    await user.select(target, "b");
    await user.fill(target, "作り物の名前");
    await user.waitBack(target);
    expect(user.count()).toBe(4);
    expect(() => assertActions("作り物の作業", 4, 4)).not.toThrow();
    expect(() => assertActions("作り物の作業", 4, 3)).toThrow("増えた");
    expect(() => assertActions("作り物の作業", 4, 5)).toThrow("減った");
  });
});
