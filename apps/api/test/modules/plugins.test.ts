import { createHash, generateKeyPairSync } from "node:crypto";
import { PLUGIN_BYTES_MAX, PLUGIN_CONTENTS_MAX, PLUGINS_MAX } from "@nd-factory/contracts/plugins";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubInstallationCodec, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { dispatch } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, vi } from "vitest";
import { sessionPlugins } from "../../src/modules/local/containers.ts";
import { createGithubApp } from "../../src/modules/projects/github-app.ts";
import { memoryCopies } from "./memory-copies.ts";
import { delegation, human, id, INC, MCH, MEMBER, mission, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, refusalAtLimit, type Result, T0, TEAM, uuid, world } from "./world.ts";

// plugin_catalog.get・plugins.list・plugins.create・plugins.update・plugins.delete（docs/nd-factory/plugins.md の「API と記録」「委任の範囲」「読めるリポジトリ」「名前の重なり」）。
// 振り分けと本物のハンドラーと GitHub の読み手を、偽の GitHub の応答の上で動かし、session_plugins の中身まで通して見る

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
const [SHA, NEXT] = ["a".repeat(40), "b".repeat(40)];
const oidOf = (text: string) => createHash("sha1").update(text).digest("hex");
const OFFICIAL = "anthropics/claude-plugins-official";
const HIDDEN_PRJ = id("prj", 7);
const LATER_PRJ = id("prj", 8);
const AT = "2026-12-01T00:00:00.000Z";
const BASE = { schema_version: 1, version: 1, incarnation: INC } as const;

type Files = Readonly<Record<string, string>>;
type Repo = { readonly isPublic: boolean; readonly commits: Readonly<Record<string, Files>>; readonly links?: readonly string[] };
// 版の比べを見る ref-check が、アロー関数の矢印を比べと取り違えないよう、パスは別の行に置く
const MANIFEST_PATH = ".claude-plugin/plugin.json";
const manifest = (name: string, over: object = {}) => ({ [MANIFEST_PATH]: JSON.stringify({ name, ...over }) });
const under = (dir: string, files: Files): Files => Object.fromEntries(Object.entries(files).map(([path, text]) => [`${dir}/${path}`, text]));
const TOOLS: Files = {
  ...manifest("deploy-tools", { mcpServers: { inline: { command: "node", env: { TOKEN: "acme-secret-value" } } } }),
  "skills/deploy/SKILL.md": "x",
  "commands/status.md": "x",
  "agents/reviewer.md": "x",
  "hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [] }, modules: ["./register.js"] }),
  ".mcp.json": JSON.stringify({ mcpServers: { "deploy-api": { command: "node" } } }),
  ".lsp.json": JSON.stringify({ go: { command: "gopls" } }),
  "monitors/monitors.json": JSON.stringify([{ name: "deploy-status" }]),
  "bin/deploy": "x",
};
const REPOS: Record<string, Repo> = {
  "acme-open/tools": { isPublic: true, commits: { [SHA]: TOOLS, [NEXT]: { ...TOOLS, "skills/rollback/SKILL.md": "x" } } },
  "acme-open/skills": {
    isPublic: true,
    commits: {
      [SHA]: {
        "skills/release-notes/SKILL.md": "x",
        "skills/ndf/SKILL.md": "x",
        // フォルダの名前でなく、plugin.json の名前で見る
        ...under("harmless", manifest("ndf")),
        ...under("ours", manifest("nd-factory")),
        ...under("copy", manifest("deploy-tools")),
        ...under("nameless", manifest("Not A Name")),
        ...under("broken", { ...manifest("broken"), "hooks/hooks.json": "{", ".mcp.json": "[" }),
      },
      [NEXT]: { ...under("skills/release-notes", manifest("ndf")) },
    },
  },
  "acme-open/catalog": {
    isPublic: true,
    commits: {
      [SHA]: { "skills/old/SKILL.md": "x" },
      [NEXT]: {
        "README.md": "x",
        ...under("plugins/remote", {
          ...manifest("remote", { skills: "./skills" }),
          "skills/inside/SKILL.md": "x",
          ".mcp.json": JSON.stringify({
            mcpServers: {
              one: { type: "http", url: "https://user:acme-secret-value@MCP.example.com:8443/v1?key=acme-secret-value", headers: { Authorization: "Bearer ${REMOTE_TOKEN}", "X-Plain": "acme-secret-value" } },
              two: { type: "http", url: "${REMOTE_BASE:-https://default.example.com}/mcp" },
              three: { type: "http", url: "https://${REMOTE_HOST}/mcp" },
              // Claude Code が読む URL の決まりでは、\\ も区切りで、つなぐ先は real.example.com
              five: { type: "http", url: "https://real.example.com\\@fake.example.com/mcp" },
              four: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"], env: { KEY: "${LOCAL_KEY}", HOME: "${HOME}" } },
            },
          }),
        }),
        // 実在のプラグインと同じ、起動のたびに自分のフォルダへ依存を入れる形
        ...under("plugins/installs", {
          ...manifest("installs", { mcpServers: { chat: { command: "bun", args: ["run", "--cwd", "${CLAUDE_PLUGIN_ROOT}", "--silent", "start"] } } }),
          "package.json": JSON.stringify({ scripts: { start: "bun install --no-summary && bun server.ts" } }),
        }),
        ...under("plugins/installs-directly", manifest("installs-directly", { mcpServers: { chat: { command: "sh", args: ["-c", "cd ${CLAUDE_PLUGIN_ROOT} && npm ci && node server.js"] } } })),
        // データの置き場へ入れるものと、まとめ済みのものは動く
        ...under("plugins/installs-to-data", manifest("installs-to-data", { mcpServers: { chat: { command: "sh", args: ["-c", "cd ${CLAUDE_PLUGIN_DATA} && npm install && node ${CLAUDE_PLUGIN_ROOT}/server.js"] } } })),
        ...under("plugins/bundled", { ...manifest("bundled", { mcpServers: { chat: { command: "bun", args: ["${CLAUDE_PLUGIN_ROOT}/dist.js"] } } }), "package.json": JSON.stringify({ scripts: { setup: "bun install" }, dependencies: { zod: "1" } }) }),
        ...under("plugins/asks", manifest("asks", { userConfig: { api_token: { type: "string", title: "t", description: "d", required: true, sensitive: true } } })),
        ...under("plugins/asks-optional", manifest("asks-optional", { userConfig: { api_token: { type: "string", title: "t", description: "d", sensitive: true } } })),
        ...under("plugins/nameless", manifest("Not A Name")),
        ...under("plugins/ours", manifest("ndf")),
        "skills/release-notes/SKILL.md": "x",
      },
    },
  },
  // 一覧の側だけに中身があるもの。plugin.json のある both は、一覧の側の中身を使わない
  [OFFICIAL]: {
    isPublic: true,
    commits: {
      [SHA]: {
        ".claude-plugin/marketplace.json": JSON.stringify({
          plugins: [
            { name: "course", source: { source: "git-subdir", url: "acme-open/course", path: "skills", sha: SHA }, strict: false, skills: ["./learn"] },
            { name: "go-lsp", source: "./plugins/go-lsp", strict: false, lspServers: { gopls: { command: "gopls" } } },
            { name: "both", source: "./plugins/both", skills: ["./extra"] },
            { name: "asks-in-list", source: "./plugins/asks-in-list", userConfig: { token: { type: "string", required: true, sensitive: true } } },
          ],
        }),
        "plugins/go-lsp/README.md": "x",
        "plugins/asks-in-list/README.md": "x",
        ...under("plugins/both", { ...manifest("both"), "commands/run.md": "x", "extra/SKILL.md": "x" }),
      },
    },
  },
  // 中身の宣言の書き方ごとの形
  "acme-open/shapes": {
    isPublic: true,
    commits: {
      [SHA]: {
        ...under("declared", {
          ...manifest("declared", {
            skills: ["./extra", "./gone"],
            commands: ["./more/ship.md", "./missing"],
            agents: { reviewer: {}, planner: {} },
            hooks: { Stop: [] },
            mcpServers: ["./servers.json", { inline: { url: "https://mcp.example.com/v1" } }],
            lspServers: "./gone-lsp.json",
            experimental: { monitors: "./watch.json" },
          }),
          "skills/one/SKILL.md": "x",
          "skills/one/deep/er/SKILL.md": "x",
          "extra/two/SKILL.md": "x",
          "commands/unused.md": "x",
          "more/ship.md": "x",
          "servers.json": JSON.stringify({ mcpServers: { filed: { command: "node" } } }),
          "watch.json": JSON.stringify([{ name: "deploys" }, {}]),
          "bin/tools/run": "x",
        }),
        ...under("root-skill", { ...manifest("root-skill", { monitors: { any: 1 } }), "SKILL.md": "x" }),
        ...under("lost-monitors", { ...manifest("lost-monitors", { monitors: "./gone.json" }), "commands/a.md": "x", "commands/b.txt": "x" }),
        ...under("many-files", { ...manifest("many-files", { hooks: Array.from({ length: 20 }, () => "./h.json") }), "h.json": "{}" }),
        ...under("many-contents", manifest("many-contents", { mcpServers: Object.fromEntries(Array.from({ length: PLUGIN_CONTENTS_MAX + 1 }, (_, n) => [`s${n}`, {}])) })),
      },
    },
  },
  "acme-open/course": { isPublic: true, commits: { [SHA]: { "skills/learn/SKILL.md": "x", "skills/other/SKILL.md": "x" }, [NEXT]: { "skills/learn/SKILL.md": "y" } } },
  "acme-open/many": { isPublic: true, commits: { [SHA]: Object.fromEntries(Array.from({ length: 53 }, (_, n) => [`skills/s${String(n).padStart(2, "0")}/SKILL.md`, "x"])) } },
  "acme-open/linked": { isPublic: true, links: ["hooks"], commits: { [SHA]: { ...manifest("linked"), hooks: "../elsewhere" } } },
  "acme/mine": { isPublic: false, commits: { [SHA]: manifest("mine"), [NEXT]: manifest("mine") } },
  "acme/theirs": { isPublic: false, commits: { [SHA]: manifest("theirs") } },
  "acme/unallowed": { isPublic: false, commits: { [SHA]: manifest("unallowed") } },
  "acme/api": { isPublic: false, commits: { [SHA]: manifest("in-project") } },
  "acme/hidden": { isPublic: false, commits: { [SHA]: manifest("hidden") } },
};
// 導入 1001 が読めるもの。並びの順が、リポジトリの ID になる
const INSTALLED = ["acme/mine", "acme/theirs", "acme/unallowed", "acme/api", "acme/hidden", "acme/Web"];

