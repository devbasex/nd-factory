import type { Page } from "@playwright/test";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { listOf, type LocalWorld, newWorld } from "./local-server.ts";

// 1 人目のオーナーが、サインインから最初のセッションまで進む作り物のサーバー（fewer-actions.md の F1。#1542）。
// 操作が呼ばれると答えを変え、GitHub・PC のターミナル・NDF の認証の許可のページの側の進みを表す。
// nd-factory の外の手（PC で確認コードを打つ・インストールが終わる・GitHub で許可する）だけは、テストが machineSide と approveGithub で進める。
// 値はどれも作り物

export const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
export const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
export const CREATED_SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const REG_CODE = "example-registration-code-1";
export const CONFIRM_CODE = "123456";
const LOGINS = { github: "aul_01935b4e-7c2a-7d10-8f3e-00000000e801", claude: "aul_01935b4e-7c2a-7d10-8f3e-00000000e802" } as const;
const AT = "2026-01-02T23:59:00.000Z";

type Kind = keyof typeof LOGINS;
type Row = Record<string, unknown>;

/** PC の側の進み。registering はコマンドを打つ前、found は確認コードを待つ、installed は登録が終わった */
type MachineSide = "registering" | "found" | "installed";

// machineSide は PC の側の進みを変え、approveGithub は GitHub の許可のページで許可したことを表す
export type FirstSetupWorld = LocalWorld & { machineSide: (side: MachineSide) => void; approveGithub: () => void };

const called = (world: LocalWorld, name: string) => world.calls.some((c) => c.name === name);

/**
 * まだ何も無い 1 人目のオーナーの世界。チームの作成・GitHub App の導入と接続・PC の登録・NDF の認証・プロジェクトの作成・セッションの開始を、
 * 呼ばれた操作に合わせて進める。options.sessionFails は、セッションの開始を何回目まで断るか。authReady は、NDF の認証がそろった所から始めるか
 */
