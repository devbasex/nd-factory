import { listOf, type LocalWorld, newWorld } from "./local-server.ts";
import { CREATED_AT, USER_ID } from "./network.ts";

// シークレットの登録・変更・削除を受ける作り物のサーバーの応答（secrets.spec.ts と budget.spec.ts が使う）。
// 呼ばれた操作の記録から今の行を作るので、登録した行が一覧に出て、変更と削除が効く。値は行に入れない

type Row = Record<string, unknown>;

/** 呼ばれた操作の記録から、今の行を作る */
function serverSecrets(world: LocalWorld): Row[] {
  let rows: Row[] = [];
  for (const { name, item } of world.calls) {
    // 置き場を指す項目（project_id・team_id）は行に持たず、holder_id に入れる
    const { value, idempotency_key: _key, holder: _holder, project_id, team_id, ...fields } = item as Row;
    if (name === "secrets.create") {
      const holder_id = project_id ?? team_id ?? USER_ID;
      rows.push({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${rows.length + 1}`, holder_id, description: null, project_ids: null, has_value: value !== undefined, tool: null, value_updated_at: null, updated_by: USER_ID, updated_at: CREATED_AT, version: 1, ...fields });
    }
    if (name === "secrets.update") rows = rows.map((row) => (row["secret_id"] === fields["secret_id"] ? { ...row, ...fields, has_value: true, version: Number(row["version"]) + 1 } : row));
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

/** world.replies に、シークレットの 4 つの操作の応答を足す。応答は呼ばれるたびに記録から作るので、getter のまま足す */
function answerSecrets(world: LocalWorld): void {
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
