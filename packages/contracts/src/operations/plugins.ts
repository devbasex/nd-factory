import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, okItem, okList } from "../operation.ts";
import { PLUGIN_CONTENTS_MAX, PLUGIN_FOLDERS_MAX, PLUGIN_PROBLEMS, PLUGIN_UNPLACED_REASONS, type PluginProblem, mcpServerName, mcpServerUrl, pluginName, pluginPath } from "../plugins.ts";
import type { ReasonDef } from "../reasons.ts";
import { restCount, uuid as uuidValue } from "../rows/common.ts";
import { secretName } from "../rows/secrets.ts";
import { pluginRow } from "../rows/users.ts";
import { commitSha, githubRepo } from "../values.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// アカウントに入れたプラグインと Skill の選択（docs/nd-factory/plugins.md の「API と記録」「委任の範囲」）。
// 本人と、本人が任せた委任だけが呼べる。どの操作も、フィーチャートグル plugins が Off の間は 404 feature_disabled で断る
const { read, write } = ownedBy("#2968");

const listedRow = z.strictObject({
  plugin_id: idOf("plg"),
  name: pluginName,
  kind: pluginRow.shape.kind,
  source: pluginRow.shape.source,
  // 委任からは、今読めるリポジトリでなければ null（範囲の外のリポジトリの名前を出さない）
  repository: githubRepo.nullable(),
  path: pluginPath.nullable(),
  commit_sha: commitSha,
  // 更新の前の SHA。更新していなければ null
  previous_commit_sha: commitSha.nullable(),
  // 見つけた新しいバージョンの SHA。無いか、まだ調べていないか、今読めるリポジトリと確かめられなければ null。plugins.update で選ぶまで、入れた SHA は変わらない
  latest_commit_sha: commitSha.nullable(),
  // 入れた SHA の中身の一覧。今読めるリポジトリと確かめられなければ null
  contents: pluginRow.shape.contents.nullable(),
  enabled: z.boolean(),
  // 使うプロジェクトのうち、呼び出した人に見えるもの。委任なら、委任の範囲の中のものだけ
  project_ids: z.array(idOf("prj")),
  // これから作るプロジェクトでも使うか。委任には null（使う範囲の形を出さない）
  future_projects: z.boolean().nullable(),
  // 委任から有効と無効・更新・削除ができず、本人だけが変えられるもの。本人が呼べば偽
  owner_only: z.boolean(),
  // AI のエージェントが足したか
  added_by_agent: z.boolean(),
  // 呼び出した人に見えるプロジェクトのセッションに、この SHA を置けなかった理由の種類。どの PC・セッション・プロジェクトで起きたかと、件数は返さない
  unplaced_reasons: z.array(z.enum(PLUGIN_UNPLACED_REASONS)),
  // 呼び出した人に見えるプロジェクトのセッションに置けなかったのに、上限で切って unplaced_reasons に出していない残りの数（プラグインとセッションの組）。最初のページの先頭の行だけが持ち、切っていなければ無い
  unplaced_remaining: restCount,
  created_at: at,
  version,
});
type ListedRow = z.infer<typeof listedRow>;

// 追加の前に見せる、フォルダ 1 つ（「追加の前に見せるもの」）
const catalogFolder = z.strictObject({
  // plugins.create に渡すパス
  path: pluginPath,
  // 中身を読めなければ、名前と種類は null
  name: pluginName.nullable(),
  kind: pluginRow.shape.kind.nullable(),
  contents: pluginRow.shape.contents,
  // MCP サーバーの設定が ${名前} で読むシークレットの名前
  secret_names: z.array(secretName).max(PLUGIN_CONTENTS_MAX),
  // URL でつなぐ MCP サーバーのホスト。環境変数で決まるなら ${名前} のまま
  mcp_hosts: z.array(z.string().min(1).max(200)).max(PLUGIN_CONTENTS_MAX),
  // 足せない理由。足せるなら null
  problem: z.enum(PLUGIN_PROBLEMS).nullable(),
});
const catalogItem = z.strictObject({
  repository: githubRepo,
  // 読んだコミット。追加のときに、この SHA に固定する
  commit_sha: commitSha,
  plugins: z.array(catalogFolder).max(PLUGIN_FOLDERS_MAX),
  // 見つけたが、上限を超えたか、パスの形が決まりに合わず、出していないフォルダの数
  omitted: z.number().int().nonnegative(),
});

