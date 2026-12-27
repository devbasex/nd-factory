// よくする作業のアクションを、実物のフロントを操作して数える（docs/nd-factory/fewer-actions.md の「数え方」）。
// 使い方（リポジトリの根で。先に apps/web で npm run build と npx vite build --mode dummy を済ませ、
// npx vite preview と npx vite preview --mode dummy を起動しておく）:
//   node docs/nd-factory/mock/fewer-actions/count.mjs [書き出す場所] [作業の番号…]
// 書き出す場所（既定はこのファイルの隣）に、直した後のフロントの 1 手ずつの記録 counts-after.json を書く。作業の番号を渡したときは書かない。
// 直す前の記録（counts.json と now/）は、直す前のフロントでしか作れないので書き換えない。
// 1 つでも最後まで進めなければ終了コード 1 で終わる。nd-factory のフロントの外の手（ターミナル・IdP・GitHub・Claude の画面）は
// 操作できないので、out で手の数を書いて分ける
/* global URL, console, document, process, setTimeout, window */
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { localQuestionDigest, localQuestionsOf } from "../../../../packages/contracts/src/local-question.ts";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "../../../../apps/web/e2e/support/local-server.ts";
import { firstSetupWorld } from "../../../../apps/web/e2e/support/first-setup.ts";
import { serveNdfSettings, TURNS } from "../../../../apps/web/e2e/support/ndf-settings-world.ts";
import { signIn, stubNetwork } from "../../../../apps/web/e2e/support/network.ts";
import { SECRETS_PROJECT, secretsWorld, TALK_PATH, talkOfProject } from "../../../../apps/web/e2e/support/secrets-world.ts";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const DUMMY = "http://localhost:4174";
const PROD = "http://localhost:4173";
const WIDTHS = { pc: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };
const AT_ONCE = 4;

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const now = () => new Date().toISOString();

/** 1 つの作業の記録。kind は 移る・押す・選ぶ・入れる・確かめる・待つ・写す */
function recorder(page) {
  const steps = [];
  const act = async (kind, label, target, run) => {
    await target.waitFor({ state: "visible" });
    const scrolled = await target.evaluate(async (el) => {
      // 中身を読み終えると位置が動くので、0.2 秒のあいだ動かなくなってから測る
      let [top, still] = [NaN, 0];
      while (still < 4) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const next = el.getBoundingClientRect().top;
        still = next === top ? still + 1 : 0;
        top = next;
      }
      const r = el.getBoundingClientRect();
      const box = el.closest("dialog")?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
      return r.top < Math.max(0, box.top) - 1 || r.bottom > Math.min(window.innerHeight, box.bottom) + 1;
    });
    steps.push({ kind, label, scrolled, outside: false });
    await run(target);
  };
  const click = (kind) => (label, target) => act(kind, label, target, (t) => t.click());
  return {
    page,
    steps,
    move: click("移る"),
    press: click("押す"),
    confirm: click("確かめる"),
    choose: (label, target, value) => act("選ぶ", label, target, (t) => (value === undefined ? t.click() : t.selectOption(value))),
    type: (label, target, text) => act("入れる", label, target, (t) => t.fill(text)),
    wait: (label) => steps.push({ kind: "待つ", label, scrolled: false, outside: false }),
    copy: (label) => steps.push({ kind: "写す", label, scrolled: false, outside: true }),
    out: (kind, label) => steps.push({ kind, label, scrolled: false, outside: true }),
  };
}

// ---- 入口。どの作業も、会話か一覧を開いている所から始める ----
const main = (u) => u.page.locator("main");
const dialog = (u) => u.page.getByRole("dialog");
const button = (at, name) => at.getByRole("button", { name, exact: true });
async function account(u, link) {
  const menu = u.page.locator(".nd-account:visible");
  await u.press("アカウント欄を開く", menu.getByRole("button").first());
  await u.move(`「${link}」を押す`, link === "チーム" ? menu.locator('[data-account="team"]') : menu.getByRole("link", { name: link, exact: link !== "設定" }).first());
}
const part = (u, id) => main(u).locator(`[data-item="${id}"]`);
const item = (u, name, id) => u.press(`項目「${name}」を開く`, part(u, id).locator("> button"));
const isPhone = (u) => (u.page.viewportSize()?.width ?? 0) < 640;
const gone = (target) => target.waitFor({ state: "hidden" });
async function noDialog(u) {
  if ((await dialog(u).count()) > 0) throw new Error("確認のダイアログが出ている");
}

