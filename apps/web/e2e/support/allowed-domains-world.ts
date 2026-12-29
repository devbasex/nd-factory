import { listOf, type LocalWorld, machineRow, newWorld, pushLines } from "./local-server.ts";
import { CREATED_AT, USER_ID } from "./network.ts";

// 許可されたドメイン（#770）の作り物の世界。会話・文書・NDF の認証の 3 か所に同じ行き先のリンクを持ち、一覧は呼ばれた追加と削除の記録から作る。
// allowed-domains.spec.ts と、フロントの全体を描く単体テスト（apps/web/test/settings-app.test.tsx）が使う

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const MACHINE = String(machineRow()["machine_id"]);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PATH = "docs/design.md";
export const DOMAIN = "docs.example.com";
export const DOMAINS_PAGE = "/me?item=domains";

type Place = { name: string; url: string; link: string };
export const LINK_PLACES: readonly Place[] = [
  { name: "文書", url: `/p/${PROJECT}/docs?repo=acme/web&path=${PATH}`, link: "外のサイト" },
  // 行き先が NDF の認証の決まったホストでないので、外のリンクの確認を省かない（#1543）
  { name: "NDF の認証", url: `/me/machines?machine=${MACHINE}&item=auth`, link: "コードをコピーして許可の画面を開く" },
];

// 一覧は、呼ばれた追加と削除の記録から作る（ページを開き直しても、サーバーに残っている）
export function serverDomains(world: LocalWorld): string[] {
  const domains = new Set<string>();
  for (const { name, item } of world.calls) {
    if (name === "allowed_domains.create") domains.add(String(item["domain"]));
    if (name === "allowed_domains.delete") domains.delete(String(item["domain"]));
  }
  return [...domains];
}

export function domainsWorld(): LocalWorld {
  const href = `https://${DOMAIN}/outer`;
  const world = newWorld();
  pushLines(world, [
    JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: `[外のサイト](${href}) と [紛らわしい](https://${DOMAIN}@evil.example.net/)` }] } }),
  ]);
  const row = (domain: unknown) => ({ domain, created_at: CREATED_AT });
  world.replies = {
    "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]),
    "users.get": {
      ok: true,
      item: {
        user_id: USER_ID,
        display_name: "acme",
        locale: "ja",
        conversation_language: "ja",
        color_theme: "standard",
        time_zone: "Asia/Tokyo",
        created_at: CREATED_AT,
        logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }],
        version: 1,
      },
    },
    "notification_targets.list": listOf([]),
    "machine_downloads.list": listOf([]),
    "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: CREATED_AT, doc_branch: null, doc_paths: ["docs"] }]),
    "documents.list": listOf([
      {
        project_id: PROJECT,
        repository: "acme/web",
        branch: "main",
        commit: COMMIT,
        committed_at: CREATED_AT,
        pull_request: null,
        documents: [{ kind: "document", depth: 0, title: "設計", path: PATH, format: "markdown", size: 100, listed: true, changed: false }],
        outline_errors: [],
        truncated: false,
        untitled: 0,
      },
    ]),
    "documents.get": { ok: true, item: { project_id: PROJECT, repository: "acme/web", commit: COMMIT, path: PATH, format: "markdown", text: `# 設計\n\n[外のサイト](${href})` } },
    "ndf_auths.get": {
      ok: true,
      item: {
        machine_id: MACHINE,
        statuses: [],
        reported_at: null,
        running_sessions: 0,
        unused: [],
        logins: [{ login_id: "aul_01935b4e-7c2a-7d10-8f3e-00000000e801", kind: "github", name: null, removal: false, state: "waiting", url: href, user_code: "ABCD-1234", public_key: null, problem: null, phase: null, build_steps: null, image_started_at: null, phase_reported_at: null, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-01-03T00:10:00.000Z" }],
      },
    },
    // 呼ばれたときの記録から答える
    get "allowed_domains.list"() {
      return listOf(serverDomains(world).sort().map(row));
    },
    get "allowed_domains.create"() {
      return { ok: true, item: row(world.calls.at(-1)?.item["domain"]) };
    },
    get "allowed_domains.delete"() {
      return { ok: true, item: { domain: world.calls.at(-1)?.item["domain"] } };
    },
  };
  return world;
}