// 検索の元（docs/nd-factory/plugin-catalog.md）。connectors は nd-factory が用意したコネクタの宣言、official は Anthropic の公式の一覧、
// mcp_registry は MCP Registry のうち URL でつなぐもの（足すのは connections.create の url）
const catalogSource = z.enum(["connectors", "official", "mcp_registry"]);
// ja が null なら、元に日本語が無い
const catalogText = z.strictObject({ en: z.string().max(2000), ja: z.string().max(2000).nullable() });
// 元の中の 1 件。どの元も同じ形にする。名前は、元の中で重ならない
export const catalogEntry = z.strictObject({
  source: catalogSource,
  // mcp_registry は、Registry の名前（<名前空間>/<名前>）のまま
  name: z.union([pluginName, mcpServerName]),
  title: catalogText,
  // 用途
  description: catalogText,
  kind: z.enum(["connector", "plugin"]),
  // plugin_catalog.get と plugins.create に渡す所。リポジトリから入れないものは null
  place: z.strictObject({ repository: githubRepo, path: pluginPath, commit_sha: commitSha }).nullable(),
  // つなぐ先の URL。mcp_registry だけが持ち、ほかの元は null
  url: mcpServerUrl.nullable(),
});

const changedRow = z.strictObject({ plugin_id: idOf("plg"), name: pluginName, commit_sha: commitSha, version });

const plugin = (n: number, over: Partial<ListedRow> = {}): ListedRow => ({
  plugin_id: `plg_${uuid(0xf900 + n)}`,
  name: "release-notes",
  kind: "skill",
  source: "github",
  repository: "acme/skills",
  path: "skills/release-notes",
  commit_sha: "a".repeat(40),
  previous_commit_sha: null,
  latest_commit_sha: null,
  contents: [{ kind: "skill", name: "release-notes" }],
  enabled: true,
  project_ids: [PROJECT_A, PROJECT_B],
  future_projects: true,
  owner_only: false,
  added_by_agent: false,
  unplaced_reasons: [],
  created_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});
const PLUGINS = [
  plugin(1, { latest_commit_sha: "b".repeat(40) }),
  plugin(2, { name: "deploy-tools", kind: "plugin", path: "", contents: [{ kind: "hook", name: "PreToolUse" }, { kind: "mcp_server", name: "deploy-api" }], enabled: false, project_ids: [PROJECT_A], future_projects: false, added_by_agent: true }),
];
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => plugin(0x10 + k, { name: `acme-skill-${k + 1}`, path: `skills/acme-skill-${k + 1}`, contents: [{ kind: "skill", name: `acme-skill-${k + 1}` }] }));
const disabled = (row: ListedRow): ListedRow => ({ ...row, enabled: false, version: row.version + 1 });
const CHANGED: Record<string, AfterChange> = Object.fromEntries([...PLUGINS, ...CREATED].map((row) => [row.plugin_id, { row: disabled(row) }]));
const changed = ({ plugin_id, name, commit_sha, version: v }: ListedRow) => one({ plugin_id, name, commit_sha, version: v });

// 委任の範囲の外にも効くものを、委任から変えられない
const SCOPE = { code: "scope_insufficient", status: 403, when: "always", ground: "identity", keepsAccess: true } as const;
// リポジトリを読むときの理由。読めないリポジトリは、無いリポジトリと同じ not_found で断る
const OPENING = [
  { code: "github_app_unconfigured", status: 409, when: "always", ground: "off" },
  { code: "github_rate_limited", status: 503, when: "always", ground: "wait" },
] as const;
const PROBLEM_GROUNDS = {
  plugin_invalid: "corruption",
  plugin_too_large: "capacity",
  reserved_name: "corruption",
  plugin_needs_writable_folder: "corruption",
  plugin_needs_secret_setting: "visibility",
} as const satisfies Record<PluginProblem, ReasonDef["ground"]>;
// 足すか更新するときの理由
const READING = [...OPENING, ...PLUGIN_PROBLEMS.map((code) => ({ code, status: 409, when: "always", ground: PROBLEM_GROUNDS[code] }) as const), { code: "name_taken", status: 409, when: "always", ground: "corruption" }] as const;

const target = { plugin_id: idOf("plg") };
const AUDITED = { auditKeys: ["plugin_id"] } as const;
// 1 回に入れるか外すプロジェクトの数の上限
const PROJECTS_MAX = 100;
const projectIds = z.array(idOf("prj")).min(1).max(PROJECTS_MAX);