// ---- 作り物のサーバー ----
let rewritten = 0;
const container = (over) => ({
  machine_id: MACHINE, session_id: SES, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: 7,
  repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: now(), updated_at: new Date(Date.now() + (rewritten += 1)).toISOString(), ...over,
});
const become = (world, over) => void (world.replies["session_containers.list"] = listOf([container(over)]));
const secret = (n, name, delivery) => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`, holder: "team", name, kind: "env", delivery, has_value: true });

function teamWorld() {
  const world = newWorld();
  const ready = (kind, name) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null });
  world.machine = { ...world.machine, free_memory_bytes: 8 * 1024 ** 3 };
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
    "session_containers.list": listOf([]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "ndf_auths.get": { ok: true, item: { machine_id: MACHINE, statuses: [ready("github", null), ready("claude", "main")], reported_at: now(), running_sessions: 0, unused: [], logins: [] } },
  };
  return world;
}
async function serve(u, world, path) {
  await stubNetwork(u.page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(u.page, world);
  await enter(u, path);
  return world;
}
async function enter(u, path) {
  await signIn(u.page, `${PROD}${path}`);
  await u.page.locator(".nd-account:visible").waitFor();
}
async function talk(u, over = {}, secrets = []) {
  const world = teamWorld();
  world.session = sessionRow({ container_id: SES, place: { name: "web" }, place_state: over.state === "stopped" ? "stopped" : "running", session_id: "claude-1", name: "画面の直し" });
  world.replies["session_secrets.list"] = listOf(secrets);
  become(world, over);
  pushLines(world, [humanLine(1), humanLine(2)]);
  await serve(u, world, TALK);
  await u.page.locator(".nd-local-head").waitFor();
  return world;
}
/** シークレットとプロジェクトの作業の世界。registered なら、自分のシークレット ACME_API_KEY を projects へ渡すように登録してある */
async function serveSecrets(u, { world = secretsWorld(), path = "/", registered = false, projects = [SECRETS_PROJECT] } = {}) {
  world.replies["project_transfers.list"] = listOf([]);
  if (registered) world.calls.push({ name: "secrets.create", item: { holder: "user", name: "ACME_API_KEY", kind: "env", delivery: "always", value: "example-value", project_ids: projects } });
  return serve(u, world, path);
}
/** プロジェクトの設定は、そのプロジェクトのセッションの会話の見出しから開く */
async function openProject(u) {
  const world = await serveSecrets(u, { world: talkOfProject(SECRETS_PROJECT), path: TALK_PATH });
  await u.move("会話の見出しのプロジェクトの名前を押す", u.page.locator('.nd-local-head [data-part="project"]'));
  return world;
}
/** チームを作ってあり、PC の登録が side まで進んだ世界 */
async function setupWorld(u, side) {
  const world = await firstSetupWorld(u.page);
  world.calls.push({ name: "teams.create", item: {} });
  world.machineSide(side);
  return world;
}
const dummy = async (u, path = "/") => {
  await u.page.goto(`${DUMMY}${path}`);
  await u.page.locator("main h1").first().waitFor();
  await u.page.waitForFunction(() => document.querySelector('[data-state="loading"]') === null);
};
const callsOf = (world, name) => world.calls.filter((call) => call.name === name).length;
async function called(world, name) {
  for (let i = 0; callsOf(world, name) === 0; i += 1) {
    if (i > 400) throw new Error(`${name} が呼ばれない`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// ---- 続けて使う流れ ----
/** PC でコマンドを打ってから登録が終わるまで。code は確認コード、done は登録が終わると出るもの */
async function registerMachine(u, world, copy, code, done) {
  await u.press("コマンドの「コピー」を押す", copy);
  u.copy("コマンドを PC のターミナルへ貼る");
  u.out("移る", "PC のターミナルへ移る");
  u.out("押す", "ターミナルで Enter を押す");
  world.machineSide("found");
  await code.waitFor();
  u.wait("確認コードがフロントに出るのを待って戻る");
  u.copy("フロントの確認コードをターミナルへ写す");
  u.out("入れる", "ターミナルで確認コードを入れる");
  world.machineSide("installed");
  await done.waitFor();
  u.wait("インストールが終わるのを待ってページへ戻る");
}
/** NDF の認証の続けて許可。移ると、押さずに GitHub の許可が始まる */
async function allowAll(u, world) {
  const setup = main(u).locator('[data-part="auth-setup-wizard"]');
  await u.press("GitHub の「コードをコピーして許可の画面を開く」を押す", button(setup, "コードをコピーして許可の画面を開く"));
  await noDialog(u);
  u.copy("写したコードを GitHub へ貼る");
  u.out("入れる", "GitHub の画面でコードを入れる");
  u.out("押す", "GitHub の画面で許可する");
  world.approveGithub();
  const claude = button(setup, "許可の画面を開く");
  await claude.waitFor();
  u.wait("許可を終えて nd-factory へ戻る");
  await u.press("Claude の「許可の画面を開く」を押す", claude);
  await noDialog(u);
  u.out("押す", "Claude の画面で許可する");
  u.copy("Claude の画面の認証コードを写して戻る");
  u.wait("認証コードを持って nd-factory へ戻る");
  await u.type("認証コードを入れる", setup.getByLabel("認証コード"), "example-code");
  await u.press("「登録」を押す", button(setup, "登録"));
  await called(world, "ndf_auth_logins.code");
}
/** 一覧に無いシークレットを登録する。登録の欄が開いた所から始める */
async function fillSecret(u, area) {
  await u.type("検索の欄に名前を入れる", area.getByLabel("ツールを検索"), "ACME_API_KEY");
  await u.type("何のキーかを入れる", area.getByLabel("何のキーか"), "見本の用途");
  await u.type("値を入れる", area.getByLabel("値", { exact: true }), "example-value");
  u.copy("値を発行元の画面から写す");
  await u.press("「登録」を押す", button(area, "登録").last());
  await area.locator('[data-secret="ACME_API_KEY"]').waitFor();
}
/** ndf 設定を開いてキーで絞る。1 件に絞れると、その行が開いて値の欄が出る */
async function openNdfRow(u, scope) {
  await account(u, "ndf設定");
  if (scope !== undefined) {
    const chosen = button(main(u).getByRole("group", { name: "スコープ" }), scope);
    await u.choose(`スコープ「${scope}」を選ぶ`, chosen);
    // 切り替わる前の欄へ打つと、入れた語が切り替えで消える
    await main(u).locator('[aria-pressed="true"]').filter({ hasText: scope }).waitFor();
  }
  await u.type("キーの一部で検索する", main(u).getByLabel("設定を検索"), "fix_turns");
  return main(u).locator(`[data-ndf-key="${TURNS}"] [data-part="ndf-edit"]`);
}
const headMenu = async (u, name) => {
  const head = u.page.locator(".nd-local-head");
  await u.press("見出しの「⋯」を開く", head.getByRole("button", { name: "操作" }));
  await u.press(`「${name}」を押す`, button(head, name));
};
/** 承認待ちの行を押す。640 px 以上ではサイドバーの一覧、未満では一覧のページから開く */
async function openWaiting(u, text) {
  await u.move("「承認待ち・問い合わせ」を押す", u.page.locator('[data-nav="waiting"]:visible'));
  const rows = isPhone(u) ? main(u).locator("[data-row]") : u.page.locator(".nd-side-approvals [data-row]");
  await u.move("行を押す", (text === undefined ? rows : rows.filter({ hasText: text })).first());
}

/** よくする作業。id は設計書の表の番号 */
const TASKS = {
  M1: ["PC を登録する", async (u) => {
    const world = await setupWorld(u, "registering");
    // 直す前と同じく、1 台目を登録してある人が PC を足す道筋で数える
    world.replies = Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(world.replies), "machines.list": { value: listOf([world.machine]), enumerable: true } });
    await serve(u, world, "/");
    await account(u, "所有PC");
    await u.move("「PC を登録」を押す", main(u).getByRole("link", { name: "PC を登録" }).or(button(main(u), "PC を登録")).first());
    const screen = main(u).locator('[data-part="machine-register"]');
    await registerMachine(u, world, screen.getByRole("button", { name: /コピー/ }).first(), screen.locator('[data-step="found"]'), screen.locator('[data-step="done"]'));
  }],
  M2: ["登録した PC の NDF の認証（GitHub と Claude 1 件）を許可する", async (u) => {
    const world = await serve(u, await setupWorld(u, "installed"), "/me/machines/new");
    await u.move("登録のページの「次へ: NDF の認証を設定」を押す", main(u).getByRole("link", { name: "次へ: NDF の認証を設定" }));
    await allowAll(u, world);
  }],
  M3: ["PC で使用するチームを 1 つオフにする", async (u) => {
    await dummy(u);
    await account(u, "所有PC");
    await item(u, "使用するチーム", "teams");
    await u.choose("チームのチェックを外す", part(u, "teams").getByRole("checkbox", { name: "acme-lab" }));
    await part(u, "teams").getByText("使用するチームを保存しました").first().waitFor();
    await noDialog(u);
  }],
  M4: ["nd ランタイムを更新する（自動の更新がオフのとき）", async (u) => {
    const world = teamWorld();
    world.machine = { ...world.machine, runtime_outdated: true, runtime_update: { available_version: "0.2.0", supported: true, auto: false, state: null } };
    world.replies["machine_runtime.update"] = { ok: true, item: { machine_id: MACHINE, version: "0.2.0" } };
    await serve(u, world, "/");
    await account(u, "PC の動作環境に対応が必要です");
    await u.press("「更新」を押す", part(u, "environment").locator('[data-part="runtime-update"]').getByRole("button", { name: "更新" }));
    await called(world, "machine_runtime.update");
  }],
  M5: ["使わなくなった PC の登録を解除する", async (u) => {
    await dummy(u);
    await account(u, "所有PC");
    await item(u, "登録の解除", "removal");
    await u.press("「登録を解除」を押す", button(part(u, "removal"), "登録を解除"));
    await u.confirm("確かめのダイアログで「登録を解除」を押す", button(dialog(u), "登録を解除"));
    await gone(dialog(u));
  }],
  A1: ["自分のシークレットを 1 件登録する", async (u) => {
    await serveSecrets(u);
    await account(u, "シークレット");
    await u.press("「シークレットを登録」を押す", button(part(u, "secrets"), "シークレットを登録"));
    await fillSecret(u, part(u, "secrets"));
  }],
  A2: ["自分のシークレットの値を変える", async (u) => {
    const world = await serveSecrets(u, { registered: true });
    await account(u, "シークレット");
    const area = part(u, "secrets");
    await u.press("行の「値を入れ替える」を押す", area.getByRole("button", { name: "ACME_API_KEY の値を入れ替える" }));
    await u.type("値を入れる", area.getByLabel("新しい値"), "example-value-2");
    u.copy("値を発行元の画面から写す");
    await u.press("「入れ替える」を押す", button(area, "入れ替える"));
    await called(world, "secrets.update");
  }],
  A3: ["自分のシークレットを削除する", async (u) => {
    const world = await serveSecrets(u, { registered: true });
    await account(u, "シークレット");
    await u.press("行を押して詳細を開く", part(u, "secrets").locator('[data-secret="ACME_API_KEY"] [data-open]'));
    await u.press("詳細の終わりの「削除」を押す", button(part(u, "secrets"), "削除"));
    await u.confirm("確かめのダイアログで「削除」を押す", button(dialog(u), "削除"));
    await called(world, "secrets.delete");
  }],
  A4: ["Slack の通知先を追加する", async (u) => {
    await dummy(u);
    await account(u, "通知");
    await u.press("「Slack を追加」を押す", button(part(u, "notifications"), "Slack を追加"));
    await u.type("Webhook の URL を入れる", dialog(u).getByLabel(/Webhook/), ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/"));
    u.copy("Webhook の URL を Slack の画面から写す");
    await u.press("「追加」を押す", button(dialog(u), "追加"));
    await gone(dialog(u));
  }],
  A5: ["通知に詳しい内容を出す", async (u) => {
    await dummy(u);
    await account(u, "通知");
    await u.press("「詳しい内容を表示する」を押す", button(part(u, "notifications"), "詳しい内容を表示する").first());
    await part(u, "notifications").getByText("次の通知から、詳しい内容を表示します").first().waitFor();
    await noDialog(u);
  }],
  A6: ["許可されたドメインを追加する", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "許可されたドメイン", "domains");
    await u.type("ドメインを入れる", part(u, "domains").getByLabel("追加するドメイン"), "wiki.example.com");
    await u.press("「追加」を押す", button(part(u, "domains"), "追加"));
    // 見本のサーバーは、書いた名前でなく作り物の名前の行を足す
    await part(u, "domains").locator("[data-domain]").nth(2).waitFor();
  }],
  A7: ["サインイン方法をもう 1 つつなぐ", async (u) => {
    await dummy(u, "/?scenario=empty");
    await account(u, "設定");
    await item(u, "サインイン方法", "logins");
    await u.press("「GitHub と連携する」を押す", button(part(u, "logins"), "GitHub と連携する"));
    u.out("押す", "GitHub の画面で許可する");
    await main(u).locator('[data-part="link-note"]').waitFor();
    await noDialog(u);
  }],
  A8: ["自分のシークレットを渡すプロジェクトを足す", async (u) => {
    const world = await serveSecrets(u, { registered: true, projects: [] });
    await account(u, "シークレット");
    await u.press("行を押して詳細を開く", part(u, "secrets").locator('[data-secret="ACME_API_KEY"] [data-open]'));
    await u.choose("プロジェクトを選ぶ", part(u, "secrets").getByRole("checkbox", { name: "acme-web" }));
    await called(world, "secrets.update");
  }],
  T1: ["チームに人を招待する", async (u) => {
    await dummy(u);
    await account(u, "チーム");
    await item(u, "メンバーと招待", "members");
    const invite = part(u, "members").locator('[data-part="invite"]');
    await u.type("メールアドレスを入れる", invite.getByLabel("メールアドレス", { exact: true }), "new@example.com");
    await u.press("「招待してリンクをコピー」を押す", button(invite, "招待してリンクをコピー"));
    await main(u).getByText("招待しました。リンクをコピーしたので、相手に送ってください").first().waitFor();
    u.copy("リンクを相手へ送る画面に貼る");
  }],
  T2: ["チームを GitHub と接続する", async (u) => {
    const world = secretsWorld();
    const flow = "01935b4e-7c2a-7d10-8f3e-00000000a401";
    const repositories = [{ repository_id: 2001, name: "acme/web", linked: false, elsewhere: false, uses: [] }];
    Object.assign(world.replies, {
      "github_installations.start": { ok: true, item: { state: flow, install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${flow}`, authorize_url: `https://github.com/login/oauth/authorize?state=${flow}` } },
      "github_installations.verify": { ok: true, item: { state: flow, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "selected", repositories }] } },
      "github_installations.link": { ok: true, item: { team_id: TEAM, installation_id: 1001 } },
    });
    await u.page.route("https://github.com/apps/**", (route) => route.fulfill({ status: 302, headers: { location: `${PROD}/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${flow}` } }));
    await serveSecrets(u, { world });
    await account(u, "チーム");
    await item(u, "GitHub App 連携", "github");
    await u.move("「GitHub App インストール」を押す", button(part(u, "github"), "GitHub App インストール"));
    u.out("選ぶ", "GitHub の画面で組織を選ぶ");
    u.out("選ぶ", "GitHub の画面でリポジトリを選ぶ");
    u.out("押す", "GitHub の画面で「Install」を押す");
    await part(u, "github").getByText("GitHub App に接続しました").first().waitFor();
  }],
  T3: ["プロジェクトを作成する", async (u) => {
    await dummy(u);
    // いちばん短い道筋。設定の「チーム」から開くより 1 手少ない
    await u.press("ヘッダーのチームの切り替えを開く", u.page.locator("header").getByRole("button", { name: /すべてのチーム|全チーム/ }).first());
    await u.move("「acme にプロジェクトを作成」を押す", u.page.locator('a[href*="new=1"]:visible').first());
    const form = main(u).locator('[data-settings="projects"]');
    await u.choose("メインのリポジトリを選ぶ", form.getByRole("radio", { name: "メイン" }).nth(2));
    await u.press("名前が入ったまま「作成」を押す", button(form, "作成"));
    await part(u, "danger").waitFor();
  }],
  T4: ["プロジェクトにリポジトリを追加する", async (u) => {
    const world = await openProject(u);
    world.replies["repositories.add"] = { ok: true, item: { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a110", project_id: SECRETS_PROJECT } };
    await u.press("「リポジトリを追加」を押す", button(main(u), "リポジトリを追加"));
    await u.choose("追加するリポジトリを選ぶ", part(u, "repositories").locator('[data-part="add"]').getByRole("option", { name: "acme/docs", exact: true }));
    await called(world, "repositories.add");
  }],
  T5: ["プロジェクトのシークレットを 1 件登録する", async (u) => {
    await openProject(u);
    await u.press("行の「登録」を押す", part(u, "secrets").locator('[data-part="quick"] button'));
    await fillSecret(u, part(u, "secrets"));
  }],
  T6: ["プロジェクトに AWS の連携を設定する", async (u) => {
    const world = await openProject(u);
    world.replies["cloud_federations.update"] = { ok: true, item: { project_id: SECRETS_PROJECT, version: 2 } };
    await u.press("項目「クラウドの連携」を開く", part(u, "cloud-federation").locator(".nd-settings-head"));
    const aws = part(u, "cloud-federation").locator('[data-cloud="aws"]');
    await aws.locator('[data-part="cloud-guide"]').waitFor();
    u.out("移る", "AWS の画面で ID プロバイダーとロールを作る（手の数は数えない）");
    u.copy("ロールの ARN を AWS の画面から写す");
    await u.type("ロールの ARN を入れる", aws.getByLabel("ロールの ARN"), "arn:aws:iam::123456789012:role/example");
    await u.press("「保存」を押す", button(aws, "保存"));
    await called(world, "cloud_federations.update");
  }],
  T7: ["プロジェクトの共有文書の置き場を決める", async (u) => {
    const world = await openProject(u);
    world.replies["shared_document_places.update"] = { ok: true, item: { project_id: SECRETS_PROJECT, version: 2 } };
    const place = part(u, "shared-documents");
    await u.press("行の「選ぶ」を押す", place.locator('[data-part="quick"] button'));
    await u.choose("候補から選ぶ", place.locator('[data-part="below"]').getByRole("radio", { disabled: false }).first());
    await u.press("「このリポジトリを使用」を押す", button(place, "このリポジトリを使用"));
    await called(world, "shared_document_places.update");
  }],
  T8: ["プロジェクトのシークレットをツールから 1 件登録する", async (u) => {
    const world = await openProject(u);
    const area = part(u, "secrets");
    await u.press("行の「登録」を押す", area.locator('[data-part="quick"] button'));
    await u.choose("ツールを選ぶ", area.locator('[data-tool="openai"]'));
    await u.type("値を入れる", area.getByLabel("API キー", { exact: true }), "example-value");
    u.copy("値を発行元の画面から写す");
    await u.press("「登録」を押す", button(area, "登録").last());
    await called(world, "secrets.create");
  }],
  N1: ["ndf 設定の値を、自分のすべての PC で変える（ユーザー）", async (u) => {
    const world = await serveNdfSettings(u.page);
    await enter(u, "/");
    const edit = await openNdfRow(u);
    await u.type("値を入れる", edit.getByLabel("値（回）"), "4");
    await u.press("「保存」を押す", button(edit, "保存"));
    await called(world, "ndf_setting_changes.create");
  }],
  N2: ["ndf 設定の値を、リポジトリで変える（Pull Request）", async (u) => {
    const world = await serveNdfSettings(u.page);
    await enter(u, "/");
    const edit = await openNdfRow(u, "リポジトリ");
    await u.type("値を入れる", edit.getByLabel("値（回）"), "8");
    await u.press("値の横の「Pull Request を作成」を押す", button(edit, "Pull Request を作成"));
    await called(world, "ndf_setting_pulls.create");
  }],
  N3: ["ndf 設定のユーザーの値を削除する", async (u) => {
    const world = await serveNdfSettings(u.page);
    await enter(u, "/");
    const edit = await openNdfRow(u);
    await u.press("「値を削除」を押す", button(edit, "値を削除"));
    await called(world, "ndf_setting_changes.create");
  }],
  F1: ["サインインから最初のセッションを始めるまで", async (u) => {
    await stubNetwork(u.page, { loginReady: true, finishLogin: true });
    const world = await firstSetupWorld(u.page);
    await serveLocal(u.page, world);
    await u.page.goto(`${PROD}/`);
    const step = (id) => main(u).locator(`[data-setup-step="${id}"]`);
    await u.press("「Google でサインイン」を押す", u.page.locator('[data-state="signin"]').getByRole("button", { name: /Google/ }));
    u.out("選ぶ", "Google の画面でアカウントを選ぶ");
    await u.press("チームの名前が入ったまま「作成」を押す", button(step("team"), "作成"));
    await u.move("「GitHub App インストール」を押す", step("github").getByRole("button", { name: "GitHub App インストール" }));
    u.out("選ぶ", "GitHub の画面で組織を選ぶ");
    u.out("選ぶ", "GitHub の画面でリポジトリを選ぶ");
    u.out("押す", "GitHub の画面で「Install」を押す");
    await main(u).locator('[data-setup-step="github"][data-step-state="done"]').waitFor();
    const toAuth = step("auth").getByRole("link", { name: "認証を設定する" });
    await registerMachine(u, world, button(step("machine"), "コマンドをコピー"), step("machine").locator('[data-part="confirm-code"]'), toAuth);
    await u.move("「認証を設定する」を押す", toAuth);
    await allowAll(u, world);
    await u.press("「プロジェクトを作成してセッションを開始」を押す", button(step("session"), "プロジェクトを作成してセッションを開始"));
    await called(world, "session_containers.create");
  }],
  S1: ["新しいセッションを始める", async (u) => {
    const world = await talk(u);
    world.replies["session_containers.create"] = { ok: true, item: { session_id: SES, state: "preparing" } };
    await u.press("「新しいセッション」を押す", isPhone(u) ? u.page.locator('[data-nav="new-session"]') : u.page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }));
    await button(dialog(u), "開始").waitFor();
    // PC の認証を読み終えて PC が選ばれるまでは、「開始」を押しても始まらない
    await u.page.waitForFunction((id) => [...document.querySelectorAll("dialog select")].some((el) => el.value === id), MACHINE);
    await u.press("「開始」を押す", button(dialog(u), "開始"));
    await called(world, "session_containers.create");
  }],
  S2: ["承認待ちの 1 件を承認する", async (u) => {
    await dummy(u);
    await openWaiting(u);
    await u.press("「承認」を押す", button(u.page, "承認").last());
    await main(u).locator('[data-answered], [data-part="answered-notice"]').first().waitFor();
  }],
  S3: ["質問に選択肢で答える", async (u) => {
    const world = teamWorld();
    const input = { questions: [{ question: "請求書の一覧の並び順は", header: "並び順", multiSelect: false, options: [{ label: "新しい順" }, { label: "古い順" }] }] };
    const id = `${localQuestionDigest(localQuestionsOf(input))}-1767000000000`;
    world.session = sessionRow({ open_questions: [id], state: { kind: "asking", at: now() } });
    pushLines(world, [JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input }] } })]);
    world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e624" } };
    await serve(u, world, "/me");
    await openWaiting(u, "請求書の一覧の並び順は");
    await u.choose("選択肢を選ぶ", u.page.getByRole("radio", { name: "新しい順" }));
    await u.press("「回答を送信」を押す", button(u.page, "回答を送信"));
    await called(world, "local_inputs.create");
  }],
  S4: ["動いているセッションにシークレットを渡す", async (u) => {
    const world = await talk(u, {}, [secret(2, "ACME_API_KEY", "ask")]);
    world.replies["session_secrets.give"] = { ok: true, item: { session_id: SES, state: "running" } };
    await headMenu(u, "シークレットを渡す");
    await u.press("候補の 1 件が選ばれたまま「渡す」を押す", button(dialog(u), "渡す"));
    await called(world, "session_secrets.give");
  }],
  S5: ["セッションを停止する", async (u) => {
    const world = await talk(u);
    world.replies["session_containers.stop"] = { ok: true, item: { session_id: SES, state: "stopping" } };
    await headMenu(u, "停止");
    await called(world, "session_containers.stop");
  }],
  S6: ["停止中のセッションを再開する（いつも渡すシークレットだけ）", async (u) => {
    const world = await talk(u, { state: "stopped" }, [secret(1, "ACME_REGISTRY_TOKEN", "always")]);
    world.replies["session_containers.resume"] = { ok: true, item: { session_id: SES, state: "resuming" } };
    await u.press("「再開」を押す", u.page.locator('[data-control="resume"]:visible').first());
    await called(world, "session_containers.resume");
  }],
  S7: ["過去のセッションを 1 つ探して開く", async (u) => {
    await dummy(u);
    await u.move("「過去のセッション」を押す", u.page.getByRole("link", { name: /過去のセッション/ }));
    await u.type("名前の一部で検索する", main(u).getByRole("searchbox"), "web");
    await u.move("行を押す", main(u).locator("[data-local-session], .nd-session-row, li").getByRole("link").first());
  }],
  S8: ["過去のセッションを 1 つ削除する", async (u) => {
    await dummy(u);
    await u.move("「過去のセッション」を押す", u.page.getByRole("link", { name: /過去のセッション/ }));
    await u.choose("行のチェックを付ける", main(u).locator("li").getByRole("checkbox").first());
    await u.press("「選んだセッションを削除」を押す", main(u).getByRole("button", { name: /選んだセッションを削除/ }));
    await u.confirm("確かめのダイアログで「削除する」を押す", dialog(u).getByRole("button").last());
    await gone(dialog(u));
  }],
};

