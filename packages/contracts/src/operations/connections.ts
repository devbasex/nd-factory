import { z } from "zod";
import { serviceCookies } from "../connector-login.ts";
import { CONNECTOR_RETURN_PATH } from "../connectors.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, okItem, okList } from "../operation.ts";
import { heldAccountGroupRef } from "../rows/account-groups.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { connectorConnectionRow, connectorId, customConnectorUrl } from "../rows/connectors.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy, SYNC_OUTBOUND } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";
import { TEAM_A } from "./team-scope.ts";

// アカウントのコネクタの接続（docs/nd-factory/connector-connections.md の「接続の操作」）。
// 本人と、本人が任せた委任だけが呼べる。どの操作も、フィーチャートグル connectors か種類のトグルが Off の間は 404 feature_disabled で断る
const { read, write, human } = ownedBy("#2417");

const { state, access } = connectorConnectionRow.shape;

const listedRow = z.strictObject({
  connection_id: idOf("cnn"),
  connector: connectorId,
  // 自分で足したコネクタの相手のホスト。URL の残りは秘密を含みうるので返さない。用意した種類では null
  host: z.string().min(1).nullable(),
  // この接続を使うチーム。まだ決まっていないか、呼び出した人に見えないチームなら null。null の接続は、本人がチームを選ぶまでどのセッションからも使えない
  team_id: idOf("team").nullable(),
  // チームに入る前に入っていたアカウントグループ。チームに入った接続では default。委任には null（分けていることも見せない）
  account_group: heldAccountGroupRef.nullable(),
  // reauth_required は「再認証が要る」
  state,
  // 本人が選んだ範囲。write は読むことも含む
  access,
  // 偽なら、つないだまま使わない
  enabled: z.boolean(),
  // この種類を止めているチームのうち、呼び出した人に見えるもの。止まるのは、そのチームのプロジェクトのセッションだけ
  stopped_teams: z.array(z.strictObject({ team_id: idOf("team"), name: z.string().min(1).max(100) })),
  // 使うプロジェクトのうち、呼び出した人に見えるもの。委任なら、委任の範囲の中のものだけ
  project_ids: z.array(idOf("prj")),
  // これから作るプロジェクトでも使うか。委任には null（使う範囲の形を出さない）
  future_projects: z.boolean().nullable(),
  // 委任から変えられず、本人だけが変えられるもの。本人が呼べば偽
  owner_only: z.boolean(),
  connected_at: at,
  version,
});
type ListedRow = z.infer<typeof listedRow>;

const changedRow = listedRow.pick({ connection_id: true, connector: true, team_id: true, account_group: true, state: true, enabled: true, version: true });

const connection = (n: number, over: Partial<ListedRow> = {}): ListedRow => ({
  connection_id: `cnn_${uuid(0xfb00 + n)}`,
  connector: "notion",
  host: null,
  team_id: TEAM_A,
  account_group: "default",
  state: "connected",
  access: "read",
  enabled: true,
  stopped_teams: [],
  project_ids: [PROJECT_A, PROJECT_B],
  future_projects: true,
  owner_only: false,
  connected_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});
const CONNECTIONS = [connection(1)];
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => connection(0x10 + k, { account_group: `acg_${uuid(0xfa01 + k)}` }));
const turnedOff = (row: ListedRow): ListedRow => ({ ...row, enabled: false, version: row.version + 1 });
const CHANGED: Record<string, AfterChange> = Object.fromEntries([...CONNECTIONS, ...CREATED].map((row) => [row.connection_id, { row: turnedOff(row) }]));
const changed = ({ connection_id, connector, team_id, account_group, state: s, enabled, version: v }: ListedRow) => one({ connection_id, connector, team_id, account_group, state: s, enabled, version: v });

const FLOW_STATE = uuid(0xfbf0);

// 委任の範囲の外にも効くものを、委任から変えられない
const SCOPE = { code: "scope_insufficient", status: 403, when: "always", ground: "identity", keepsAccess: true } as const;
// 同じチームに、同じ種類の接続がある
const TAKEN = { code: "connection_taken", status: 409, when: "always", ground: "corruption" } as const;
// 入れるチームが 1 つに決まらないのに、指していない
const TEAM_REQUIRED = { code: "connection_team_required", status: 400, when: "always", ground: "corruption" } as const;
// チームのアプリでつないだ接続を、ほかのチームへ入れようとした
const TEAM_FIXED = { code: "connection_team_fixed", status: 409, when: "always", ground: "identity" } as const;
// 許可したアカウントの会社が、チームの会社のドメインのどれとも違うか、会社のアカウントでないか、確認できない。許可したアカウントを account で、使える会社を company_domains で返す
const COMPANY_MISMATCH = { code: "connection_company_mismatch", status: 409, when: "always", ground: "identity" } as const;
// チームのオーナーが、まだ会社のドメインを登録していないか、登録を読めない
const DOMAIN_MISSING = { code: "domain_missing", status: 409, when: "always", ground: "identity" } as const;
// チームのオーナーが、まだアプリを登録していない
const APP_MISSING = { code: "connector_app_missing", status: 409, when: "always", ground: "corruption" } as const;
// 相手のサービスが答えない
const UNREACHABLE = { code: "connector_unreachable", status: 503, when: "always", ground: "wait" } as const;