function fakeGithub() {
  const minted: { repositories?: string[]; permissions?: object }[] = [];
  const reads: { path: string; token: string | null }[] = [];
  const state = { limited: false, gone: new Set<string>(), truncated: false, size: null as number | null };
  const trees = new Map<string, { files: Files; links: readonly string[] }>();
  const blobs = new Map<string, string>();
  const scopes = new Map<string, readonly string[]>();
  const fetch = async (input: Request): Promise<Response> => {
    const { pathname } = new URL(input.url);
    if (state.limited && pathname.startsWith("/repos/")) return Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    const missing = () => Response.json({ message: "Not Found" }, { status: 404 });
    if (pathname.endsWith("/access_tokens")) {
      const text = await input.text();
      const body = (text === "" ? {} : JSON.parse(text)) as { repositories?: string[]; permissions?: object };
      if (body.repositories?.every((name) => INSTALLED.includes(`acme/${name}`) && !state.gone.has(`acme/${name}`)) === false) return Response.json({}, { status: 422 });
      // 導入の一覧を読む token は、絞りを持たない
      if (body.repositories !== undefined) minted.push(body);
      const token = `example-token-${scopes.size}`;
      const canRead = body.permissions === undefined || "contents" in body.permissions;
      scopes.set(token, canRead ? (body.repositories ?? []).map((name) => `acme/${name}`) : []);
      return Response.json({ token }, { status: 201 });
    }
    if (pathname === "/app/installations/1001") return Response.json({ account: { login: "acme" }, suspended_at: null });
    if (pathname === "/installation/repositories") return Response.json({ total_count: INSTALLED.length, repositories: INSTALLED.map((full_name, k) => ({ id: 2001 + k, full_name, visibility: "private" })) });
    const [, name = "", rest = ""] = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(pathname) ?? [];
    const token = input.headers.get("authorization")?.replace("Bearer ", "") ?? null;
    reads.push({ path: pathname, token });
    const repo = REPOS[name];
    if (repo === undefined || state.gone.has(name) || (!repo.isPublic && !(scopes.get(token ?? "") ?? []).includes(name))) return missing();
    if (rest === "") return Response.json({ full_name: name, private: !repo.isPublic, visibility: repo.isPublic ? "public" : "private", default_branch: "feature/main" });
    const commit = /^\/git\/commits\/(\w+)$/.exec(rest)?.[1];
    if (commit !== undefined) {
      const files = repo.commits[commit];
      if (files === undefined) return missing();
      const tree = oidOf(`${name}/${commit}`);
      trees.set(tree, { files, links: repo.links ?? [] });
      return Response.json({ sha: commit, tree: { sha: tree } });
    }
    const [, base, head] = /^\/compare\/(\w+)\.\.\.(\w+)$/.exec(rest) ?? [];
    if (base !== undefined && head !== undefined) {
      const at = Object.keys(repo.commits);
      return at.includes(base) && at.includes(head) ? Response.json({ status: at.indexOf(head) < at.indexOf(base) ? "behind" : "ahead" }) : missing();
    }
    // 今の先頭は、最後のコミット
    if (rest === "/branches/feature%2Fmain") return Response.json({ commit: { sha: Object.keys(repo.commits).at(-1) } });
    const tree = trees.get(/^\/git\/trees\/(\w+)$/.exec(rest)?.[1] ?? "");
    if (tree !== undefined) {
      for (const text of Object.values(tree.files)) blobs.set(oidOf(text), text);
      return Response.json({ truncated: state.truncated, tree: Object.entries(tree.files).map(([path, text]) => ({ path, mode: tree.links.includes(path) ? "120000" : "100644", type: "blob", sha: oidOf(text), size: state.size ?? text.length })) });
    }
    const file = /^\/contents\/(.+)$/.exec(rest)?.[1];
    if (file !== undefined) return Response.json({ content: Buffer.from(repo.commits[new URL(input.url).searchParams.get("ref") ?? ""]?.[file] ?? "").toString("base64") });
    const blob = blobs.get(/^\/git\/blobs\/(\w+)$/.exec(rest)?.[1] ?? "");
    return blob === undefined ? missing() : Response.json({ content: Buffer.from(blob).toString("base64"), encoding: "base64" });
  };
  return { fetch, minted, reads, state };
}