export const PLUGIN_OPERATIONS = [
  // リポジトリの path の下で、plugin.json か SKILL.md のあるフォルダと、公式の一覧の側に中身の一覧があるフォルダを、追加の前に見せる。commit_sha を省くと、今の先頭のコミットに決める
  read("plugin_catalog.get", ["F2"], {
    item: z.strictObject({ repository: githubRepo, path: pluginPath, commit_sha: commitSha.optional() }),
    result: okItem(catalogItem),
    reasons: [
      FEATURE_DISABLED,
      ...OPENING,
      // その SHA が無いか、path の下に、見せるフォルダが 1 つも無い
      { code: "plugin_invalid", status: 409, when: "always", ground: "corruption" },
      // ファイルが多すぎて、GitHub が一覧を途中で切った
      { code: "plugin_too_large", status: 409, when: "always", ground: "capacity" },
    ],
    examples: {
      normal: [
        one({
          repository: "acme/skills",
          commit_sha: "a".repeat(40),
          plugins: [
            { path: "deploy", name: "deploy-tools", kind: "plugin", contents: [{ kind: "hook", name: "PreToolUse" }, { kind: "mcp_server", name: "deploy-api" }], secret_names: ["DEPLOY_TOKEN"], mcp_hosts: ["mcp.example.com"], problem: null },
            { path: "skills/release-notes", name: "release-notes", kind: "skill", contents: [{ kind: "skill", name: "release-notes" }], secret_names: [], mcp_hosts: [], problem: null },
          ],
          omitted: 0,
        }),
      ],
      edge: [one({ repository: "acme/skills", commit_sha: "a".repeat(40), plugins: [{ path: "", name: null, kind: null, contents: [], secret_names: [], mcp_hosts: [], problem: "plugin_invalid" }], omitted: 1 })],
    },
  }),
  // 検索の元 1 つの一覧。query は名前と用途に、空白で区切った語がすべてあるもの。まだ出せないコネクタと、今は足せないものは出さない
  read("plugin_catalog.list", ["F2"], {
    item: z.strictObject({ source: catalogSource, query: z.string().max(200).optional(), kind: catalogEntry.shape.kind.optional(), ...pageItem }),
    result: okList(catalogEntry),
    rowId: "name",
    // catalog_unavailable: 公式の一覧か MCP Registry を今読めず、前の写しも無い
    reasons: [FEATURE_DISABLED, { code: "catalog_unavailable", status: 503, when: "always", ground: "wait" }],
    examples: {
      normal: [
        list([
          { source: "official", name: "deploy-tools", title: { en: "Deploy Tools", ja: null }, description: { en: "Deploy and check a service", ja: null }, kind: "plugin", place: { repository: "acme/skills", path: "deploy", commit_sha: "a".repeat(40) }, url: null },
        ]),
      ],
      edge: [
        list([{ source: "connectors", name: "notion", title: { en: "Notion", ja: "Notion" }, description: { en: "Find pages in a sample workspace", ja: "見本のワークスペースのページを探す" }, kind: "connector", place: null, url: null }]),
        list([{ source: "mcp_registry", name: "com.example/weather", title: { en: "Weather", ja: null }, description: { en: "Read a sample forecast", ja: null }, kind: "connector", place: null, url: "https://mcp.example.com/mcp" }]),
      ],
    },
  }),
  read("plugins.list", ["F2"], {
    item: z.strictObject(pageItem),
    result: okList(listedRow),
    rowId: "plugin_id",
    reasons: [FEATURE_DISABLED],
    examples: {
      normal: [list(PLUGINS)],
      edge: [list([plugin(1, { repository: null, path: null, contents: null, project_ids: [PROJECT_A], future_projects: null, owner_only: true, unplaced_reasons: ["not_fetched"] })])],
      after: { "plugins.create": CREATED, "plugins.update": CHANGED },
    },
  }),
  // 本人が足すと、これから作るものも含むすべてのプロジェクトで使う。委任が足すと、委任の範囲のプロジェクトだけで使う
  write("plugins.create", ["F2"], "manage", { ...IDEMPOTENT, ...AUDITED }, {
    item: z.strictObject({ repository: githubRepo, path: pluginPath, commit_sha: commitSha, idempotency_key: uuidValue }),
    sameTarget: ["repository", "path"],
    reasons: [FEATURE_DISABLED, SCOPE, { code: "plugin_limit", status: 409, when: "always", ground: "capacity" }, ...READING],
    result: okItem(changedRow),
    after: [{ read: "plugins.list", target: "result.item.plugin_id" }],
    examples: { normal: CREATED.map(changed), edge: [] },
  }),
  // 送った項目だけを変える。commit_sha は更新と、前の SHA へ戻すときに使う。future_projects は本人だけが変えられる。
  // 同じプロジェクトを入れるのと外すのの両方に書けば、入れる
  write("plugins.update", ["F2"], "manage", AUDITED, {
    item: z.strictObject({ ...target, version, enabled: z.boolean().optional(), commit_sha: commitSha.optional(), future_projects: z.boolean().optional(), add_project_ids: projectIds.optional(), remove_project_ids: projectIds.optional() }),
    sameTarget: ["plugin_id"],
    reasons: [FEATURE_DISABLED, SCOPE, ...READING],
    result: okItem(changedRow),
    after: [{ read: "plugins.list", target: "item.plugin_id" }],
    examples: { normal: [changed(disabled(PLUGINS[0]!))], edge: [] },
  }),
  // 消した行は一覧から消えるが、見本は行を消す形を持たないので反映先を持たない
  write("plugins.delete", ["F2"], "manage", AUDITED, {
    item: z.strictObject(target),
    sameTarget: ["plugin_id"],
    reasons: [FEATURE_DISABLED, SCOPE],
    result: okItem(z.strictObject(target)),
    examples: { normal: [one({ plugin_id: PLUGINS[0]!.plugin_id })], edge: [] },
  }),
] as const;
