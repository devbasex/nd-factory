import { listOf, type LocalWorld, newWorld, sessionRow } from "./local-server.ts";
import { CREATED_AT, USER_ID } from "./network.ts";

// シークレットの登録・変更・削除を受ける作り物のサーバーの応答（secrets.spec.ts・secrets-detail.spec.ts と、単体テストの apps/web/test/action-tasks.test.tsx が使う）。
// 呼ばれた操作の記録から今の行を作るので、登録した行が一覧に出て、変更と削除が効く。値は行に入れない

type Row = Record<string, unknown>;

// 値を入れ替えた時刻。登録した時刻（CREATED_AT）と見分ける
const SWAPPED_AT = "2026-01-05T01:15:00.000Z";

/** 行に残る SSO のリージョン。AWS の開始 URL とリージョンの組で送ったものだけにあり、開始 URL だけの変更では前のまま */
const regionOf = (value: unknown, before: unknown = null): unknown => (typeof value === "object" && value !== null ? ((value as Row)["region"] ?? before) : null);

/** 変更が入った後の行。送った項目だけを変え、値は「入れ替えた」ことと SSO のリージョンだけを残す */
const updated = (row: Row, { version: _version, ...fields }: Row, value: unknown): Row => ({
  ...row,
  ...fields,
  ...(value === undefined ? {} : { has_value: true, value_updated_at: SWAPPED_AT, sso_region: regionOf(value, row["sso_region"]) }),
  updated_at: SWAPPED_AT,
  version: Number(row["version"]) + 1,
});