const agentOf = (projectIds: Id<"prj">[], operations: "read" | "manage" = "manage"): Principal => ({ ...delegation(OWNER), scope: { projectIds, operations } }) as Principal;
const ME = human(OWNER);
const AGENT = agentOf([PRJ]);
const ses = (n: number) => `ses_${uuid(0x60 + n)}` as Id<"ses">;

function setup({ on = true }: { on?: boolean } = {}) {
  const hub = fakeGithub();
  const lines: string[] = [];
  const clock = createClock(() => T0);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line));
  const github = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, async () => privateKey, { clock, log, fetch: hub.fetch });
  const copies = memoryCopies();
  const w = world({ github, copies, logSink: (line) => lines.push(line) });
  w.table.seed("saas", writeRow(globalFlagCodec, { ...BASE, name: "plugins", on, updated_at: AT }));
  // 本人のもう 1 つのプロジェクト。AGENT の委任の範囲の外にある
  w.project(HIDDEN_PRJ, TEAM, { name: "acme-hidden" });
  w.table.seed("projects", writeRow(repositoryCodec, { ...BASE, repo_id: id("repo", 0x70), project_id: HIDDEN_PRJ, github_repo: "acme/hidden", installation_id: 1001, primary: true, added_at: AT }));
  // 同じ導入を 2 つのチームが結び、別のリポジトリを許す
  const link = (team_id: Id<"team">, user_id: Id<"usr">, repository_ids: number[]) =>
    w.table.seed("projects", writeRow(githubInstallationCodec, { ...BASE, team_id, user_id, installation_id: 1001, repository_ids, linked_at: AT }));
  link(TEAM, OWNER, [2001]);
  link(OTHER_TEAM, OUTSIDER, [2002]);
  w.session({ session_id: ses(1), project_id: PRJ });
  w.session({ session_id: ses(2), project_id: HIDDEN_PRJ });

  const add = (who: Principal, repository: string, path = "", commit_sha = SHA) => w.call(who, "plugins.create", { repository, path, commit_sha });
  const added = async (who: Principal, repository: string, path = "") => {
    const result = await add(who, repository, path);
    expect(result).toMatchObject({ ok: true });
    return { plugin_id: String(result.item["plugin_id"]), version: 1 };
  };
  const look = (who: Principal, repository: string, path = "", commit_sha?: string) => w.read(who, "plugin_catalog.get", { repository, path, ...(commit_sha === undefined ? {} : { commit_sha }) });
  const list = async (who: Principal = ME) => (await w.read(who, "plugins.list", {})).items;
  const update = (who: Principal, item: object) => w.read(who, "plugins.update", item);
  const remove = (who: Principal, plugin_id: string) => w.read(who, "plugins.delete", { plugin_id });
  const rows = () => w.table.rows("users").filter((row) => String(row["sk"]).startsWith("PLUGIN#"));
  // セッションの番号ごとの、ハートビートが渡すプラグインの名前
  const given = async () => Object.fromEntries((await sessionPlugins(w.db, { machineId: MCH, userId: OWNER })).map(({ session_id, plugins }) => [session_id, plugins.map((p) => p.name)]));
  const audits = (operation: string) => w.table.rows("audit").filter((row) => row["operation"] === operation && row["item_index"] !== undefined);
  return { w, hub, copies, lines, add, added, look, list, update, remove, rows, given, audits };
}

describe("本人の選択", () => {
  it("公開のリポジトリから足すと、足した SHA と中身の一覧と一緒に一覧に出て、すべてのプロジェクトのセッションに載る", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    expect(await at.list()).toEqual([
      expect.objectContaining({ name: "deploy-tools", kind: "plugin", source: "github", repository: "acme-open/tools", path: "", commit_sha: SHA, previous_commit_sha: null, enabled: true, future_projects: true, owner_only: false, added_by_agent: false, version: 1 }),
    ]);
    const [row] = await at.list();
    expect(row!["contents"]).toEqual([
      { kind: "skill", name: "deploy" },
      { kind: "command", name: "status" },
      { kind: "agent", name: "reviewer" },
      { kind: "mod", name: "./register.js" },
      { kind: "hook", name: "PreToolUse" },
      { kind: "mcp_server", name: "deploy-api" },
      { kind: "mcp_server", name: "inline" },
      { kind: "lsp_server", name: "go" },
      { kind: "monitor", name: "deploy-status" },
      { kind: "executable", name: "deploy" },
    ]);
    expect(new Set(row!["project_ids"] as string[])).toEqual(new Set([PRJ, HIDDEN_PRJ]));
    expect(await at.given()).toEqual({ [ses(1)]: ["deploy-tools"], [ses(2)]: ["deploy-tools"] });
  });

  it("無効にするか使うプロジェクトから外すと、そのセッションから消え、戻すと載る。削除の後は、一覧にもセッションにも出ない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    const change = async (version: number, item: object) => expect(await at.update(ME, { plugin_id, version, ...item })).toMatchObject({ ok: true, item: { version: version + 1 } });
    await change(1, { enabled: false });
    expect(await at.given()).toEqual({});
    await change(2, { enabled: true });
    await change(3, { remove_project_ids: [PRJ] });
    expect(await at.given()).toEqual({ [ses(2)]: ["deploy-tools"] });
    await change(4, { add_project_ids: [PRJ] });
    expect(await at.given()).toEqual({ [ses(1)]: ["deploy-tools"], [ses(2)]: ["deploy-tools"] });
    expect(await at.remove(ME, plugin_id)).toMatchObject({ ok: true });
    expect([await at.list(), await at.given()]).toEqual([[], {}]);
  });

  it("これから作るプロジェクトで使わない形にすると、今のプロジェクトのまま、後から作ったものに載らない。戻すと載る", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    await at.update(ME, { plugin_id, version: 1, remove_project_ids: [HIDDEN_PRJ] });
    await at.update(ME, { plugin_id, version: 2, future_projects: false });
    at.w.project(LATER_PRJ, TEAM);
    at.w.session({ session_id: ses(3), project_id: LATER_PRJ });
    expect(await at.given()).toEqual({ [ses(1)]: ["deploy-tools"] });
    // 今使わないものは外したまま、これから作るものに広げる
    await at.update(ME, { plugin_id, version: 3, future_projects: true });
    expect((await at.list())[0]).toMatchObject({ project_ids: [PRJ], future_projects: true });
  });

  it("更新すると前の SHA を残し、中身の一覧を読み直す。前の SHA へ戻せる", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT });
    const [updated] = await at.list();
    expect(updated).toMatchObject({ commit_sha: NEXT, previous_commit_sha: SHA });
    expect(updated!["contents"]).toContainEqual({ kind: "skill", name: "rollback" });
    await at.update(ME, { plugin_id, version: 2, commit_sha: SHA });
    expect((await at.list())[0]).toMatchObject({ commit_sha: SHA, previous_commit_sha: NEXT });
  });

  it("読んだ版が今の版と違う更新は断り、行を変えない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    await at.update(ME, { plugin_id, version: 1, enabled: false });
    const before = structuredClone(at.rows());
    expect(await at.update(ME, { plugin_id, version: 1, enabled: true })).toEqual(refusal(409, "version_mismatch"));
    expect(await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT })).toEqual(refusal(409, "version_mismatch"));
    expect(at.rows()).toEqual(before);
  });

  it("ほかの人の選択は、読めず、無いものと同じ答えで断る", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    const other = human(OUTSIDER);
    expect(await at.list(other)).toEqual([]);
    const nowhere = `plg_${uuid(0x99)}`;
    for (const target of [plugin_id, nowhere]) {
      expect(await at.update(other, { plugin_id: target, version: 1, enabled: false })).toEqual(refusal(404, "not_found"));
      expect(await at.remove(other, target)).toEqual(refusal(404, "not_found"));
    }
    expect(at.rows()).toHaveLength(1);
  });

  it("見えないプロジェクトは、使うプロジェクトに書けない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    expect(await at.update(ME, { plugin_id, version: 1, add_project_ids: [id("prj", 2)] })).toEqual(refusal(404, "not_found"));
  });
});