// 入れた URL から、つなぎ方を見つけられない。公開のアドレスでない・許可の先を示さない・アプリを自動で登録できない・PKCE（S256）に対応しない、を分けない
const URL_UNSUPPORTED = { code: "connector_url_unsupported", status: 409, when: "always", ground: "corruption" } as const;

const target = { connection_id: idOf("cnn") };
// 本人のログインを預ける操作は、ミッションの証明にも開かない
const PERSON_ONLY = missionClosed("/me?item=plugins");
const AUDITED = { auditKeys: ["connection_id", "team_id"] } as const;
// 1 回に入れるか外すプロジェクトの数の上限
const projectIds = z.array(idOf("prj")).min(1).max(100);

export const CONNECTION_OPERATIONS = [
  // account_group は受け取るが、絞るのに使わない（接続はチームで分ける）。まだつないでいない種類は返さない（種類の宣言とトグルから、フロントが並べる）
  read("connections.list", ["F2"], {
    item: z.strictObject({ account_group: heldAccountGroupRef.optional(), ...pageItem }),
    result: okList(listedRow),
    rowId: "connection_id",
    reasons: [FEATURE_DISABLED],
    examples: {
      normal: [list(CONNECTIONS)],
      edge: [
        list([connection(1, { state: "reauth_required" })]),
        list([connection(1, { stopped_teams: [{ team_id: TEAM_A, name: "acme" }] })]),
        list([connection(1, { account_group: null, project_ids: [PROJECT_A], future_projects: null, owner_only: true })]),
        list([connection(1, { connector: "custom_a1", host: "mcp.example.com" })]),
      ],
      after: { "connections.complete": CREATED, "connections.login": CREATED, "connections.update": CHANGED },
    },
  }),
  // つなぐか、つなぎ直すのを始め、相手の許可のページの URL を返す。接続の行は、connections.complete まで増えも変わりもしない。
  // つなぐときは、team_id で接続を入れるチームを指す。チームのアプリでつなぐ種類では、アプリを登録したチームでもある。
  // アプリを使わない種類では、チームが 1 つの人だけが省ける。つなぎ直すときは connection_id を指し、チームは今のまま（team_id は指さない）。
  // account_group は受け取るが、使わない。
  // 自分で足したコネクタは、足すときに connector の代わりに url を指す（つなぎ直すときは connector と connection_id）。project_ids は使うプロジェクトで、本人のログインだけが、url と一緒に選べる。
  // 省けば、ほかの種類と同じく、公開のリポジトリを含まないプロジェクトで使う。フィーチャートグル connectors.custom が Off の間は断る。
  // access は、新しい接続の書く範囲で、本人のログインだけが選べる。省けば read（宣言に starts_writable のある種類を本人がつなぐときは write）。つなぎ直しは今の範囲のままなので指さない
  write("connections.create", ["F2"], "manage", { ...IDEMPOTENT, ...AUDITED }, {
    item: z.strictObject({ connector: connectorId.optional(), url: customConnectorUrl.optional(), account_group: heldAccountGroupRef.optional(), connection_id: idOf("cnn").optional(), team_id: idOf("team").optional(), project_ids: projectIds.optional(), access: access.optional(), idempotency_key: uuidValue }),
    sameTarget: "item",
    reasons: [FEATURE_DISABLED, SCOPE, TEAM_REQUIRED, TAKEN, APP_MISSING, URL_UNSUPPORTED, UNREACHABLE],
    // state は、相手がブラウザーを戻すときに付けて返す値。expires_at を過ぎた戻りは受け取らない
    result: okItem(z.strictObject({ state: uuidValue, authorize_url: z.url({ protocol: /^https$/ }), expires_at: at })),
    examples: {
      normal: [
        one({
          state: FLOW_STATE,
          authorize_url: `https://mcp.example.com/authorize?response_type=code&client_id=client-1&redirect_uri=${encodeURIComponent(`https://app.example.com${CONNECTOR_RETURN_PATH}`)}&state=${FLOW_STATE}`,
          expires_at: "2026-01-01T00:10:00.000Z",
        }),
      ],
      edge: [],
    },
  }),
  // 相手の許可のページからの戻りを受け取る。始めた本人のログインだけが、1 回だけ終えられる。許可しなかった戻りは、code の代わりに相手の付けた error を渡す。iss は、相手が付けたときにそのまま渡す
  human("connections.complete", ["F2"], "connections.list", { ...IDEMPOTENT, ...SYNC_OUTBOUND, secretInput: true }, {
    item: z.strictObject({ state: uuidValue, code: z.string().min(1).max(4_096).optional(), error: z.string().min(1).max(200).optional(), iss: z.string().min(1).max(2_048).optional(), idempotency_key: uuidValue }),
    sameTarget: ["state"],
    secretFields: ["code"],
    reasons: [
      FEATURE_DISABLED,
      // 途中の行が無い・期限切れ・ほかの人のもの・済んだものを分けない（ほかの人が始めたことを伝えない）
      { code: "connection_flow_invalid", status: 409, when: "always", ground: "corruption" },
      // 相手が認可コードを断ったか、戻りの相手（iss）が違う
      { code: "connection_code_rejected", status: 409, when: "always", ground: "identity" },
      // 本人が相手のページで許可しなかったか、相手が許可を出さなかった
      { code: "connection_denied", status: 409, when: "always", ground: "identity" },
      // 本人が一部の権限を外して許可した。足りない権限を missing_scopes で返す
      { code: "connection_scope_missing", status: 409, when: "always", ground: "identity" },
      COMPANY_MISMATCH,
      DOMAIN_MISSING,
      TAKEN,
      UNREACHABLE,
    ],
    result: okItem(changedRow),
    after: [{ read: "connections.list", target: "result.item.connection_id" }],
    examples: { normal: CREATED.map(changed), edge: [] },
  }),
  // ログインの型の種類を、本人の Chrome から受け取ったサービスの Cookie でつなぐ。チームの指し方は connections.create と同じ。つなぎ直す（再ログイン）ときは connection_id を指す。
  // 種類の宣言のオリジンへ送られる Cookie だけを、暗号化して保存する。呼べるのは本人だけ
  human("connections.login", ["F2"], "connections.list", { ...IDEMPOTENT, ...AUDITED, ...PERSON_ONLY, secretInput: true }, {
    item: z.strictObject({ connector: connectorId, cookies: serviceCookies, team_id: idOf("team").optional(), account_group: heldAccountGroupRef.optional(), connection_id: idOf("cnn").optional(), idempotency_key: uuidValue }),
    sameTarget: ["connector", "team_id", "connection_id"],
    secretFields: ["cookies"],
    reasons: [FEATURE_DISABLED, TEAM_REQUIRED, TAKEN],
    result: okItem(changedRow),
    after: [{ read: "connections.list", target: "result.item.connection_id" }],
    examples: { normal: CREATED.map(changed), edge: [] },
  }),
  // 送った項目だけを変える。team_id は接続を入れるチームで、本人のログインだけが選べる。認証はやり直さない。account_group は受け取るが、使わない。access（書く範囲）は本人のログインだけ、future_projects は本人だけが変えられる。自分で足したコネクタを使うプロジェクトは、本人のログインだけが変えられる。同じプロジェクトを入れるのと外すのの両方に書けば、入れる
  write("connections.update", ["F2"], "manage", AUDITED, {
    item: z.strictObject({ ...target, version, enabled: z.boolean().optional(), access: access.optional(), team_id: idOf("team").optional(), account_group: heldAccountGroupRef.optional(), future_projects: z.boolean().optional(), add_project_ids: projectIds.optional(), remove_project_ids: projectIds.optional() }),
    sameTarget: ["connection_id"],
    reasons: [FEATURE_DISABLED, SCOPE, TAKEN, TEAM_FIXED, COMPANY_MISMATCH, DOMAIN_MISSING],
    result: okItem(changedRow),
    after: [{ read: "connections.list", target: "item.connection_id" }],
    examples: { normal: [changed(turnedOff(CONNECTIONS[0]!))], edge: [] },
  }),
  // 相手へ token の取り消しを求めてから、接続と預けた token を消す。revoked が偽なら、取り消しが相手に届かないまま消した。
  // 届かなかったことを本人に出せるよう、送り直しにも同じ結果を返す。消した行は一覧から消えるが、見本は行を消す形を持たないので反映先を持たない
  write("connections.delete", ["F2"], "manage", { ...IDEMPOTENT, ...SYNC_OUTBOUND, auditKeys: ["connection_id"] }, {
    item: z.strictObject({ ...target, idempotency_key: uuidValue }),
    sameTarget: ["connection_id"],
    reasons: [FEATURE_DISABLED, SCOPE],
    result: okItem(z.strictObject({ ...target, connector: connectorId, revoked: z.boolean() })),
    examples: {
      normal: [one({ connection_id: CONNECTIONS[0]!.connection_id, connector: "notion", revoked: true })],
      edge: [one({ connection_id: CONNECTIONS[0]!.connection_id, connector: "notion", revoked: false })],
    },
  }),
] as const;