const [, , at = fileURLToPath(new URL(".", import.meta.url)), ...only] = process.argv;
const browser = await chromium.launch();
const jobs = Object.entries(TASKS).filter(([id]) => only.length === 0 || only.includes(id)).flatMap(([id, [name, run]]) => Object.entries(WIDTHS).map(([width, viewport]) => ({ id, name, run, width, viewport })));
const results = new Map();
let failed = 0;

async function count({ id, name, run, width, viewport }) {
  const context = await browser.newContext({ viewport, locale: "ja-JP", serviceWorkers: "block", permissions: ["clipboard-read", "clipboard-write"] });
  // 許可の画面は新しいタブで開く。外へは出ない
  await context.route(/^https:\/\/(github\.com|claude\.com|claude\.ai)\//, (route) => route.fulfill({ contentType: "text/html", body: "" }));
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const u = recorder(page);
  try {
    await run(u);
    results.set(`${id}/${width}`, { id, name, width, steps: u.steps });
  } catch (error) {
    failed += 1;
    console.log("NG", id, width, u.steps.map((s) => s.label).join(" → "), "|", String(error.message).split("\n").slice(0, 6).join(" "));
  }
  await context.close();
}
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) await count(job);
}));
await browser.close();

const rows = Object.keys(TASKS).flatMap((id) => Object.keys(WIDTHS).flatMap((width) => results.get(`${id}/${width}`) ?? []));
for (const { id, name, width, steps } of rows) {
  const here = steps.filter((s) => !s.outside);
  const outside = steps.filter((s) => s.outside && s.kind !== "写す");
  console.log([id, width, `nd-factory ${here.length}`, `外 ${outside.length}`, `写す ${steps.filter((s) => s.kind === "写す").length}`, `スクロール ${steps.filter((s) => s.scrolled).length}`, name].join(" | "));
}
if (failed === 0 && only.length === 0) await writeFile(`${at}/counts-after.json`, `${JSON.stringify(rows, null, 1)}\n`);
process.exitCode = failed === 0 ? 0 : 1;