describe("名前と中身の判定", () => {
  it.each(["harmless", "ours", "skills/ndf"])("ndf と nd-factory が渡すプラグインの名前は、409 reserved_name で断る: %s", async (path) => {
    const at = setup();
    expect(await at.add(ME, "acme-open/skills", path)).toEqual(refusal(409, "reserved_name"));
    expect(at.rows()).toEqual([]);
  });

  it("更新した先のプラグインの名前が ndf でも、409 reserved_name で断り、行を変えない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/skills", "skills/release-notes");
    expect(await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT })).toEqual(refusal(409, "reserved_name"));
    expect(at.rows()).toMatchObject([{ name: "release-notes", kind: "skill", commit_sha: SHA }]);
  });

  it("同じ名前のものを入れていれば、409 name_taken で断る", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    expect(await at.add(ME, "acme-open/skills", "copy")).toEqual(refusal(409, "name_taken"));
    expect(at.rows()).toHaveLength(1);
  });

  it.each([
    ["名前の形が違う", "acme-open/skills", "nameless", SHA],
    ["plugin.json も SKILL.md も無い", "acme-open/skills", "nowhere", SHA],
    ["その SHA が無い", "acme-open/skills", "copy", "c".repeat(40)],
    ["決まった置き場がシンボリックリンク", "acme-open/linked", "", SHA],
  ])("409 plugin_invalid で断る: %s", async (_name, repository, path, sha) => {
    expect(await setup().add(ME, repository, path, sha)).toEqual(refusal(409, "plugin_invalid"));
  });

  it("読めない設定のファイルは、あることが分かるように、一覧にパスを出す", async () => {
    const at = setup();
    await at.added(ME, "acme-open/skills", "broken");
    expect((await at.list())[0]!["contents"]).toEqual([{ kind: "hook", name: "hooks/hooks.json" }, { kind: "mcp_server", name: ".mcp.json" }]);
  });

  // 現状固定（#3424）
  it.each([
    ["declared", ["skill/one", "skill/two", "skill/./gone", "command/ship", "command/./missing", "agent/reviewer", "agent/planner", "hook/Stop", "mcp_server/filed", "mcp_server/inline", "lsp_server/./gone-lsp.json", "monitor/deploys", "monitor/monitor", "executable/tools/run"]],
    ["root-skill", ["skill/root-skill", "monitor/monitor"]],
    ["lost-monitors", ["command/a", "monitor/./gone.json"]],
  ])("宣言の書き方ごとに、中身を決まった順に並べる: %s", async (path, expected) => {
    const at = setup();
    await at.added(ME, "acme-open/shapes", path);
    expect(((await at.list())[0]!["contents"] as { kind: string; name: string }[]).map(({ kind, name }) => `${kind}/${name}`)).toEqual(expected);
  });

  it.each([
    ["many-files", 21, 20],
    ["many-contents", PLUGIN_CONTENTS_MAX + 1, PLUGIN_CONTENTS_MAX],
  ])("読むファイルか中身の数が上限を超えれば、409 plugin_too_large で、今の値・上限・減らし方を付けて断る: %s", async (path, now, limit) => {
    expect(await setup().add(ME, "acme-open/shapes", path)).toEqual(refusalAtLimit("plugin_too_large", { now, limit, unit: "items", reduce: "shrink" }));
  });

  it.each([
    ["合計", PLUGIN_BYTES_MAX],
    ["設定のファイル 1 つ", 1024 * 1024],
  ])("%sの大きさが上限を超えれば、バイトで出して断る", async (_name, limit) => {
    const at = setup();
    at.hub.state.size = limit + 1;
    expect(await at.add(ME, "acme/mine")).toEqual(refusalAtLimit("plugin_too_large", { now: limit + 1, limit, unit: "bytes", reduce: "shrink" }));
  });

  it("GitHub が木を途中で切ったら、足すときも見るときも、返った件数を上限、それより 1 多い数を今の値にして断る", async () => {
    const at = setup();
    at.hub.state.truncated = true;
    const refused = refusalAtLimit("plugin_too_large", { now: 54, limit: 53, unit: "items", reduce: "shrink" });
    expect(await at.add(ME, "acme-open/many")).toEqual(refused);
    expect(await at.look(ME, "acme-open/many")).toEqual(refused);
  });

  it("50 個を入れていれば、409 plugin_limit で、今の値・上限・減らし方を付けて断る", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    const [row] = at.rows();
    for (let n = 1; n < PLUGINS_MAX; n += 1) at.w.table.seed("users", { ...row!, plugin_id: `plg_${uuid(0x900 + n)}`, sk: `PLUGIN#plg_${uuid(0x900 + n)}` });
    expect(await at.add(ME, "acme-open/skills", "copy")).toEqual(refusalAtLimit("plugin_limit", { now: 50, limit: 50, unit: "items", reduce: "remove" }));
  });

  it("GitHub の呼び出しの上限に当たれば 503 で断り、一覧は中身を除いて返す", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    at.hub.state.limited = true;
    expect(await at.add(ME, "acme-open/skills", "copy")).toEqual(refusal(503, "github_rate_limited"));
    expect(await at.list()).toMatchObject([{ name: "deploy-tools", repository: "acme-open/tools", contents: null }]);
  });
});

describe("読めるリポジトリ", () => {
  const ABSENT = refusal(404, "not_found");

  it("本人は、自分が許した導入のリポジトリと、見えるプロジェクトに登録済みのリポジトリから足せる", async () => {
    const at = setup();
    await at.added(ME, "acme/mine");
    await at.added(ME, "acme/api");
    expect((await at.list()).map((r) => r["name"]).sort()).toEqual(["in-project", "mine"]);
  });

  it("ほかのチームだけに許したもの・どのチームにも許していないものは、存在しないリポジトリと同じ答えになる", async () => {
    const at = setup();
    for (const repository of ["acme/theirs", "acme/unallowed", "acme/absent", "nobody/absent"]) expect(await at.add(ME, repository)).toEqual(ABSENT);
    expect(at.rows()).toEqual([]);
    // 判定を通らないリポジトリの token は発行しない
    expect(at.hub.minted.flatMap((m) => m.repositories)).not.toContain("theirs");
    expect(at.hub.minted.flatMap((m) => m.repositories)).not.toContain("unallowed");
  });

  it("委任は、本人が許しただけのものと、範囲の外のプロジェクトだけに登録したものを、読めない", async () => {
    const at = setup();
    for (const repository of ["acme/mine", "acme/hidden", "acme/absent"]) expect(await at.add(AGENT, repository)).toEqual(ABSENT);
    await at.added(AGENT, "acme/api");
  });

  it("非公開のリポジトリを読む token は、そのリポジトリ 1 つと contents: read に絞る。公開のものを読む token は、中身を読む権限を持たない", async () => {
    const at = setup();
    await at.added(ME, "acme/mine");
    expect(at.hub.minted).toEqual([{ repositories: ["mine"], permissions: { contents: "read" } }]);
    await at.added(ME, "acme-open/tools");
    expect(at.hub.minted.slice(1).map((m) => m.permissions)).toEqual([{ metadata: "read" }]);
  });

  it("読めるリポジトリを 1 つも持たない人は、公開のものを token 無しで読む", async () => {
    const at = setup();
    const reader = human(id("usr", 2));
    at.w.unseat(TEAM, id("usr", 2));
    await at.added(reader, "acme-open/tools");
    expect(at.hub.minted).toEqual([]);
    expect(at.hub.reads.every((r) => r.token === null)).toBe(true);
  });

  it("足した後に読めなくなったものは、中身を返さず、更新を 404 で断り、削除はできる", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    at.hub.state.gone.add("acme-open/tools");
    expect(await at.list()).toMatchObject([{ repository: "acme-open/tools", contents: null }]);
    expect(await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT })).toEqual(ABSENT);
    expect(await at.remove(ME, plugin_id)).toMatchObject({ ok: true });
  });
});

