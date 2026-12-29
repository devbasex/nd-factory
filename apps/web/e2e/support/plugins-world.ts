import { humanLine, listOf, type LocalWorld, newWorld, pushLines, sessionRow } from "./local-server.ts";
import { SELF } from "./network.ts";

// 設定の「プラグイン」（docs/nd-factory/plugins.md）の作り物の世界。plugins.spec.ts と、単体テストの apps/web/test/settings-app.test.tsx が使う

export const PROJECTS = ["prj_01935b4e-7c2a-7d10-8f3e-00000000a011", "prj_01935b4e-7c2a-7d10-8f3e-00000000a012"];

export type Row = Record<string, unknown>;

export const pluginRow = (n: number, over: Row): Row => ({
  plugin_id: `plg_01935b4e-7c2a-7d10-8f3e-00000000f9${String(n).padStart(2, "0")}`,
  name: "release-notes",
  kind: "skill",
  source: "github",
  repository: "acme/skills",
  path: "skills/release-notes",
  commit_sha: String(n).repeat(40).slice(0, 40),
  previous_commit_sha: null,
  latest_commit_sha: null,
  contents: [{ kind: "skill", name: "release-notes" }],
  enabled: true,
  project_ids: PROJECTS,
  future_projects: true,
  owner_only: false,
  added_by_agent: false,
  unplaced_reasons: [],
  created_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});

export const NOTES = pluginRow(1, {});
// AI が委任で足し、使うプロジェクトを絞って、無効にしたもの
export const TOOLS = pluginRow(2, {
  name: "deploy-tools",
  kind: "plugin",
  repository: "acme/tools",
  path: "",
  contents: [{ kind: "skill", name: "ship" }, { kind: "hook", name: "PreToolUse" }, { kind: "mcp_server", name: "deploy-api" }],
  enabled: false,
  project_ids: [PROJECTS[0]],
  future_projects: false,
  added_by_agent: true,
});

// GitHub のリポジトリ acme/kit にあるもの。Skill 1 つと、フックと MCP サーバーを持つプラグイン 1 つ
export const KIT_SHA = "c".repeat(40);
const KIT = [
  { path: "skills/weekly-report", name: "weekly-report", kind: "skill", contents: [{ kind: "skill", name: "weekly-report" }], secret_names: [], mcp_hosts: [], problem: null },
  { path: "tracker", name: "tracker", kind: "plugin", contents: [{ kind: "skill", name: "triage" }, { kind: "hook", name: "PreToolUse" }, { kind: "mcp_server", name: "tracker-api" }], secret_names: ["TRACKER_TOKEN"], mcp_hosts: ["mcp.example.com"], problem: null },
];

// 検索の元。公式の一覧の 5 件のうち、Skill だけを持つのは slides と outline、追加できないのは chat-bridge
export const LISTED_SHA = "d".repeat(40);
const listed = (name: string, en: string, folder: Row) => ({
  entry: { source: "official", name, title: { en: name, ja: null }, description: { en, ja: null }, kind: "plugin", place: { repository: "acme/listed", path: name, commit_sha: LISTED_SHA } },
  folder: { path: name, name, kind: "plugin", secret_names: [], mcp_hosts: [], problem: null, ...folder },
});
export const LISTED = [
  listed("code-check", "Review a diff", { contents: [{ kind: "skill", name: "review" }, { kind: "skill", name: "audit" }, { kind: "hook", name: "PostToolUse" }] }),
  listed("chat-bridge", "Send messages to a chat", { contents: [{ kind: "mcp_server", name: "bridge" }], problem: "plugin_needs_writable_folder" }),
  listed("slides", "Make a slide deck", { contents: [{ kind: "skill", name: "slides" }] }),
  listed("outline", "Outline a document", { contents: [{ kind: "skill", name: "outline" }] }),
  listed("table-reader", "Read tables and write SQL", { contents: [{ kind: "command", name: "query" }] }),
];

export type Server = { world: LocalWorld; rows: Row[]; failUpdate: boolean };

/** 選択を持つ作り物の API。足すと、本物と同じく有効で、すべてのプロジェクトで使う形になる */
export function serverOf({ rows = [NOTES, TOOLS], on = true, locale = "ja" }: { rows?: Row[]; on?: boolean; locale?: string } = {}): Server {
  const server: Server = { world: newWorld({ session: sessionRow() }), rows, failUpdate: false };
  pushLines(server.world, [humanLine(1)]);
  const changed = ({ plugin_id, name, commit_sha, version }: Row) => ({ ok: true, item: { plugin_id, name, commit_sha, version } });
  server.world.replies = {
    "users.get": { ok: true, item: { ...SELF, locale } },
    "feature_flags.get": { ok: true, item: { flags: [{ name: "plugins", on }] } },
    "plugin_catalog.list": listOf(LISTED.map(({ entry }) => entry)),
    "plugin_catalog.get": ({ repository, path, commit_sha }: Row) => {
      if (repository === "acme/kit") return { ok: true, item: { repository, commit_sha: KIT_SHA, plugins: KIT, omitted: 0 } };
      const shared = { secret_names: [], mcp_hosts: [], problem: null };
      const folders: Row[] = repository === "acme/listed" ? LISTED.map(({ folder }) => folder) : [NOTES, TOOLS].filter((row) => row["repository"] === repository).map((row) => ({ path: row["path"], name: row["name"], kind: row["kind"], contents: row["contents"], ...shared }));
      const plugins = folders.filter((folder) => folder["path"] === path);
      return plugins.length === 0 ? { ok: false, status: 404, reason: "not_found" } : { ok: true, item: { repository, commit_sha, plugins, omitted: 0 } };
    },
    "plugins.list": () => listOf(server.rows),
    "plugins.create": ({ idempotency_key: _key, ...place }: Row) => {
      const known = [NOTES, TOOLS, ...KIT.map((row): Row => ({ repository: "acme/kit", ...row })), ...LISTED.map(({ folder }): Row => ({ repository: "acme/listed", ...folder }))].find((row) => row["repository"] === place["repository"] && row["path"] === place["path"])!;
      if (server.rows.some((row) => row["name"] === known["name"])) return { ok: false, status: 409, reason: "name_taken" };
      const row = pluginRow(50 + server.world.calls.length, { name: known["name"], kind: known["kind"], contents: known["contents"], ...place });
      server.rows = [...server.rows, row];
      return changed(row);
    },
    "plugins.update": ({ plugin_id, version, enabled, future_projects, add_project_ids = [], remove_project_ids = [] }: Row) => {
      const row = server.rows.find((one) => one["plugin_id"] === plugin_id);
      if (row === undefined) return { ok: false, status: 404, reason: "not_found" };
      if (server.failUpdate) return { ok: false, status: 403, reason: "scope_insufficient" };
      if (row["version"] !== version) return { ok: false, status: 409, reason: "version_mismatch" };
      const ids = [...(row["project_ids"] as string[]).filter((id) => !(remove_project_ids as string[]).includes(id)), ...(add_project_ids as string[])];
      const next = { ...row, enabled: enabled ?? row["enabled"], future_projects: future_projects ?? row["future_projects"], project_ids: ids, version: (version as number) + 1 };
      server.rows = server.rows.map((one) => (one === row ? next : one));
      return changed(next);
    },
    "plugins.delete": ({ plugin_id }: Row) => {
      server.rows = server.rows.filter((row) => row["plugin_id"] !== plugin_id);
      return { ok: true, item: { plugin_id } };
    },
  };
  return server;
}
