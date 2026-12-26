// よくする作業のアクションを、実物のフロントを操作して数える（docs/nd-factory/fewer-actions.md の「数え方」）。
// 使い方（リポジトリの根で。先に apps/web で npm run build と npx vite build --mode dummy を済ませ、
// npx vite preview と npx vite preview --mode dummy を起動しておく）:
//   node docs/nd-factory/mock/fewer-actions/count.mjs [書き出す場所] [作業の番号…]
// 書き出す場所（既定はこのファイルの隣）に、1 手ずつの記録 counts.json と、ページの写し now/<番号>-<幅>.webp を書く。
// 1 つでも最後まで進めなければ終了コード 1 で終わる。nd-factory のフロントの外の手（ターミナル・IdP・GitHub・Claude の画面）は
// 操作できないので、out で手の数を書いて分ける
/* global Buffer, URL, console, document, process, setTimeout, window */
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { localQuestionDigest, localQuestionsOf } from "../../../../packages/contracts/src/local-question.ts";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "../../../../apps/web/e2e/support/local-server.ts";
import { signIn, stubNetwork } from "../../../../apps/web/e2e/support/network.ts";

const { chromium } = createRequire(new URL("../../../../apps/web/package.json", import.meta.url))("@playwright/test");
const DUMMY = "http://localhost:4174";
const PROD = "http://localhost:4173";
const WIDTHS = { pc: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };
const AT_ONCE = 4;

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
const TURNS = "fix.max_turns";
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const now = () => new Date().toISOString();

/** 1 つの作業の記録。kind は 移る・押す・選ぶ・入れる・確かめる・待つ・写す */
function recorder(page, shot) {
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
    shot,
  };
}

// ---- 入口。どの作業も、会話か一覧を開いている所から始める ----
const main = (u) => u.page.locator("main");
const dialog = (u) => u.page.getByRole("dialog");
const button = (at, name) => at.getByRole("button", { name, exact: true });
async function account(u, link) {
  const menu = u.page.locator(".nd-account:visible");
  await u.press("アカウント欄を開く", menu.getByRole("button").first());
  await u.move(`「${link}」を押す`, menu.getByRole("link", { name: link, exact: typeof link === "string" && link !== "設定" }).first());
}
const item = (u, name, id) => u.press(`項目「${name}」を開く`, main(u).locator(`[data-item="${id}"] > button`));
const body = (u, id) => main(u).locator(`[data-item="${id}"] .nd-settings-body`);
const gone = (target) => target.waitFor({ state: "hidden" });