describe("追加の前に見せる中身", () => {
  type Found = { path: string; name: string | null; problem: string | null };
  const foldersOf = (answer: unknown) => (answer as { item: { plugins: Found[] } }).item.plugins;

  it("SHA を省くと今の先頭のコミットに決め、プラグインと Skill のフォルダを返す。プラグインの中の Skill は、別に出さない", async () => {
    const at = setup();
    const answer = await at.look(ME, "acme-open/catalog");
    expect(answer).toMatchObject({ ok: true, item: { repository: "acme-open/catalog", commit_sha: NEXT, omitted: 0 } });
    expect(foldersOf(answer).map(({ path, name, problem }) => [path, name, problem])).toEqual([
      ["plugins/asks", "asks", "plugin_needs_secret_setting"],
      ["plugins/asks-optional", "asks-optional", null],
      ["plugins/bundled", "bundled", null],
      ["plugins/installs", "installs", "plugin_needs_writable_folder"],
      ["plugins/installs-directly", "installs-directly", "plugin_needs_writable_folder"],
      ["plugins/installs-to-data", "installs-to-data", null],
      ["plugins/nameless", null, "plugin_invalid"],
      ["plugins/ours", "ndf", "reserved_name"],
      ["plugins/remote", "remote", null],
      ["skills/release-notes", "release-notes", null],
    ]);
    // 見るだけでは、選択を足さない
    expect(at.rows()).toEqual([]);
  });

  it("SHA を渡すと、そのコミットを読む。パスを渡すと、その下だけを返す", async () => {
    const at = setup();
    expect(foldersOf(await at.look(ME, "acme-open/catalog", "", SHA))).toMatchObject([{ path: "skills/old", kind: "skill", contents: [{ kind: "skill", name: "old" }] }]);
    expect(foldersOf(await at.look(ME, "acme-open/catalog", "skills"))).toMatchObject([{ path: "skills/release-notes" }]);
    expect(foldersOf(await at.look(ME, "acme-open/catalog", "plugins/remote"))).toMatchObject([{ path: "plugins/remote" }]);
  });

  it("使うシークレットの名前と、つなぐ先のホストを返し、設定に書かれた値は、応答にもログにも出さない", async () => {
    const at = setup();
    const answer = await at.look(ME, "acme-open/catalog", "plugins/remote");
    expect(foldersOf(answer)).toMatchObject([{ secret_names: ["LOCAL_KEY", "REMOTE_BASE", "REMOTE_HOST", "REMOTE_TOKEN"], mcp_hosts: ["${REMOTE_HOST}", "default.example.com", "mcp.example.com", "real.example.com"] }]);
    expect(JSON.stringify([answer, at.lines])).not.toContain("acme-secret-value");
  });

  it("見せたパスと SHA で足すと、同じ名前と中身で入る", async () => {
    const at = setup();
    const { item } = (await at.look(ME, "acme-open/tools")) as unknown as { item: { commit_sha: string; plugins: (Found & { contents: unknown })[] } };
    await at.add(ME, "acme-open/tools", item.plugins[0]!.path, item.commit_sha);
    expect(await at.list()).toMatchObject([{ name: item.plugins[0]!.name, contents: item.plugins[0]!.contents, commit_sha: NEXT }]);
  });

  it.each([
    ["plugins/installs", "plugin_needs_writable_folder"],
    ["plugins/asks", "plugin_needs_secret_setting"],
  ])("動かないと分かった形は、足すときも断る: %s", async (path, reason) => {
    const at = setup();
    expect(await at.add(ME, "acme-open/catalog", path, NEXT)).toEqual(refusal(409, reason));
    expect(at.rows()).toEqual([]);
  });

  it("50 件を超えるフォルダは、出していない数を返す", async () => {
    const answer = await setup().look(ME, "acme-open/many");
    expect(foldersOf(answer)).toHaveLength(50);
    expect(answer).toMatchObject({ item: { omitted: 3 } });
  });

  it.each([
    ["path の下に plugin.json も SKILL.md も無い", "nowhere", undefined],
    ["その SHA が無い", "", "c".repeat(40)],
  ])("409 plugin_invalid で断る: %s", async (_name, path, sha) => {
    expect(await setup().look(ME, "acme-open/catalog", path, sha)).toEqual(refusal(409, "plugin_invalid"));
  });

  it("読めないリポジトリは、存在しないリポジトリと同じ 404 で断る。委任は、委任の範囲のものだけを読める", async () => {
    const at = setup();
    const reader = agentOf([PRJ], "read");
    const answers = [
      ...(await Promise.all(["acme/theirs", "acme/unallowed", "acme/absent", "nobody/absent"].map((repository) => at.look(ME, repository)))),
      ...(await Promise.all(["acme/mine", "acme/hidden", "acme/absent"].map((repository) => at.look(reader, repository)))),
    ];
    expect(answers).toEqual(answers.map(() => refusal(404, "not_found")));
    expect(at.hub.minted.flatMap((m) => m.repositories)).not.toContain("theirs");
    expect(foldersOf(await at.look(ME, "acme/mine"))).toMatchObject([{ path: "", name: "mine" }]);
    expect(foldersOf(await at.look(reader, "acme/api"))).toMatchObject([{ path: "", name: "in-project" }]);
    // 断った要求の記録に、読めないリポジトリの名前を残さない
    expect(JSON.stringify(at.w.table.rows("audit"))).not.toMatch(/theirs|unallowed|hidden/);
  });

  it("GitHub の呼び出しの上限に当たれば、503 で断る", async () => {
    const at = setup();
    at.hub.state.limited = true;
    expect(await at.look(ME, "acme-open/tools")).toEqual(refusal(503, "github_rate_limited"));
  });
});