/** 呼ばれた操作の記録から、今の行を作る */
function serverSecrets(world: LocalWorld): Row[] {
  let rows: Row[] = [];
  for (const { name, item } of world.calls) {
    // 置き場を指す項目（project_id・team_id）は行に持たず、holder_id に入れる
    const { value, idempotency_key: _key, holder: _holder, project_id, team_id, ...fields } = item as Row;
    if (name === "secrets.create") {
      const holder_id = project_id ?? team_id ?? USER_ID;
      rows.push({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${rows.length + 1}`, holder_id, description: null, project_ids: null, has_value: value !== undefined, tool: null, value_updated_at: null, sso_region: regionOf(value), account_group: holder_id === USER_ID ? "default" : null, updated_by: USER_ID, updated_at: CREATED_AT, version: 1, ...fields });
    }
    if (name === "secrets.update") rows = rows.map((row) => (row["secret_id"] === fields["secret_id"] ? updated(row, fields, value) : row));
    if (name === "secrets.delete") rows = rows.filter((row) => row["secret_id"] !== fields["secret_id"]);
  }
  return rows;
}

const SECRETS_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
export const SECRETS_PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";

/** チームとプロジェクトを 1 つずつ持つ持ち主の作り物のサーバー。設定の「アカウント」が読むものと、シークレットの操作に答える */
export function secretsWorld(): LocalWorld {
  const world = newWorld();
  world.replies = {
    "teams.list": listOf([{ team_id: SECRETS_TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: SECRETS_PROJECT, team_id: SECRETS_TEAM, name: "acme-web", shared_document_repository: null }]),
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
    "allowed_domains.list": listOf([]),
  };
  answerSecrets(world);
  return world;
}

const TALK_MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const TALK_CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
/** talkOfProject の会話の path */
export const TALK_PATH = `/m/${TALK_MACHINE}/c/${TALK_CONTAINER}/sessions/claude-1`;

/** secretsWorld に、動いているセッションの会話を 1 つ足したもの。projectId は、そのセッションのプロジェクト。null ならセッションのコンテナの行を返さない */
export function talkOfProject(projectId: string | null): LocalWorld {
  const world = secretsWorld();
  world.session = sessionRow({ container_id: TALK_CONTAINER, place: { name: "web" }, place_state: "running", session_id: "claude-1" });
  world.replies["session_containers.list"] = listOf(
    projectId === null
      ? []
      : [{ machine_id: TALK_MACHINE, session_id: TALK_CONTAINER, project_id: projectId, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: "2026-01-02T23:00:00.000Z", updated_at: "2026-01-02T23:10:00.000Z" }],
  );
  return world;
}

/** world.replies に、シークレットの 4 つの操作の応答を足す。応答は呼ばれるたびに記録から作るので、getter のまま足す */
export function answerSecrets(world: LocalWorld): void {
  Object.defineProperties(world.replies, Object.getOwnPropertyDescriptors(replies(world)));
}

function replies(world: LocalWorld) {
  return {
    get "secrets.list"() {
      return listOf(serverSecrets(world));
    },
    get "secrets.create"() {
      return { ok: true, item: serverSecrets(world).at(-1) };
    },
    get "secrets.update"() {
      return { ok: true, item: serverSecrets(world).at(-1) };
    },
    get "secrets.delete"() {
      return { ok: true, item: { secret_id: world.calls.at(-1)?.item["secret_id"] } };
    },
  };
}

export const PROJECT_IDS = { "acme-web": SECRETS_PROJECT, "acme-api": "prj_01935b4e-7c2a-7d10-8f3e-00000000a012", "acme-docs": "prj_01935b4e-7c2a-7d10-8f3e-00000000a013" } as const;
export const SECRETS_TEAM_ID = SECRETS_TEAM;

const row = (n: number, over: Row): Row => ({
  secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f41${n}`,
  holder_id: USER_ID,
  kind: "env",
  delivery: "always",
  description: null,
  project_ids: [],
  has_value: true,
  tool: null,
  value_updated_at: CREATED_AT,
  sso_region: null,
  account_group: "default",
  updated_by: USER_ID,
  updated_at: CREATED_AT,
  version: 1,
  ...over,
});

/** 詳細を確かめる作り物のサーバー。行を持ち、版を照らして変更を受ける。 */
export function secretRowsWorld({ project = false, role = "owner", locale = "ja" }: { project?: boolean; role?: "owner" | "member"; locale?: "ja" | "en" } = {}) {
  const world = secretsWorld();
  const { "acme-web": web, "acme-api": api } = PROJECT_IDS;
  const at = (ids: string[]) => (project ? { project_ids: null, account_group: null } : { project_ids: ids });
  const server = {
    world,
    rows: [
      row(1, { name: "OPENAI_API_KEY", tool: "openai", description: "OpenAI API のモデルの呼び出し", ...at([web]) }),
      row(2, { name: "AWS_CONFIG_FILE", tool: "aws_sso", kind: "file", delivery: "ask", description: "AWS のログの読み取り", ...at([web, api]) }),
      row(3, { name: "ACME_INVENTORY_KEY", description: "社内の在庫 API の読み取り用のキー。https://api.example.com で使う", ...at([api]) }),
      row(4, { name: "GOOGLE_APPLICATION_CREDENTIALS", tool: "gcp_adc", kind: "file", delivery: "ask", value_updated_at: null, ...at([]) }),
      ...(project ? [row(5, { name: "DATABASE_URL", tool: "database", description: "開発用のデータベースの読み取り", has_value: false, value_updated_at: null, ...at([]) })] : []),
    ],
    /** 変更を行に入れ、入れた後の行を返す */
    apply(item: Row): Row {
      const { value, holder: _holder, project_id: _project, team_id: _team, ...fields } = item;
      server.rows = server.rows.map((one) => (one["secret_id"] === fields["secret_id"] ? updated(one, fields, value) : one));
      return server.rows.find((one) => one["secret_id"] === fields["secret_id"])!;
    },
    /** 次の変更を断る理由と、応答を待たせるもの */
    refuse: [] as { status: number; reason: string }[],
    wait: null as Promise<void> | null,
  };
  const team = { team_id: SECRETS_TEAM, name: "acme", my_role: role };
  Object.assign(world.replies, {
    "teams.list": listOf([team]),
    "projects.list": listOf(Object.entries(PROJECT_IDS).map(([name, project_id]) => ({ project_id, team_id: SECRETS_TEAM, name, shared_document_repository: null }))),
  });
  const user = world.replies["users.get"] as { item: Row };
  user.item = { ...user.item, locale };
  const answer = (name: string, reply: (item: Row) => unknown) => Object.defineProperty(world.replies, name, { value: reply, enumerable: true, configurable: true });
  answer("secrets.list", () => listOf(server.rows));
  answer("secrets.update", async (item) => {
    await server.wait;
    const refused = server.refuse.shift();
    if (refused !== undefined) return { ok: false, ...refused };
    const now = server.rows.find((one) => one["secret_id"] === item["secret_id"]);
    if (now === undefined) return { ok: false, status: 404, reason: "not_found" };
    if (now["version"] !== item["version"]) return { ok: false, status: 409, reason: "version_mismatch" };
    return { ok: true, item: server.apply(item) };
  });
  answer("secrets.delete", (item) => {
    server.rows = server.rows.filter((one) => one["secret_id"] !== item["secret_id"]);
    return { ok: true, item: { secret_id: item["secret_id"] } };
  });
  return server;
}