// ---- 作り物のサーバー ----
const machineOk = (world) => ({ ...world.machine, free_memory_bytes: 8 * 1024 ** 3 });
const statusOf = (kind, name = null, state = "ready") => ({ kind, name, state, usage_percent: null, resets_at: null });
const auths = (over = {}) => ({ ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [], ...over } });
const loginOf = (over) => ({ login_id: LOGIN, kind: "github", name: null, removal: false, state: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null, problem: null, phase: null, build_steps: null, image_started_at: null, phase_reported_at: null, created_at: now(), expires_at: "2099-01-03T00:10:00.000Z", ...over });
const registration = (over = {}) => ({ ok: true, item: { machine_id: MACHINE, step: "waiting", name: null, os: null, update: false, attempts_left: 3, containers: null, runtime_outdated: false, expires_at: "2099-01-03T00:10:00.000Z", ...over } });
let rewritten = 0;
const container = (over) => ({
  machine_id: MACHINE, session_id: SES, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: 7,
  repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: now(), updated_at: new Date(Date.now() + (rewritten += 1)).toISOString(), ...over,
});
const become = (world, over) => void (world.replies["session_containers.list"] = listOf([container(over)]));
const secret = (n, name, delivery) => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`, holder: "team", name, kind: "env", delivery, has_value: true });

function teamWorld() {
  const world = newWorld();
  world.machine = machineOk(world);
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
    "session_containers.list": listOf([]),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "notification_targets.list": listOf([]),
    "allowed_domains.list": listOf([]),
    "secrets.list": listOf([]),
    "github_installations.list": listOf([]),
    "ndf_auths.get": auths({ statuses: [statusOf("github"), statusOf("claude", "main")], reported_at: now() }),
    "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
    "machine_registrations.get": registration(),
    "machine_registrations.create": { ok: true, item: { machine_id: MACHINE, code: "example-registration-code-1", confirm_code: "123456", commands: { macos: "nd-runtime setup --code example-registration-code-1", linux: "nd-runtime setup --code example-registration-code-1" }, expires_at: "2099-01-03T00:10:00.000Z" } },
  };
  return world;
}
async function serve(u, world, path) {
  await stubNetwork(u.page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(u.page, world);
  await signIn(u.page, `${PROD}${path}`);
  await u.page.locator(".nd-account:visible").waitFor();
  return world;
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
async function registerMachine(u, world) {
  const screen = main(u).locator('[data-part="machine-register"]');
  await screen.locator('[data-step="waiting"]').waitFor();
  await u.shot();
  await u.press("コマンドの「コピー」を押す", screen.getByRole("button", { name: /コピー/ }).first());
  u.copy("コマンドを PC のターミナルへ貼る");
  u.out("移る", "PC のターミナルへ移る");
  u.out("押す", "ターミナルで Enter を押す");
  world.replies["machine_registrations.get"] = registration({ step: "found", name: "acme-pc", os: "linux" });
  await screen.locator('[data-step="found"]').waitFor();
  u.wait("確認コードがフロントに出るのを待って戻る");
  u.copy("フロントの確認コードをターミナルへ写す");
  u.out("入れる", "ターミナルで確認コードを入れる");
  world.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-pc", os: "linux", containers: "ready" });
  world.replies["machines.list"] = listOf([world.machine]);
  await screen.locator('[data-step="done"]').waitFor();
  u.wait("インストールが終わるのを待ってページへ戻る");
}
// 許可したドメインが 1 件も無い、初めての人の形で数える。外のリンクの確認が毎回出る
async function openOutside(u, name) {
  await u.confirm(`外のリンクの確認で「開く」を押して ${name} へ移る`, button(dialog(u), "開く"));
  await gone(dialog(u));
}
async function allowAll(u, world) {
  const setup = main(u).locator('[data-part="auth-setup"]');
  world.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
  await u.press("「2 件を続けて許可」を押す", setup.getByRole("button", { name: /続けて許可/ }));
  world.replies["ndf_auths.get"] = auths({ logins: [loginOf({})] });
  await setup.locator('[data-part="ndf-auth-user-code"]').waitFor();
  await u.shot("auth");
  // コードに「コピー」が無いので、選んで写す
  await u.press("GitHub の「許可の画面を開く」を押す", setup.getByText("許可の画面を開く"));
  await openOutside(u, "GitHub");
  u.copy("コードを選んで写し、GitHub の画面へ貼る");
  u.out("入れる", "GitHub の画面でコードを入れる");
  u.out("押す", "GitHub の画面で許可する");
  u.wait("許可を終えて nd-factory へ戻る");
  world.replies["ndf_auths.get"] = auths({ statuses: [statusOf("github")], logins: [loginOf({ state: "succeeded", url: null, user_code: null })] });
  await button(setup, "ログインを始める").waitFor();
  const claude = LOGIN.replace(/1$/, "2");
  world.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: claude, state: "requested" } };
  await u.press("Claude アカウントの名前（main が入っている）のまま「ログインを始める」を押す", button(setup, "ログインを始める"));
  // 見本と同じ、形だけの公開鍵
  const key = `B${"A".repeat(86)}`;
  world.replies["ndf_auths.get"] = auths({ statuses: [statusOf("github")], logins: [loginOf({ login_id: claude, kind: "claude", name: "main", url: "https://claude.com/oauth", user_code: null, public_key: key })] });
  await setup.getByLabel("認証コード").waitFor();
  await u.press("Claude の「許可の画面を開く」を押す", setup.getByText("許可の画面を開く"));
  await openOutside(u, "Claude");
  u.out("押す", "Claude の画面で許可する");
  u.copy("Claude の画面の認証コードを写して戻る");
  u.wait("認証コードを持って nd-factory へ戻る");
  await u.type("認証コードを入れる", setup.getByLabel("認証コード"), "example-code");
  // 作り物の鍵では暗号化できないので、押した手だけを数える
  await button(setup, "登録").waitFor();
  u.steps.push({ kind: "押す", label: "「登録」を押す", scrolled: false, outside: false });
  world.replies["ndf_auths.get"] = auths({ statuses: [statusOf("github"), statusOf("claude", "main")], reported_at: now(), logins: [loginOf({ login_id: claude, kind: "claude", name: "main", state: "succeeded", url: null, user_code: null })] });
  await setup.getByText("の認証がそろいました").waitFor();
}
async function fillSecret(u, area, withProject) {
  await u.press("「シークレットを登録」を押す", button(area, "シークレットを登録"));
  await u.choose("ツールから「その他」を選ぶ", button(area, "その他"));
  await u.type("名前を入れる", area.getByLabel("名前", { exact: true }), "ACME_API_KEY");
  await u.type("値を入れる", area.getByLabel("値", { exact: true }), "example-value");
  u.copy("値を発行元の画面から写す");
  if (withProject) await u.choose("渡すプロジェクト（1 つだけ）を選ぶ", area.getByRole("checkbox").first());
  await u.shot();
  await u.press("「登録」を押す", button(area, "登録"));
}
const ndfDefinition = { key: TURNS, description: "失敗を直す回数の上限", description_en: null, unit: "回", class: "normal", scopes: ["user", "pc", "repo"], pending: false, settable: true, rule: { type: "integer", minimum: 1, maximum: 9 } };
function ndfWorld() {
  const world = teamWorld();
  world.session = sessionRow({ container_id: SES, session_id: SES, name: "acme-web" });
  world.machine = { ...world.machine, runtime_version: "0.10.0" };
  become(world, {});
  const changes = { machine_id: MACHINE, user_values: [{ key: TURNS, value: "3" }], changes: [], user_problems: [], pulls: [], repository_writable: true };
  world.replies["ndf_settings.list"] = listOf([{
    machine_id: MACHINE, place: SES, ndf_version: "12.3.19", problem: null, definitions: [ndfDefinition], unknown: [], read_at: now(), received_at: now(),
    values: [{ key: TURNS, scope: "repo", value: "5", path: ".ndf/config.toml", merged: [], unused: [{ scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", reason: "overridden" }], after_removal: [{ removed: "user", scope: "repo", value: "5", path: ".ndf/config.toml" }, { removed: "repo", scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml" }] }],
  }]);
  world.replies["ndf_setting_changes.get"] = { ok: true, item: changes };
  world.replies["ndf_setting_changes.create"] = { ok: true, item: { change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000e901", state: "pending" } };
  world.replies["ndf_setting_pulls.create"] = { ok: true, item: { change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000e901", state: "pending" } };
  return world;
}
const openNdfRow = async (u) => {
  await account(u, "ndf設定");
  await u.type("キーの一部で検索する", main(u).getByLabel("設定を検索"), "fix");
  await u.press("設定の行を開く", main(u).locator(`[data-ndf-key="${TURNS}"]`).getByRole("button").first());
};
const headMenu = async (u, name) => {
  const head = u.page.locator(".nd-local-head");
  await u.press("見出しの「⋯」を開く", head.getByRole("button", { name: "操作" }));
  await u.press(`「${name}」を押す`, button(head, name));
};

/** よくする作業。id は設計書の表の番号 */
const TASKS = {
  M1: ["PC を登録する", async (u) => {
    const world = teamWorld();
    await serve(u, world, "/");
    await account(u, "所有PC");
    await u.move("「PC を登録」を押す", main(u).getByRole("link", { name: "PC を登録" }).or(button(main(u), "PC を登録")).first());
    await registerMachine(u, world);
  }],
  M2: ["登録した PC の NDF の認証（GitHub と Claude 1 件）を許可する", async (u) => {
    const world = teamWorld();
    world.replies["ndf_auths.get"] = auths();
    await serve(u, world, "/me/machines/new");
    world.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-pc", os: "linux", containers: "ready" });
    await u.move("登録のページの「次へ: NDF の認証を設定」を押す", main(u).getByRole("link", { name: "次へ: NDF の認証を設定" }));
    await allowAll(u, world);
  }],
  M3: ["PC で使用するチームを 1 つオフにする", async (u) => {
    await dummy(u);
    await account(u, "所有PC");
    await item(u, "使用するチーム", "teams");
    await u.choose("チームのチェックを外す", body(u, "teams").getByRole("checkbox", { name: "acme-lab" }));
    await u.choose("動いているセッションの扱いを選ぶ", dialog(u).getByRole("combobox"), "off_keep");
    await u.shot();
    await u.confirm("確かめのダイアログで「オフにする」を押す", dialog(u).getByRole("button").last());
    await gone(dialog(u));
  }],
  M4: ["nd ランタイムを更新する（自動の更新がオフのとき）", async (u) => {
    const world = teamWorld();
    world.machine = { ...world.machine, runtime_outdated: true, runtime_update: { available_version: "0.2.0", supported: true, auto: false, state: null } };
    world.replies["machine_runtime.update"] = { ok: true, item: { machine_id: MACHINE } };
    await serve(u, world, "/");
    await account(u, "設定");
    await u.move("上の「対応する」を押す", main(u).locator('[data-part="next"]').getByRole("link"));
    await u.shot();
    await u.press("「更新」を押す", body(u, "environment").locator('[data-part="runtime-update"]').getByRole("button"));
    await called(world, "machine_runtime.update");
  }],
  M5: ["使わなくなった PC の登録を解除する", async (u) => {
    await dummy(u);
    await account(u, "所有PC");
    await item(u, "登録の解除", "removal");
    await u.press("「登録を解除」を押す", button(body(u, "removal"), "登録を解除"));
    await u.choose("理由の種類を選ぶ", dialog(u).getByRole("combobox"), "no_longer_used");
    await u.shot();
    await u.confirm("確かめのダイアログで「登録を解除」を押す", button(dialog(u), "登録を解除"));
    await gone(dialog(u));
  }],
  A1: ["自分のシークレットを 1 件登録する", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "シークレット", "secrets");
    await fillSecret(u, body(u, "secrets"), true);
    await button(body(u, "secrets"), "シークレットを登録").waitFor();
  }],
  A2: ["自分のシークレットの値を変える", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "シークレット", "secrets");
    const area = body(u, "secrets");
    await u.press("行の「変更」を押す", area.getByRole("button", { name: "ACME_REGISTRY_TOKEN を変更" }));
    await u.type("値を入れる", area.getByLabel(/値/).first(), "example-value-2");
    u.copy("値を発行元の画面から写す");
    await u.shot();
    await u.press("「保存」を押す", button(area, "保存"));
    await button(area, "シークレットを登録").waitFor();
  }],
  A3: ["自分のシークレットを削除する", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "シークレット", "secrets");
    await u.press("行の「削除」を押す", body(u, "secrets").getByRole("button", { name: "ACME_REGISTRY_TOKEN を削除" }));
    await u.shot();
    await u.confirm("確かめのダイアログで「削除」を押す", button(dialog(u), "削除"));
    await gone(dialog(u));
  }],
  A4: ["Slack の通知先を追加する", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "通知", "notifications");
    await u.press("「Slack を追加」を押す", button(body(u, "notifications"), "Slack を追加"));
    await u.type("Webhook の URL を入れる", dialog(u).getByLabel(/Webhook/), ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/"));
    u.copy("Webhook の URL を Slack の画面から写す");
    await u.shot();
    await u.press("「追加」を押す", button(dialog(u), "追加"));
    await gone(dialog(u));
  }],
  A5: ["通知に詳しい内容を出す", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "通知", "notifications");
    await u.press("「詳しい内容を表示する」を押す", button(body(u, "notifications"), "詳しい内容を表示する"));
    await u.shot();
    await u.confirm("確かめのダイアログで「詳しい内容を表示する」を押す", button(dialog(u), "詳しい内容を表示する"));
    await gone(dialog(u));
  }],
  A6: ["許可されたドメインを追加する", async (u) => {
    await dummy(u);
    await account(u, "設定");
    await item(u, "許可されたドメイン", "domains");
    await u.type("ドメインを入れる", body(u, "domains").getByLabel("追加するドメイン"), "wiki.example.com");
    await u.shot();
    await u.press("「追加」を押す", button(body(u, "domains"), "追加"));
    // 見本のサーバーは、書いた名前でなく作り物の名前の行を足す
    await body(u, "domains").locator("[data-domain]").nth(2).waitFor();
  }],
  A7: ["サインイン方法をもう 1 つつなぐ", async (u) => {
    await dummy(u, "/?scenario=empty");
    await account(u, "設定");
    await item(u, "サインイン方法", "logins");
    await u.press("「GitHub と連携する」を押す", button(body(u, "logins"), "GitHub と連携する"));
    u.out("押す", "GitHub の画面で許可する");
    await dialog(u).waitFor();
    await u.shot();
    await u.confirm("確かめのダイアログで「連携する」を押す", button(dialog(u), "連携する"));
    await gone(dialog(u));
  }],
  T1: ["チームに人を招待する", async (u) => {
    await dummy(u);
    await account(u, "acme");
    await item(u, "メンバーと招待", "members");
    await u.press("「メンバーを招待」を押す", button(body(u, "members"), "メンバーを招待"));
    await u.type("メールアドレスを入れる", dialog(u).getByRole("textbox"), "new@example.com");
    await u.shot();
    await u.press("「招待する」を押す", dialog(u).getByRole("button").last());
    await gone(dialog(u));
    const copy = body(u, "members").getByRole("button", { name: "リンクをコピー" }).last();
    await u.press("招待の行の「リンクをコピー」を押す", copy);
    u.copy("リンクを相手へ送る画面に貼る");
  }],
  T2: ["チームを GitHub と接続する", async (u) => {
    await dummy(u);
    await u.page.route("https://github.com/**", (route) => {
      const state = new URL(route.request().url()).searchParams.get("state") ?? "";
      const back = `${DUMMY}/github/return?code=example-code&state=${encodeURIComponent(state)}&installation_id=1001&setup_action=install`;
      return route.fulfill({ contentType: "text/html", body: `<a id="back" href="${back}">back</a>` });
    });
    await account(u, "acme");
    await item(u, "GitHub App 連携", "github");
    await u.move("「GitHub App インストール」を押す", button(body(u, "github"), "GitHub App インストール"));
    u.out("選ぶ", "GitHub の画面で組織を選ぶ");
    u.out("選ぶ", "GitHub の画面でリポジトリを選ぶ");
    u.out("押す", "GitHub の画面で「Install」を押す");
    await u.page.locator("#back").click();
    const link = main(u).locator("[data-link-installation]").first();
    await link.waitFor();
    if (!(await link.getByRole("checkbox").first().isChecked())) await u.choose("使うリポジトリを選び直す", link.getByRole("checkbox").first());
    await u.shot();
    await u.press("「選んだリポジトリを接続」を押す", link.getByRole("button"));
    await gone(main(u).locator("[data-link-installation]").first());
  }],
  T3: ["プロジェクトを作成する", async (u) => {
    await dummy(u);
    // いちばん短い道筋。設定の「チーム」から開くより 1 手少ない
    await u.press("ヘッダーのチームの切り替えを開く", u.page.locator("header").getByRole("button", { name: /すべてのチーム|全チーム/ }).first());
    await u.move("「acme にプロジェクトを作成」を押す", u.page.locator('a[href*="new=1"]:visible').first());
    await u.type("名前を入れる", body(u, "projects").getByLabel("名前", { exact: true }), "acme-docs");
    await u.choose("メインのリポジトリを選ぶ", body(u, "projects").getByRole("radio", { name: "メイン" }).nth(2));
    await u.shot();
    await u.press("「作成」を押す", button(body(u, "projects"), "作成"));
    await main(u).locator('[data-section="danger"]').waitFor();
  }],
  T4: ["プロジェクトにリポジトリを追加する", async (u) => {
    await dummy(u);
    await account(u, "acme-web");
    const part = main(u).getByRole("region", { name: "リポジトリ", exact: true });
    await u.choose("追加するリポジトリを選ぶ", part.getByLabel("追加するリポジトリ"), { label: "acme/docs" });
    await u.shot();
    await u.press("「追加」を押す", button(part, "追加"));
    // 見本のサーバーは足した行を返さないので、送り終えて選択が戻るまでを見る
    await u.page.waitForFunction((el) => el.value === "", await part.getByLabel("追加するリポジトリ").elementHandle());
  }],
  T5: ["プロジェクトのシークレットを 1 件登録する", async (u) => {
    await dummy(u);
    await account(u, "acme-web");
    const part = main(u).getByRole("region", { name: "シークレット", exact: true });
    await fillSecret(u, part, false);
    await button(part, "シークレットを登録").waitFor();
  }],
  T6: ["プロジェクトに AWS の連携を設定する", async (u) => {
    await dummy(u);
    await account(u, "acme-web");
    const part = main(u).getByRole("region", { name: "クラウドの連携", exact: true });
    await u.press("「クラウド側の準備の手順」を開く", button(part, "クラウド側の準備の手順").first());
    u.out("移る", "AWS の画面で ID プロバイダーとロールを作る（手の数は数えない）");
    u.copy("ロールの ARN を AWS の画面から写す");
    await u.type("ロールの ARN を入れる", part.getByLabel("ロールの ARN"), "arn:aws:iam::123456789012:role/example");
    await u.shot();
    await u.press("「保存」を押す", part.getByRole("button", { name: "保存" }).first());
  }],
  N1: ["ndf 設定の値を、自分のすべての PC で変える（ユーザー）", async (u) => {
    const world = await serve(u, ndfWorld(), "/");
    await openNdfRow(u);
    const edit = main(u).locator('[data-part="ndf-edit"]');
    await u.type("値を入れる", edit.getByLabel("値（回）"), "4");
    await u.shot();
    await u.press("「保存」を押す", button(edit, "保存"));
    await called(world, "ndf_setting_changes.create");
  }],
  N2: ["ndf 設定の値を、リポジトリで変える（Pull Request）", async (u) => {
    const world = await serve(u, ndfWorld(), "/");
    await account(u, "ndf設定");
    await u.choose("スコープ「リポジトリ」を選ぶ", button(main(u), "リポジトリ"));
    await u.type("キーの一部で検索する", main(u).getByLabel("設定を検索"), "fix");
    await u.press("設定の行を開く", main(u).locator(`[data-ndf-key="${TURNS}"]`).getByRole("button").first());
    const edit = main(u).locator('[data-part="ndf-edit"]');
    await u.type("値を入れる", edit.getByLabel("値（回）"), "8");
    await u.press("「変更に加える」を押す", button(edit, "変更に加える"));
    await u.shot();
    await u.press("「Pull Request を作成」を押す", main(u).getByRole("button", { name: "Pull Request を作成" }));
    await called(world, "ndf_setting_pulls.create");
  }],
  N3: ["ndf 設定のユーザーの値を削除する", async (u) => {
    const world = await serve(u, ndfWorld(), "/");
    await openNdfRow(u);
    await u.press("「値を削除」を押す", button(main(u), "値を削除"));
    await u.shot();
    await u.confirm("確かめのダイアログで「値を削除」を押す", button(dialog(u), "値を削除"));
    await called(world, "ndf_setting_changes.create");
  }],
  F1: ["サインインから最初のセッションを始めるまで", async (u) => {
    const world = teamWorld();
    Object.assign(world, { session: null });
    Object.assign(world.replies, { "teams.list": listOf([]), "projects.list": listOf([]), "repositories.list": listOf([]), "machines.list": listOf([]), "local_sessions.list": listOf([]), "ndf_auths.get": auths(), "teams.create": { ok: true, item: { team_id: TEAM } } });
    await stubNetwork(u.page, { loginReady: true, finishLogin: true, samples: true });
    await serveLocal(u.page, world);
    await u.page.goto(`${PROD}/`);
    const step = (id) => main(u).locator(`[data-setup-step="${id}"]`);
    await u.press("「Google でサインイン」を押す", u.page.locator('[data-state="signin"]').getByRole("button", { name: /Google/ }));
    u.out("選ぶ", "Google の画面でアカウントを選ぶ");
    // 1. チーム
    await step("team").waitFor();
    await u.shot("setup");
    await u.press("「チームを作成」を押す", button(step("team"), "チームを作成"));
    world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
    await u.press("名前が入ったまま「作成」を押す", button(dialog(u), "作成"));
    await gone(dialog(u));
    // 2. GitHub。結ぶ欄は T2 と同じページなので、GitHub の画面の手と「接続」をここで足す
    await u.move("「GitHub App 連携を設定する」を押す", step("github").getByRole("link", { name: "GitHub App 連携を設定する" }));
    await button(body(u, "github"), "GitHub App インストール").waitFor();
    u.steps.push({ kind: "移る", label: "「GitHub App インストール」を押す", scrolled: false, outside: false });
    u.out("選ぶ", "GitHub の画面で組織を選ぶ");
    u.out("選ぶ", "GitHub の画面でリポジトリを選ぶ");
    u.out("押す", "GitHub の画面で「Install」を押す");
    u.steps.push({ kind: "押す", label: "「選んだリポジトリを接続」を押す", scrolled: false, outside: false });
    world.replies["github_installations.list"] = listOf([{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web"], private_repositories: [], readers: null }]);
    const back = async () => {
      if ((u.page.viewportSize()?.width ?? 0) < 640) await u.move("ヘッダーの「nd-factory」を押してセットアップへ戻る", u.page.getByRole("banner").getByRole("link", { name: "nd-factory" }));
      else await u.move("サイドバーの「セットアップ」を押して戻る", u.page.locator('[data-part="setup-entry"]'));
      await step("machine").waitFor();
    };
    await back();
    // 3. PC
    await u.move("「PC を登録する」を押す", step("machine").getByRole("link", { name: "PC を登録する" }));
    await registerMachine(u, world);
    // 4. NDF の認証
    await u.move("「次へ: NDF の認証を設定」を押す", main(u).getByRole("link", { name: "次へ: NDF の認証を設定" }));
    await allowAll(u, world);
    await back();
    // 5. 最初のセッション。プロジェクトが無いので、ダイアログからプロジェクトの作成へ移って戻る
    await u.press("「セッションを開始」を押す", button(step("session"), "セッションを開始"));
    await dialog(u).locator('[data-part="no-projects"]').waitFor();
    await u.shot("no-project");
    await u.move("ダイアログの「プロジェクトを作成」を押す", dialog(u).getByRole("link"));
    await main(u).locator('[data-item="projects"]').waitFor();
    u.steps.push({ kind: "入れる", label: "プロジェクトの名前を入れる", scrolled: false, outside: false }, { kind: "選ぶ", label: "メインのリポジトリ（1 つだけ）を選ぶ", scrolled: false, outside: false }, { kind: "押す", label: "「作成」を押す", scrolled: false, outside: false });
    Object.assign(world.replies, { "projects.list": teamWorld().replies["projects.list"], "repositories.list": teamWorld().replies["repositories.list"], "session_containers.create": { ok: true, item: { session_id: SES, state: "preparing" } } });
    await u.page.goto(`${PROD}/t/${TEAM}?item=projects`);
    await u.page.locator(".nd-account:visible").waitFor();
    await back();
    await u.press("もう一度「セッションを開始」を押す", button(step("session"), "セッションを開始"));
    await dialog(u).locator('[data-part="repository"]').waitFor();
    become(world, { state: "preparing", step: "image" });
    await u.press("「開始」を押す", button(dialog(u), "開始"));
    await called(world, "session_containers.create");
  }],
  S1: ["新しいセッションを始める", async (u) => {
    const world = await talk(u);
    world.replies["session_containers.create"] = { ok: true, item: { session_id: SES, state: "preparing" } };
    if ((u.page.viewportSize()?.width ?? 0) < 640) await u.move("下端の「一覧」で一覧へ移る", u.page.getByText("一覧", { exact: true }).last());
    await u.press("「新しいセッション」を押す", u.page.getByRole("button", { name: "新しいセッション" }).first());
    await u.shot();
    await button(dialog(u), "開始").waitFor();
    await u.page.waitForFunction(() => ![...document.querySelectorAll("dialog .nd-dialog-actions button")].at(-1)?.matches(":disabled"));
    await u.press("「開始」を押す", button(dialog(u), "開始"));
    await called(world, "session_containers.create");
  }],
  S2: ["承認待ちの 1 件を承認する", async (u) => {
    await dummy(u);
    await u.move("「承認待ち・問い合わせ」を押す", u.page.getByRole("link", { name: /承認待ち・問い合わせ/ }).first());
    await u.move("行を押す", main(u).locator("[data-row]").first());
    await u.shot();
    await u.press("「承認」を押す", button(u.page, "承認").last());
  }],
  S3: ["質問に選択肢で答える", async (u) => {
    const world = teamWorld();
    const input = { questions: [{ question: "請求書の一覧の並び順は", header: "並び順", multiSelect: false, options: [{ label: "新しい順" }, { label: "古い順" }] }] };
    const id = `${localQuestionDigest(localQuestionsOf(input))}-1767000000000`;
    world.session = sessionRow({ open_questions: [id], state: { kind: "asking", at: now() } });
    pushLines(world, [JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input }] } })]);
    world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e624" } };
    await serve(u, world, "/me");
    await u.move("「承認待ち・問い合わせ」を押す", u.page.getByRole("link", { name: /承認待ち・問い合わせ/ }).first());
    await u.move("行を押す", main(u).locator("[data-row]").filter({ hasText: "請求書の一覧の並び順は" }));
    await u.choose("選択肢を選ぶ", u.page.getByRole("radio", { name: "新しい順" }));
    await u.shot();
    await u.press("「回答を送信」を押す", button(u.page, "回答を送信"));
    await called(world, "local_inputs.create");
  }],
  S4: ["動いているセッションにシークレットを渡す", async (u) => {
    const world = await talk(u, {}, [secret(2, "ACME_API_KEY", "ask")]);
    world.replies["session_secrets.give"] = { ok: true, item: { session_id: SES, state: "running" } };
    await headMenu(u, "シークレットを渡す");
    await u.choose("渡すもの（1 件だけ）を選ぶ", dialog(u).getByLabel(/ACME_API_KEY/));
    await u.shot();
    await u.press("「渡す」を押す", button(dialog(u), "渡す"));
    await called(world, "session_secrets.give");
  }],
  S5: ["セッションを停止する", async (u) => {
    const world = await talk(u);
    world.replies["session_containers.stop"] = { ok: true, item: { session_id: SES, state: "stopping" } };
    await headMenu(u, "停止");
    await u.shot();
    await u.confirm("確かめのダイアログで「停止する」を押す", button(dialog(u), "停止する"));
    await called(world, "session_containers.stop");
  }],
  S6: ["停止中のセッションを再開する（渡すシークレットがあるとき）", async (u) => {
    const world = await talk(u, { state: "stopped" }, [secret(1, "ACME_REGISTRY_TOKEN", "always")]);
    world.replies["session_containers.resume"] = { ok: true, item: { session_id: SES, state: "resuming" } };
    await u.press("「再開」を押す", u.page.locator('[data-control="resume"]:visible').first());
    await u.shot();
    await u.confirm("ダイアログで「再開」を押す", button(dialog(u), "再開"));
    await called(world, "session_containers.resume");
  }],
  S7: ["過去のセッションを 1 つ探して開く", async (u) => {
    await dummy(u);
    await u.move("「過去のセッション」を押す", u.page.getByRole("link", { name: /過去のセッション/ }));
    await u.type("名前の一部で検索する", main(u).getByRole("searchbox"), "web");
    await u.shot();
    await u.move("行を押す", main(u).locator("[data-local-session], .nd-session-row, li").getByRole("link").first());
  }],
  S8: ["過去のセッションを 1 つ削除する", async (u) => {
    await dummy(u);
    await u.move("「過去のセッション」を押す", u.page.getByRole("link", { name: /過去のセッション/ }));
    await u.choose("行のチェックを付ける", main(u).locator("li").getByRole("checkbox").first());
    await u.press("「選んだセッションを削除」を押す", main(u).getByRole("button", { name: /選んだセッションを削除/ }));
    await u.shot();
    await u.confirm("確かめのダイアログで「削除する」を押す", dialog(u).getByRole("button").last());
    await gone(dialog(u));
  }],
};

const [, , at = fileURLToPath(new URL(".", import.meta.url)), ...only] = process.argv;
await mkdir(`${at}/now`, { recursive: true });
const browser = await chromium.launch();
const jobs = Object.entries(TASKS).filter(([id]) => only.length === 0 || only.includes(id)).flatMap(([id, [name, run]]) => Object.entries(WIDTHS).map(([width, viewport]) => ({ id, name, run, width, viewport })));
const results = new Map();
let failed = 0;

async function count({ id, name, run, width, viewport }) {
  const context = await browser.newContext({ viewport, locale: "ja-JP", serviceWorkers: "block", permissions: ["clipboard-read", "clipboard-write"] });
  // 許可の画面は新しいタブで開く。外へは出ない
  await context.route(/^https:\/\/(github|claude)\.com\//, (route) => route.fulfill({ contentType: "text/html", body: "" }));
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  // 写しは WebP で残す（PNG の数分の 1 の大きさになる）
  const shot = async (part) => {
    const cdp = await context.newCDPSession(page);
    const { data } = await cdp.send("Page.captureScreenshot", { format: "webp", quality: 70 });
    await cdp.detach();
    await writeFile(`${at}/now/${id}${part === undefined ? "" : `-${part}`}-${width}.webp`, Buffer.from(data, "base64"));
  };
  const u = recorder(page, shot);
  try {
    await run(u);
    results.set(`${id}/${width}`, { id, name, width, steps: u.steps });
  } catch (error) {
    failed += 1;
    console.log("NG", id, width, u.steps.map((s) => s.label).join(" → "), "|", String(error.message).split("\n").slice(0, 6).join(" "));
    await page.screenshot({ path: `/tmp/count-${id}-${width}.png` });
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
if (failed === 0 && only.length === 0) await writeFile(`${at}/counts.json`, `${JSON.stringify(rows, null, 1)}\n`);
process.exitCode = failed === 0 ? 0 : 1;