describe("一覧の側だけに中身の一覧があるプラグイン", () => {
  const COURSE = JSON.stringify({ name: "course", skills: ["./learn"] });
  const listed = async () => {
    const at = setup();
    const { items } = await at.w.read(ME, "plugin_catalog.list", { source: "official" });
    return { ...at, items };
  };
  const passed = async (at: ReturnType<typeof setup>) => (await sessionPlugins(at.w.db, { machineId: MCH, userId: OWNER }))[0]!.plugins;

  it("検索の一覧に出て、中身を見られ、同じ所と SHA だけの要求で足せる。中身の一覧は、行とセッションに渡す一覧に載る", async () => {
    const at = await listed();
    expect(at.items.map((entry) => entry["name"])).toEqual(["asks-in-list", "both", "course", "go-lsp"]);
    expect(JSON.stringify(at.items)).not.toContain("manifest");
    const place = at.items.find((entry) => entry["name"] === "course")!["place"] as { repository: string; path: string; commit_sha: string };
    expect(await at.look(ME, place.repository, place.path, place.commit_sha)).toMatchObject({
      item: { plugins: [{ path: "skills", name: "course", kind: "plugin", contents: [{ kind: "skill", name: "learn" }], problem: null }], omitted: 0 },
    });
    expect(await at.w.call(ME, "plugins.create", place)).toMatchObject({ ok: true, item: { name: "course" } });
    expect(at.rows()).toMatchObject([{ name: "course", kind: "plugin", manifest: COURSE }]);
    expect(await passed(at)).toEqual([{ name: "course", ...place, manifest: COURSE }]);
    expect(await at.list()).toMatchObject([{ name: "course", contents: [{ kind: "skill", name: "learn" }] }]);
  });

  it(`上のフォルダを指しても見せ、足せない理由は、${MANIFEST_PATH} のあるものと同じに見る`, async () => {
    const at = await listed();
    expect(await at.look(ME, OFFICIAL, "", SHA)).toMatchObject({
      item: { plugins: [{ name: "asks-in-list", problem: "plugin_needs_secret_setting" }, { name: "both" }, { name: "go-lsp", contents: [{ kind: "lsp_server", name: "gopls" }], problem: null }] },
    });
    expect(await at.add(ME, OFFICIAL, "plugins/asks-in-list")).toEqual(refusal(409, "plugin_needs_secret_setting"));
  });

  it(`フォルダに ${MANIFEST_PATH} があれば、それだけを使い、一覧の側の中身は残さない`, async () => {
    const at = await listed();
    await at.added(ME, OFFICIAL, "plugins/both");
    expect(at.rows()).toMatchObject([{ name: "both", contents: [{ kind: "command", name: "run" }] }]);
    expect(at.rows()[0]).not.toHaveProperty("manifest");
    expect(await passed(at)).toEqual([{ name: "both", repository: OFFICIAL, path: "plugins/both", commit_sha: SHA }]);
  });

  it(`写しに無い SHA では足せない。写しを読めなくても、${MANIFEST_PATH} か SKILL.md のあるものは足せる`, async () => {
    const at = await listed();
    expect(await at.add(ME, "acme-open/course", "skills", NEXT)).toEqual(refusal(409, "plugin_invalid"));
    vi.spyOn(at.copies, "read").mockRejectedValue(new Error("unreachable"));
    expect(await at.add(ME, "acme-open/course", "skills")).toEqual(refusal(409, "plugin_invalid"));
    await at.added(ME, "acme-open/course", "skills/learn");
    await at.added(ME, "acme-open/tools");
    expect(at.lines.some((line) => line.includes("検索の元の写しを読めない"))).toBe(true);
  });

  it("更新すると新しい SHA の中身の一覧に替え、写しから消えた前の SHA へも戻せる", async () => {
    const at = await listed();
    const { plugin_id } = await at.added(ME, "acme-open/course", "skills");
    const next = JSON.stringify({ name: "course", skills: ["./learn"], commands: ["./x.md"] });
    const copy = JSON.parse(at.copies.texts.get("official")!.text) as { copy: { entries: { name: string; manifest?: string; place: { commit_sha: string } }[] } };
    const entry = copy.copy.entries.find(({ name }) => name === "course")!;
    Object.assign(entry, { manifest: next, place: { ...entry.place, commit_sha: NEXT } });
    at.copies.texts.set("official", { text: JSON.stringify(copy), tag: "next" });
    expect(await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT })).toMatchObject({ ok: true });
    expect(at.rows()).toMatchObject([{ commit_sha: NEXT, manifest: next, previous_manifest: COURSE }]);
    expect(await at.update(ME, { plugin_id, version: 2, commit_sha: SHA })).toMatchObject({ ok: true });
    expect(at.rows()).toMatchObject([{ commit_sha: SHA, manifest: COURSE, previous_manifest: next }]);
  });
});

describe("新しいバージョン", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  // 前に調べてから 1 日が過ぎたところ
  const nextDay = (at: ReturnType<typeof setup>) => void (at.w.now.ms += DAY_MS);
  // ハートビートが渡す、置く SHA
  const placed = async (at: ReturnType<typeof setup>) => (await sessionPlugins(at.w.db, { machineId: MCH, userId: OWNER })).flatMap(({ plugins }) => plugins.map((p) => p.commit_sha));
  const latest = async (at: ReturnType<typeof setup>, who?: Principal) => (await at.list(who)).map((row) => row["latest_commit_sha"]);

  it("見つけても、更新を選ぶまで、入れた SHA とセッションに置く SHA は変わらない。選ぶと新しい SHA を置き、新しいバージョンは無くなる", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    for (let day = 0; day < 3; day += 1) {
      expect(await at.list()).toMatchObject([{ commit_sha: SHA, latest_commit_sha: NEXT, version: 1 }]);
      expect(await placed(at)).toEqual([SHA, SHA]);
      nextDay(at);
    }
    expect(await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT })).toMatchObject({ ok: true });
    expect(await placed(at)).toEqual([NEXT, NEXT]);
    expect(await latest(at)).toEqual([null]);
  });

  it("1 日の間は調べ直さず、控えた結果を返す", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    await at.list();
    const heads = () => at.hub.reads.filter(({ path }) => path === "/repos/acme-open/tools/branches/feature%2Fmain").length;
    const before = heads();
    at.w.now.ms += DAY_MS - 1;
    expect(await latest(at)).toEqual([NEXT]);
    expect(heads()).toBe(before);
    at.w.now.ms += 1;
    await at.list();
    expect(heads()).toBe(before + 1);
  });

  it.each([
    ["先頭のコミットを入れている", "acme/api", "", SHA],
    ["先へ進んだが、入れたフォルダの中身は同じ", "acme/mine", "", SHA],
    ["先頭のコミットに、入れたフォルダが無い", "acme-open/catalog", "skills/old", SHA],
  ])("%sなら、新しいバージョンは無い", async (_name, repository, path, sha) => {
    const at = setup();
    expect(await at.add(ME, repository, path, sha)).toMatchObject({ ok: true });
    expect(await latest(at)).toEqual([null]);
  });

  it("公式の一覧にあるものは、リポジトリの先頭でなく、一覧が決めた SHA を新しいバージョンにする。入れたものより古ければ勧めない", async () => {
    const at = setup();
    // 公式の一覧は course を SHA に決めていて、リポジトリの先頭は NEXT
    await at.added(ME, "acme-open/course", "skills/learn");
    await at.w.read(ME, "plugin_catalog.list", { source: "official" });
    const copy = JSON.parse(at.copies.texts.get("official")!.text) as { copy: { entries: { name: string; manifest?: string; place: { path: string; commit_sha: string } }[] } };
    const entry = copy.copy.entries.find(({ name }) => name === "course")!;
    delete entry.manifest;
    entry.place.path = "skills/learn";
    at.copies.texts.set("official", { text: JSON.stringify(copy), tag: "next" });
    expect(await latest(at)).toEqual([null]);

    const [{ plugin_id } = { plugin_id: "" }] = at.rows();
    await at.update(ME, { plugin_id, version: 1, commit_sha: NEXT });
    expect(await latest(at)).toEqual([null]);
  });

  it("一覧の側だけに中身があるものは、一覧の中身が変われば新しいバージョンになり、一覧から外れたら、替える先は無い", async () => {
    const at = setup();
    await at.w.read(ME, "plugin_catalog.list", { source: "official" });
    await at.added(ME, "acme-open/course", "skills");
    expect(await latest(at)).toEqual([null]);
    const text = at.copies.texts.get("official")!.text;
    const copy = JSON.parse(text) as { copy: { entries: { name: string; manifest?: string; place: { commit_sha: string } }[] } };
    const entry = copy.copy.entries.find(({ name }) => name === "course")!;
    Object.assign(entry, { manifest: JSON.stringify({ name: "course", skills: ["./learn", "./other"] }), place: { ...entry.place, commit_sha: NEXT } });
    nextDay(at);
    const put = (value: unknown) => at.copies.texts.set("official", { text: JSON.stringify({ ...(value as object), tried_at: new Date(at.w.now.ms).toISOString() }), tag: "next" });
    put(copy);
    expect(await latest(at)).toEqual([NEXT]);
    // 見つけた後に写しが替わったら、足せなくなった SHA を勧め続けない
    put({ ...copy, copy: { ...copy.copy, entries: copy.copy.entries.filter((one) => one !== entry) } });
    expect(await latest(at)).toEqual([null]);
  });

  it("GitHub の呼び出しの上限に当たっても一覧を返し、前の結果を消さない。次に読むときに調べ直す", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    const real = at.hub.state;
    real.limited = true;
    expect(await latest(at)).toEqual([null]);
    expect(at.rows()[0]!["latest"]).toBeUndefined();
    real.limited = false;
    expect(await latest(at)).toEqual([NEXT]);
  });

  it("足した後に読めなくなったリポジトリのものは調べず、前に見つけたものも返さない", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    expect(await latest(at)).toEqual([NEXT]);
    at.hub.state.gone.add("acme-open/tools");
    nextDay(at);
    expect(await latest(at)).toEqual([null]);
  });

  it("調べた結果を控えても版は変わらず、前に読んだ版からの変更を断らない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    await at.list();
    expect(at.rows()).toMatchObject([{ latest: { commit_sha: NEXT }, version: 1 }]);
    expect(await at.update(ME, { plugin_id, version: 1, enabled: false })).toMatchObject({ ok: true });
    expect(await latest(at)).toEqual([NEXT]);
  });
});

