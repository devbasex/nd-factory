import { createHash, generateKeyPairSync } from "node:crypto";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubInstallationCodec, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { dispatch } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { sessionPlugins } from "../../src/modules/local/containers.ts";
import { createGithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, id, INC, MCH, mission, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, type Result, T0, TEAM, uuid, world } from "./world.ts";

// plugins.list・plugins.create・plugins.update・plugins.delete（docs/nd-factory/plugins.md の「API と記録」「委任の範囲」「読めるリポジトリ」「名前の重なり」）。
// 振り分けと本物のハンドラーと GitHub の読み手を、偽の GitHub の応答の上で動かし、session_plugins の中身まで通して見る

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
const [SHA, NEXT] = ["a".repeat(40), "b".repeat(40)];
const oidOf = (text: string) => createHash("sha1").update(text).digest("hex");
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
  const state = { limited: false, gone: new Set<string>() };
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
    if (rest === "") return Response.json({ full_name: name, private: !repo.isPublic, visibility: repo.isPublic ? "public" : "private" });
    const commit = /^\/git\/commits\/(\w+)$/.exec(rest)?.[1];
    if (commit !== undefined) {
      const files = repo.commits[commit];
      if (files === undefined) return missing();
      const tree = oidOf(`${name}/${commit}`);
      trees.set(tree, { files, links: repo.links ?? [] });
      return Response.json({ sha: commit, tree: { sha: tree } });
    }
    const tree = trees.get(/^\/git\/trees\/(\w+)$/.exec(rest)?.[1] ?? "");
    if (tree !== undefined) {
      for (const text of Object.values(tree.files)) blobs.set(oidOf(text), text);
      return Response.json({ truncated: false, tree: Object.entries(tree.files).map(([path, text]) => ({ path, mode: tree.links.includes(path) ? "120000" : "100644", type: "blob", sha: oidOf(text), size: text.length })) });
    }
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
  const w = world({ github, logSink: (line) => lines.push(line) });
  if (on) w.table.seed("saas", writeRow(globalFlagCodec, { ...BASE, name: "plugins", on, updated_at: AT }));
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
  const list = async (who: Principal = ME) => (await w.read(who, "plugins.list", {})).items;
  const update = (who: Principal, item: object) => w.read(who, "plugins.update", item);
  const remove = (who: Principal, plugin_id: string) => w.read(who, "plugins.delete", { plugin_id });
  const rows = () => w.table.rows("users").filter((row) => String(row["sk"]).startsWith("PLUGIN#"));
  // セッションの番号ごとの、ハートビートが渡すプラグインの名前
  const given = async () => Object.fromEntries((await sessionPlugins(w.db, { machineId: MCH, userId: OWNER })).map(({ session_id, plugins }) => [session_id, plugins.map((p) => p.name)]));
  const audits = (operation: string) => w.table.rows("audit").filter((row) => row["operation"] === operation && row["item_index"] !== undefined);
  return { w, hub, lines, add, added, list, update, remove, rows, given, audits };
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
  const answers = [await off.w.read(ME, "plugins.list", {}), await off.add(ME, "acme-open/skills", "copy"), await off.update(ME, { plugin_id, version: 1, enabled: false }), await off.remove(ME, plugin_id)];
  expect(answers).toEqual(answers.map(() => refusal(404, "feature_disabled")));
  expect(off.rows()).toEqual(before);
});