export async function firstSetupState(options: { sessionFails?: number; authReady?: boolean } = {}): Promise<FirstSetupWorld> {
  const world = newWorld({ session: null });
  const machineId = String(world.machine["machine_id"]);
  const opening = await createOpeningKey();
  let side: MachineSide = "registering";
  const auth: Record<Kind, "none" | "waiting" | "ready"> = options.authReady === true ? { github: "ready", claude: "ready" } : { github: "none", claude: "none" };
  const loginRow = (kind: Kind): Row => ({
    login_id: LOGINS[kind],
    kind,
    name: kind === "claude" ? "main" : null,
    removal: false,
    state: auth[kind] === "ready" ? "succeeded" : "waiting",
    url: kind === "github" ? "https://github.com/login/device" : "https://claude.ai/oauth/authorize?code=example",
    user_code: kind === "github" ? "ABCD-1234" : null,
    public_key: kind === "claude" ? opening.publicKey : null,
    problem: null,
    phase: null,
    build_steps: null,
    image_started_at: null,
    phase_reported_at: null,
    created_at: AT,
    expires_at: "2026-01-03T00:10:00.000Z",
  });
  const status = (kind: Kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null });
  const container = { machine_id: machineId, session_id: CREATED_SESSION, project_id: PROJECT, repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, state: "preparing", step: "image", problem: null, unsaved: null, created_at: AT, updated_at: AT };
  const started = () => world.calls.filter((c) => c.name === "session_containers.create").length > (options.sessionFails ?? 0);
  const replies: Record<string, unknown> = {
    "teams.create": { ok: true, item: { team_id: TEAM } },
    "github_installations.start": { ok: true, item: { state: "01935b4e-7c2a-7d10-8f3e-00000000a401", install_url: "https://github.com/apps/acme-nd-factory/installations/new?state=01935b4e-7c2a-7d10-8f3e-00000000a401", authorize_url: "https://github.com/login/oauth/authorize?state=01935b4e-7c2a-7d10-8f3e-00000000a401" } },
    "github_installations.verify": { ok: true, item: { state: "01935b4e-7c2a-7d10-8f3e-00000000a401", installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "all", repositories: [{ repository_id: 2001, name: "acme/web", linked: false, elsewhere: false, uses: [] }] }] } },
    "github_installations.link": { ok: true, item: { team_id: TEAM, installation_id: 1001 } },
    "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
    "machine_registrations.create": { ok: true, item: { machine_id: machineId, code: REG_CODE, confirm_code: CONFIRM_CODE, commands: { macos: `nd-runtime setup --code ${REG_CODE}`, linux: `nd-runtime setup --code ${REG_CODE}` }, expires_at: "2026-01-03T00:10:00.000Z" } },
    "ndf_auth_logins.create": (item: Row) => {
      const kind = item["kind"] as Kind;
      auth[kind] = "waiting";
      return { ok: true, item: { login_id: LOGINS[kind], state: "requested" } };
    },
    // 認証コードを受けた PC が、Claude アカウントのログインを終える
    "ndf_auth_logins.code": () => {
      auth.claude = "ready";
      return { ok: true, item: { login_id: LOGINS.claude, state: "sent" } };
    },
    "projects.create": { ok: true, item: { project_id: PROJECT, team_id: TEAM } },
    "session_containers.create": () => (started() ? { ok: true, item: { session_id: CREATED_SESSION, state: "preparing" } } : { ok: false, status: 409, reason: "containers_unavailable" }),
  };
  const getters: Record<string, () => unknown> = {
    "teams.list": () => listOf(called(world, "teams.create") ? [{ team_id: TEAM, name: "acme", my_role: "owner" }] : []),
    "github_installations.list": () => listOf(called(world, "github_installations.link") ? [{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web"], private_repositories: [], readers: null }] : []),
    "machines.list": () => listOf(side === "installed" ? [world.machine] : []),
    "machine_registrations.get": () => ({
      ok: true,
      item: { machine_id: machineId, step: side === "registering" ? "waiting" : side === "found" ? "found" : "ready", name: side === "registering" ? null : "acme-pc", os: side === "registering" ? null : "linux", update: false, attempts_left: 3, containers: side === "installed" ? "ready" : null, runtime_outdated: false, expires_at: "2026-01-03T00:10:00.000Z" },
    }),
    "ndf_auths.get": () => ({
      ok: true,
      item: { machine_id: machineId, statuses: (["github", "claude"] as const).filter((kind) => auth[kind] === "ready").map(status), reported_at: AT, running_sessions: 0, unused: [], logins: (["github", "claude"] as const).filter((kind) => auth[kind] !== "none").map(loginRow) },
    }),
    "projects.list": () => listOf(called(world, "projects.create") ? [{ project_id: PROJECT, team_id: TEAM, name: "web", shared_document_repository: null }] : []),
    "repositories.list": () => listOf(called(world, "projects.create") ? [{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: AT, doc_branch: null, doc_paths: ["docs"] }] : []),
    "session_containers.list": () => listOf(started() ? [container] : []),
  };
  for (const [name, get] of Object.entries(getters)) Object.defineProperty(replies, name, { enumerable: true, get });
  world.replies = Object.assign(replies, { "local_sessions.list": listOf([]), "allowed_domains.list": listOf([]) });
  return Object.assign(world, { machineSide: (next: MachineSide) => void (side = next), approveGithub: () => void (auth.github = "ready") });
}

/** firstSetupState の世界に、GitHub のページの代わりを足したもの */
export async function firstSetupWorld(page: Page): Promise<FirstSetupWorld> {
  // App を入れる URL を開いたら、入れ終えたときと同じ戻り先へ返す
  await page.route("https://github.com/apps/**", (route) => {
    const state = new URL(route.request().url()).searchParams.get("state");
    const origin = new URL(page.url()).origin;
    return route.fulfill({ status: 302, headers: { location: `${origin}/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${state}` } });
  });
  // 許可のページは新しいタブで開く。中身は要らないので空のページを返す
  await page.context().route(/^https:\/\/(github\.com\/login|claude\.ai)\//, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>作り物の許可のページ</title>" }));
  return firstSetupState();
}