describe("委任の範囲", () => {
  // 範囲の外のプロジェクトがあることを示す文字
  const leaks = [HIDDEN_PRJ, "acme-hidden", "acme/hidden"];
  const expectQuiet = (answer: unknown) => {
    for (const leak of leaks) expect(JSON.stringify(answer)).not.toContain(leak);
  };

  it("委任で足したものは、範囲の外のプロジェクトと、後から作ったプロジェクトのセッションに載らない", async () => {
    const at = setup();
    await at.added(AGENT, "acme-open/tools");
    at.w.project(LATER_PRJ, TEAM);
    at.w.session({ session_id: ses(3), project_id: LATER_PRJ });
    expect(await at.given()).toEqual({ [ses(1)]: ["deploy-tools"] });
    expect(await at.list()).toMatchObject([{ project_ids: [PRJ], future_projects: false, added_by_agent: true }]);
  });

  it("範囲の中だけのものは、委任から更新・無効・削除できる", async () => {
    const at = setup();
    const { plugin_id } = await at.added(AGENT, "acme-open/tools");
    expect(await at.update(AGENT, { plugin_id, version: 1, commit_sha: NEXT })).toMatchObject({ ok: true });
    expect(await at.update(AGENT, { plugin_id, version: 2, enabled: false })).toMatchObject({ ok: true });
    expect(await at.remove(AGENT, plugin_id)).toMatchObject({ ok: true });
  });

  it.each([
    ["本人が足した「すべて」の形", async (at: ReturnType<typeof setup>) => at.added(ME, "acme-open/tools")],
    [
      "本人が範囲の外へ広げたもの",
      async (at: ReturnType<typeof setup>) => {
        const { plugin_id } = await at.added(AGENT, "acme-open/tools");
        await at.update(ME, { plugin_id, version: 1, add_project_ids: [HIDDEN_PRJ] });
        return { plugin_id, version: 2 };
      },
    ],
  ])("範囲の外にも効くものは、更新・有効と無効・削除を 403 で断り、範囲の外を出さない: %s", async (_name, seed) => {
    const at = setup();
    const target = await seed(at);
    const before = structuredClone(at.rows());
    const answers = [await at.update(AGENT, { ...target, commit_sha: NEXT }), await at.update(AGENT, { ...target, enabled: false }), await at.update(AGENT, { ...target, enabled: true }), await at.remove(AGENT, target.plugin_id)];
    expect(answers).toEqual(answers.map(() => refusal(403, "scope_insufficient")));
    expect(at.rows()).toEqual(before);
    const listed = await at.list(AGENT);
    expect(listed).toMatchObject([{ project_ids: [PRJ], future_projects: null, owner_only: true }]);
    expectQuiet([answers, listed]);
  });

  it("使うプロジェクトは、範囲の中だけを入れるか外せ、範囲の外の分は変わらない", async () => {
    const at = setup();
    const target = await at.added(ME, "acme-open/tools");
    for (const item of [{ add_project_ids: [HIDDEN_PRJ] }, { remove_project_ids: [HIDDEN_PRJ] }, { remove_project_ids: [PRJ, HIDDEN_PRJ] }]) {
      expect(await at.update(AGENT, { ...target, ...item })).toEqual(refusal(404, "not_found"));
    }
    expect(await at.update(AGENT, { ...target, remove_project_ids: [PRJ] })).toMatchObject({ ok: true });
    expect(await at.given()).toEqual({ [ses(2)]: ["deploy-tools"] });
  });

  it("「すべて」の形にできない", async () => {
    const at = setup();
    const target = await at.added(AGENT, "acme-open/tools");
    expect(await at.update(AGENT, { ...target, future_projects: true })).toEqual(refusal(403, "scope_insufficient"));
    expect(at.rows()).toMatchObject([{ scope: { kind: "selected", project_ids: [PRJ] }, version: 1 }]);
  });

  it("範囲の中で使わないものは、一覧に出ず、無いものと同じ答えで断る。名前が重なっても、どこで使うかは出さない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    await at.update(ME, { plugin_id, version: 1, remove_project_ids: [PRJ] });
    expect(await at.list(AGENT)).toEqual([]);
    expect(await at.update(AGENT, { plugin_id, version: 2, add_project_ids: [PRJ] })).toEqual(refusal(404, "not_found"));
    expect(await at.remove(AGENT, plugin_id)).toEqual(refusal(404, "not_found"));
    expect(await at.add(AGENT, "acme-open/skills", "copy")).toEqual(refusal(409, "name_taken"));
  });

  it("範囲の外のリポジトリから本人が足したものは、リポジトリの名前と中身を委任に返さない", async () => {
    const at = setup();
    await at.added(ME, "acme/hidden");
    const listed = await at.list(AGENT);
    expect(listed).toMatchObject([{ name: "hidden", repository: null, path: null, contents: null }]);
    expectQuiet(listed);
  });

  it("使えるプロジェクトの無い委任と、read の委任からは足せない", async () => {
    const at = setup();
    for (const who of [agentOf([]), agentOf([id("prj", 2)]), agentOf([PRJ], "read")]) {
      expect(await at.add(who, "acme-open/tools")).toMatchObject({ status: 403, reason: "scope_insufficient" });
    }
    expect(at.rows()).toEqual([]);
  });

  it("ミッションの証明は本人と同じ範囲で足し、AI が追加したものとして出す", async () => {
    const at = setup();
    await at.added(mission(OWNER), "acme-open/tools");
    expect(await at.list()).toMatchObject([{ future_projects: true, added_by_agent: true }]);
  });
});

describe("PC が置けなかったもの", () => {
  type Failure = { readonly on: number; readonly reason?: string; readonly commit_sha?: string };
  const failing = (at: ReturnType<typeof setup>, ...failures: Failure[]) =>
    at.w.machine(MCH, OWNER, { unplaced_plugins: failures.map(({ on, reason = "not_fetched", commit_sha = SHA }) => ({ name: "deploy-tools", commit_sha, reason, session_ids: [ses(on)] })) as never });
  const reasons = async (at: ReturnType<typeof setup>, who: Principal = ME) => (await at.list(who)).map((row) => row["unplaced_reasons"]);

  it("置けなかった理由の種類を、重ねずに本人の一覧に返す。報告から消えたら返さない", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    expect(await reasons(at)).toEqual([[]]);
    failing(at, { on: 1 }, { on: 2 }, { on: 2, reason: "refused" });
    expect(await reasons(at)).toEqual([["not_fetched", "refused"]]);
    failing(at);
    expect(await reasons(at)).toEqual([[]]);
  });

  it("前の SHA・無効のもの・使わないプロジェクト・終わったセッションの分は返さない", async () => {
    const at = setup();
    const { plugin_id } = await at.added(ME, "acme-open/tools");
    failing(at, { on: 1, commit_sha: NEXT }, { on: 9 });
    expect(await reasons(at)).toEqual([[]]);
    failing(at, { on: 1 });
    await at.update(ME, { plugin_id, version: 1, remove_project_ids: [PRJ] });
    expect(await reasons(at)).toEqual([[]]);
    await at.update(ME, { plugin_id, version: 2, add_project_ids: [PRJ] });
    expect(await reasons(at)).toEqual([["not_fetched"]]);
    await at.update(ME, { plugin_id, version: 3, enabled: false });
    expect(await reasons(at)).toEqual([[]]);
  });

  it("同じものを入れたほかの人の一覧には出ない", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    await at.added(human(MEMBER), "acme-open/tools");
    failing(at, { on: 1 });
    expect(await reasons(at)).toEqual([["not_fetched"]]);
    expect(await reasons(at, human(MEMBER))).toEqual([[]]);
  });

  it("委任には、範囲の中のセッションで起きた分の理由だけを返し、範囲の外で起きたことも、外のプロジェクトも出さない", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    failing(at, { on: 2 });
    expect(await reasons(at)).toEqual([["not_fetched"]]);
    const quiet = await at.list(AGENT);
    expect(quiet.map((row) => row["unplaced_reasons"])).toEqual([[]]);
    failing(at, { on: 1 }, { on: 2, reason: "refused" });
    const seen = await at.list(AGENT);
    expect(seen.map((row) => row["unplaced_reasons"])).toEqual([["not_fetched"]]);
    for (const leak of [HIDDEN_PRJ, "acme-hidden", ses(2)]) expect(JSON.stringify([quiet, seen])).not.toContain(leak);
  });
});

describe("上限で切られた、置けなかったものの残りの数（#4027）", () => {
  const cut = (at: ReturnType<typeof setup>, ...rest: [on: number, remaining: number][]) =>
    at.w.machine(MCH, OWNER, { unplaced_plugins_remaining: rest.map(([on, remaining]) => ({ session_id: ses(on), remaining })) as never });
  const remaining = async (at: ReturnType<typeof setup>, who: Principal = ME) => (await at.list(who)).map((row) => row["unplaced_remaining"]);

  it("見えるセッションの分を合わせ、先頭の行だけに付ける。終わったセッションの分と、数の無い前の版の報告では付けない", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    const [row] = at.w.table.rows("users").filter((one) => String(one["sk"]).startsWith("PLUGIN#"));
    at.w.table.seed("users", { ...row!, plugin_id: `plg_${uuid(0xfff)}`, sk: `PLUGIN#plg_${uuid(0xfff)}`, name: "other" });
    cut(at, [1, 2], [2, 3], [9, 4]);
    expect((await remaining(at)).filter((count) => count !== undefined)).toEqual([5]);
    expect((await at.list(ME))[0]).toHaveProperty("unplaced_remaining", 5);
    at.w.machine(MCH, OWNER, {});
    expect((await at.list(ME)).filter((one) => "unplaced_remaining" in one)).toEqual([]);
  });

  it("委任には、範囲の外のプロジェクトの分を数えない", async () => {
    const at = setup();
    await at.added(ME, "acme-open/tools");
    cut(at, [2, 3]);
    expect([await remaining(at), await remaining(at, AGENT)]).toEqual([[3], [undefined]]);
    cut(at, [1, 2], [2, 3]);
    expect(await remaining(at, AGENT)).toEqual([2]);
  });
});

describe("操作の記録", () => {
  it("だれが・いつ・どの経路で・どの SHA を選んだかを残し、シークレットの値を残さない", async () => {
    const at = setup();
    const item = { repository: "acme-open/tools", path: "", commit_sha: SHA, idempotency_key: uuid(0x2000) };
    const result = await dispatch({ endpoint: "user", channel: "mcp", operation: "plugins.create", token: null, principal: AGENT, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, at.w.deps);
    const created = (result as unknown as { items: Result[] }).items[0]!.item;
    const place = { name: "deploy-tools", repository: "acme-open/tools", path: "" };
    expect(at.audits("plugins.create")).toMatchObject([
      { pk: `USER#${OWNER}`, at: new Date(T0).toISOString(), channel: "mcp", actor: { kind: "delegation", user_id: OWNER, delegation_id: `dlg_${uuid(9)}` }, target_ids: [created["plugin_id"]], result: { outcome: "ok" }, plugin: { ...place, before_commit_sha: null, after_commit_sha: SHA } },
    ]);
    expect(at.rows()).toMatchObject([{ added_via: { channel: "mcp", agent: true } }]);

    await at.update(ME, { plugin_id: created["plugin_id"], version: 1, commit_sha: NEXT });
    expect(at.audits("plugins.update")).toMatchObject([{ channel: "screen", actor: { kind: "human", user_id: OWNER }, plugin: { ...place, before_commit_sha: SHA, after_commit_sha: NEXT } }]);
    // plugin.json の env に書かれた値は、記録にも、選択の行にも、ログにも出ない
    expect(JSON.stringify([at.w.table.rows("audit"), at.rows(), at.lines])).not.toContain("acme-secret-value");
  });

  it("断った要求にも、だれが・どの操作をしたかを残す", async () => {
    const at = setup();
    await at.add(ME, "acme/theirs");
    expect(at.audits("plugins.create")).toMatchObject([{ actor: { user_id: OWNER }, result: { outcome: "rejected", reasons: ["not_found"] } }]);
    expect(JSON.stringify(at.w.table.rows("audit"))).not.toContain("theirs");
  });
});

it("フィーチャートグル plugins が Off の間は、どの操作も 404 feature_disabled で断り、選択の行を変えない", async () => {
  const at = setup();
  const { plugin_id } = await at.added(ME, "acme-open/tools");
  const off = setup({ on: false });
  for (const row of at.rows()) off.w.table.seed("users", row as never);
  const before = structuredClone(off.rows());
  const answers = [await off.look(ME, "acme-open/tools"), await off.w.read(ME, "plugins.list", {}), await off.w.read(ME, "plugin_catalog.list", { source: "official" }), await off.add(ME, "acme-open/skills", "copy"), await off.update(ME, { plugin_id, version: 1, enabled: false }), await off.remove(ME, plugin_id)];
  expect(answers).toEqual(answers.map(() => refusal(404, "feature_disabled")));
  expect(off.rows()).toEqual(before);
});
