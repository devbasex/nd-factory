import { createHash, generateKeyPairSync } from "node:crypto";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createByteCache } from "../../src/modules/projects/byte-cache.ts";
import { excerptOf, foldedOf, searchableOf } from "../../src/modules/projects/document-search.ts";
import { titleOf } from "@nd-factory/core/document-title";
import { createGithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, id, INC, MEMBER, OTHER_PRJ, OUTSIDER, OWNER, PRJ, refusal, refusalAtLimit, T0, TEAM, world } from "./world.ts";

// documents.list・documents.get・documents.search・repositories.update。振り分けと本物のハンドラーと GitHub の読み手を、偽の GitHub の応答の上で動かす

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
const COMMIT = "a".repeat(40);
const oids = new Map<string, string>();
// 偽の GitHub は要求ごとに全部の文書を引き直すので、同じ文のハッシュを使い回す
const oidOf = (text: string): string => {
  const oid = oids.get(text) ?? createHash("sha1").update(text).digest("hex");
  oids.set(text, oid);
  return oid;
};

type Repo = { branches: Record<string, Record<string, string>>; defaultBranch: string };
// 偽の Pull Request。ref は branches のキー。files は変えたファイルと種類
type FakePull = { files: Record<string, string>; fork?: boolean; head?: string };
// main のほかの版のコミットは、名前から決まる
const commitOf = (ref: string) => (ref === "main" ? COMMIT : oidOf(ref));

// 偽の GitHub。readable に無いリポジトリの token を 422 で拒む（App の導入の範囲の外か、権限の不足）
function setup(files: Record<string, string>, over: { branches?: Repo["branches"]; pulls?: Record<number, FakePull>; readable?: string[]; isTruncated?: boolean } = {}) {
  const repo: Repo = { branches: { main: files, ...over.branches }, defaultBranch: "main" };
  const readable = new Set(over.readable ?? ["Web"]);
  const requests: { path: string; body: { query?: string; repositories?: string[]; permissions?: object } }[] = [];
  let limited = false;
  const trees = new Map<string, Record<string, string>>();
  const treeOid = (branch: string, dir: string): string | null => {
    const prefix = dir === "" ? "" : `${dir}/`;
    const inside = Object.entries(repo.branches[branch]!).filter(([path]) => path.startsWith(prefix));
    if (inside.length === 0) return null;
    const oid = oidOf(JSON.stringify([dir, inside]));
    trees.set(oid, Object.fromEntries(inside.map(([path, text]) => [path.slice(prefix.length), text])));
    return oid;
  };
  const blobs = () => new Map(Object.values(repo.branches).flatMap((all) => Object.values(all).map((text) => [oidOf(text), text] as const)));
  const blob = (text: string) => ({ oid: oidOf(text), byteSize: Buffer.byteLength(text), isBinary: text.includes("\0"), isTruncated: over.isTruncated === true, text: text.includes("\0") ? null : over.isTruncated === true ? text.slice(0, 5) : text });
  const fileAt = (expression: string) => {
    const [commit, path] = [expression.slice(0, 40), expression.slice(41)];
    const text = Object.entries(repo.branches).find(([ref]) => commitOf(ref) === commit)?.[1][path];
    return text === undefined ? null : blob(text);
  };
  // 変えたファイルの 1 ページ。続きの印は、次に読むファイルの番号
  const pullAt = (number: number, after: string | null) => {
    const pull = over.pulls?.[number];
    if (pull === undefined) return null;
    const start = Number(after ?? 0);
    const changed = Object.entries(pull.files).map(([path, changeType]) => ({ path, changeType }));
    return {
      headRefOid: pull.head ?? commitOf(`refs/pull/${number}/head`),
      isCrossRepository: pull.fork === true,
      files: { nodes: changed.slice(start, start + 100), pageInfo: { hasNextPage: changed.length > start + 100, endCursor: String(start + 100) } },
    };
  };
  const fetch = async (input: Request): Promise<Response> => {
    const { pathname } = new URL(input.url);
    const body = (input.method === "POST" ? await input.json() : {}) as { query?: string; variables?: Record<string, string>; repositories?: string[]; permissions?: object };
    requests.push({ path: pathname, body });
    if (limited) return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    if (pathname.endsWith("/access_tokens")) return body.repositories?.every((name) => readable.has(name)) === true ? Response.json({ token: "example-token" }, { status: 201 }) : Response.json({}, { status: 422 });
    const tree = /\/git\/trees\/(.+)$/.exec(pathname);
    if (tree) return Response.json({ truncated: false, tree: Object.entries(trees.get(tree[1]!)!).map(([path, text]) => ({ path, type: "blob", sha: oidOf(text), size: Buffer.byteLength(text) })) });
    const raw = /\/git\/blobs\/(.+)$/.exec(pathname);
    if (raw) return Response.json({ content: Buffer.from(blobs().get(raw[1]!)!).toString("base64") });
    const { query = "", variables = {} } = body;
    if (query.includes("head:")) {
      const asked = variables["version"]?.replace("^{commit}", "").replace("refs/heads/", "");
      const branch = asked === undefined ? repo.defaultBranch : (Object.keys(repo.branches).find((ref) => ref === asked || commitOf(ref) === asked) ?? asked);
      const pull = query.includes("pull:") ? pullAt(Number(variables["number"]), null) : undefined;
      if (repo.branches[branch] === undefined || pull === null) return Response.json({ data: { repository: { head: null } }, errors: [{ type: "NOT_FOUND" }] });
      const places = Object.entries(variables).filter(([name]) => /^p\d+$/.test(name)).map(([name, dir]) => [name, treeOid(branch, dir)] as const);
      const target = { oid: commitOf(branch), committedDate: "2026-12-01T09:00:00+09:00", tree: { oid: treeOid(branch, "") }, ...Object.fromEntries(places.map(([name, oid]) => [name, oid === null ? null : { object: { oid } }])) };
      const head = asked === undefined ? { name: branch, target } : target;
      return Response.json({ data: { repository: { head, ...(pull === undefined ? {} : { pull }) } }, ...(places.some(([, oid]) => oid === null) ? { errors: [{ type: "NOT_FOUND", path: ["repository", "head", "target", "p0"] }] } : {}) });
    }
    if (query.includes("pull:")) return Response.json({ data: { repository: { pull: pullAt(Number(variables["number"]), variables["after"] ?? null) } } });
    if (query.includes("f0:")) {
      return Response.json({ data: { repository: Object.fromEntries(Object.entries(variables).filter(([name]) => /^f\d+$/.test(name)).map(([name, expression]) => [name, fileAt(expression)])) } });
    }
    if (query.includes("file:")) return Response.json({ data: { repository: { file: fileAt(variables["expression"]!) } } });
    const asked = [...query.matchAll(/(b\d+): object\(oid: "([0-9a-f]+)"\)/g)];
    return Response.json({ data: { repository: Object.fromEntries(asked.map(([, name, oid]) => [name, blob(blobs().get(oid!)!)])) } });
  };
  const lines: string[] = [];
  const now = { ms: T0 };
  const clock = createClock(() => now.ms);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line));
  const github = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, async () => privateKey, { clock, log, fetch });
  const w = world({ github });
  const list = (who = human(MEMBER), item: object = {}) => w.read(who, "documents.list", { project_id: PRJ, repository: "acme/web", ...item });
  const get = (path: string, who = human(MEMBER), item: object = {}) => w.read(who, "documents.get", { project_id: PRJ, repository: "acme/web", commit: COMMIT, path, ...item });
  const search = (query: string, item: object = {}, who = human(MEMBER)) => w.read(who, "documents.search", { project_id: PRJ, repository: "acme/web", commit: COMMIT, query, ...item });
  const image = (path: string, item: object = {}, who = human(MEMBER)) => w.read(who, "documents.image", { project_id: PRJ, repository: "acme/web", commit: COMMIT, path, ...item });
  return { w, list, get, image, search, requests, lines, now, readable, limit: () => (limited = true) };
}

const FILES = { "docs/b.md": "---\ntitle: x\n---\n```\n# コード\n```\n## `B` の **設計**\n", "docs/a.md": "# A\n", "docs/page.html": "<!doctype html><title>ページ &amp; 表</title>", "docs/image.png": "x", "src/index.ts": "secret", "README.md": "# 根\n" };

describe("画像を開く（#2697）", () => {
  it("文書の置き場の画像を、種類と base64 の中身で返す", async () => {
    const { image } = setup(FILES);
    expect(await image("docs/image.png")).toEqual({ ok: true, item: { project_id: PRJ, repository: "acme/Web", commit: COMMIT, path: "docs/image.png", media_type: "image/png", data: Buffer.from("x").toString("base64") } });
  });

  it("置き場の外の画像は、開く版の Pull Request が変えたものだけを返す", async () => {
    const ref = "refs/pull/7/head";
    const files = { ...FILES, "mock/new.png": "new", "mock/old.png": "old" };
    const { image } = setup(FILES, { branches: { [ref]: files }, pulls: { 7: { files: { "mock/new.png": "ADDED" } } } });
    const at = { commit: commitOf(ref), pull_request: 7 };
    expect(await image("mock/new.png", at)).toMatchObject({ ok: true, item: { data: Buffer.from("new").toString("base64") } });
    for (const refused of [await image("mock/old.png", at), await image("mock/new.png", { commit: commitOf(ref) })]) expect(refused).toMatchObject(refusal(409, "document_not_found"));
  });

  it("画像でない形式・SVG・無いパスを document_not_found に、4 MB を超える画像を document_too_large にする", async () => {
    const { image } = setup({ ...FILES, "docs/a.svg": "<svg/>", "docs/big.png": "x".repeat(4 * 1024 * 1024 + 1) });
    for (const path of ["docs/a.md", "docs/a.svg", "docs/gone.png", "src/index.ts"]) expect(await image(path)).toMatchObject(refusal(409, "document_not_found"));
    expect(await image("docs/big.png")).toEqual(refusalAtLimit("document_too_large", { now: 4 * 1024 * 1024 + 1, limit: 4 * 1024 * 1024, unit: "bytes", reduce: "shrink" }));
  });

  it("チームの席の無い人には 404 だけを返し、GitHub を呼ばない", async () => {
    const { image, requests } = setup(FILES);
    expect(await image("docs/image.png", {}, human(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
    expect(requests).toEqual([]);
  });
});

describe("文書の一覧（#721）", () => {
  it("文書の置き場の下の Markdown と HTML だけを、最初の見出しの名前でパスの順に並べ、コミットを返す", async () => {
    const { list, requests } = setup(FILES);
    expect(await list()).toEqual({
      ok: true,
      items: [
        {
          project_id: PRJ,
          repository: "acme/Web",
          branch: "main",
          commit: COMMIT,
          committed_at: "2026-12-01T00:00:00.000Z",
          pull_request: null,
          documents: [
            { kind: "document", depth: 0, title: "A", path: "docs/a.md", format: "markdown", size: 4, listed: true, changed: false },
            { kind: "document", depth: 0, title: "B の 設計", path: "docs/b.md", format: "markdown", size: Buffer.byteLength(FILES["docs/b.md"]), listed: true, changed: false },
            { kind: "document", depth: 0, title: "ページ & 表", path: "docs/page.html", format: "html", size: Buffer.byteLength(FILES["docs/page.html"]), listed: true, changed: false },
          ],
          outline_errors: [],
          truncated: false,
          untitled: 0,
        },
      ],
      next_cursor: null,
    });
    // token は、そのリポジトリ 1 つと contents: read だけに絞る
    expect(requests[0]!.body).toEqual({ repositories: ["Web"], permissions: { contents: "read" } });
  });

  it("目次のファイルの順と段で並べ、無い文書を示し、目次に無い文書を後ろに残す", async () => {
    const outline = JSON.stringify({ version: 1, documents: [{ path: "b.md", title: "先頭" }, { title: "詳細", children: [{ path: "a.md" }, { path: "gone.md" }] }] });
    const { list } = setup({ ...FILES, "docs/nd-docs.json": outline });
    expect((await list()).items[0]!["documents"]).toMatchObject([
      { kind: "document", depth: 0, title: "先頭", path: "docs/b.md", listed: true },
      { kind: "group", depth: 0, title: "詳細" },
      { kind: "document", depth: 1, title: "A", path: "docs/a.md", listed: true },
      { kind: "missing", depth: 1, title: "gone.md", path: "docs/gone.md" },
      { kind: "document", depth: 0, path: "docs/page.html", listed: false },
    ]);
  });

  it("目次のファイルの形が違えば、パスの順で出して、読めなかった目次を返す", async () => {
    const { list } = setup({ "docs/a.md": "# A", "docs/nd-docs.json": "{}" });
    expect((await list()).items[0]).toMatchObject({ outline_errors: ["docs/nd-docs.json"], documents: [{ path: "docs/a.md", listed: true }] });
  });

  it("1,000 件を超えた文書を出さず、300 件を超えた文書はファイルの名前で出す", async () => {
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, k) => [`docs/${String(k).padStart(4, "0")}.md`, `# 題 ${k}`]));
    const set = (await setup(many).list()).items[0] as { documents: { title: string }[]; truncated: boolean; untitled: number };
    expect([set.documents.length, set.truncated, set.untitled]).toEqual([1000, true, 700]);
    expect([set.documents[299]!.title, set.documents[300]!.title]).toEqual(["題 299", "0300.md"]);
  });

  it("持ち主が変えたブランチと置き場を読む。重なる置き場の文書は 1 度だけ出す", async () => {
    const { w, list } = setup(FILES, { branches: { pages: { "guide/x.md": "# X", "guide/sub/y.md": "# Y" } } });
    const update = (who: typeof OWNER, over: object = {}) => w.read(human(who), "repositories.update", { project_id: PRJ, repo_id: id("repo", 1), doc_branch: "pages", doc_paths: ["guide/sub", "."], ...over });
    expect(await update(MEMBER)).toMatchObject(refusal(403, "role_insufficient"));
    expect(await update(OWNER, { repo_id: id("repo", 99) })).toMatchObject(refusal(404, "not_found"));
    expect(await update(OWNER, { doc_paths: ["../.."] })).toMatchObject(refusal(400, "item_invalid"));
    expect(await update(OWNER)).toMatchObject({ ok: true });
    expect((await w.read(human(MEMBER), "repositories.list", { project_id: PRJ })).items).toMatchObject([{ doc_branch: "pages", doc_paths: ["guide/sub", "."] }, { doc_branch: null, doc_paths: ["docs"] }, {}]);
    expect((await list()).items[0]).toMatchObject({ branch: "pages", documents: [{ path: "guide/sub/y.md" }, { path: "guide/x.md" }] });
    expect(await update(OWNER, { doc_branch: "gone" })).toMatchObject({ ok: true });
    expect(await list()).toMatchObject(refusal(409, "version_not_found"));
    // null で既定のブランチへ戻る
    expect(await update(OWNER, { doc_branch: null, doc_paths: ["nothing"] })).toMatchObject({ ok: true });
    expect((await list()).items[0]).toMatchObject({ branch: "main", documents: [] });
  });
});

describe("文書の版（#721）", () => {
  const versions = () =>
    setup(FILES, {
      branches: {
        "design/x": { "docs/a.md": "# 案 X\n" },
        "refs/tags/v1.0": { "docs/a.md": "# 1.0 の A\n" },
        "refs/pull/7/head": { ...FILES, "docs/a.md": "# 直した A\n", "packages/ui/README.md": "# 部品の設計\n", "src/index.ts": "changed" },
      },
      pulls: { 7: { files: { "docs/a.md": "MODIFIED", "packages/ui/README.md": "ADDED", "src/index.ts": "MODIFIED", "docs/old.md": "DELETED" } } },
    });

  it.each([
    ["branch:design/x", "design/x", commitOf("design/x"), "案 X"],
    ["tag:v1.0", null, commitOf("refs/tags/v1.0"), "1.0 の A"],
    ["pr:7", null, commitOf("refs/pull/7/head"), "直した A"],
    [`commit:${commitOf("design/x")}`, null, commitOf("design/x"), "案 X"],
  ])("%s の版の一覧を、その版のコミットで返し、本文もそのコミットから読む", async (version, branch, commit, title) => {
    const { list, get } = versions();
    const set = (await list(human(MEMBER), { ref: version })).items[0]!;
    expect(set).toMatchObject({ branch, commit });
    expect((set["documents"] as object[])[0]).toMatchObject({ path: "docs/a.md", title });
    expect((await get("docs/a.md", human(MEMBER), { commit })).item).toMatchObject({ text: `# ${title}\n` });
  });

  it.each(["main", "commit:abcdef0", "branch:", "branch:a^{tree}", "tag:v1:docs", "pr:0", "pr:7/merge"])("書き方の合わない版 %s を拒み、GitHub を呼ばない", async (version) => {
    const { list, requests } = versions();
    expect(await list(human(MEMBER), { ref: version })).toMatchObject(refusal(400, "item_invalid"));
    expect(requests).toEqual([]);
  });

  it.each(["branch:gone", "tag:gone", "pr:99", `commit:${"f".repeat(40)}`])("無い版 %s は version_not_found", async (version) => {
    expect(await versions().list(human(MEMBER), { ref: version })).toMatchObject(refusal(409, "version_not_found"));
  });

  it("Pull Request の版は、変えた文書に印を付け、置き場の外の変えた文書も並べる。ほかの版では読めない", async () => {
    const { list, get, requests } = versions();
    const set = (await list(human(MEMBER), { ref: "pr:7" })).items[0]!;
    expect(set["pull_request"]).toEqual({ number: 7, from_fork: false, changes_truncated: false });
    expect(set["documents"]).toMatchObject([
      { path: "docs/a.md", changed: true, listed: true },
      { path: "docs/b.md", changed: false },
      { path: "docs/page.html", changed: false },
      { path: "packages/ui/README.md", title: "部品の設計", changed: true, listed: false },
    ]);
    expect(requests[0]!.body).toEqual({ repositories: ["Web"], permissions: { contents: "read", pull_requests: "read" } });
    const commit = commitOf("refs/pull/7/head");
    const inPull = { commit, pull_request: 7 };
    expect(await get("packages/ui/README.md", human(MEMBER), inPull)).toMatchObject({ ok: true });
    expect(await get("packages/ui/README.md", human(MEMBER), { commit })).toMatchObject(refusal(409, "document_not_found"));
    expect(await get("src/index.ts", human(MEMBER), inPull)).toMatchObject(refusal(409, "document_not_found"));
    expect(await get("README.md", human(MEMBER), inPull)).toMatchObject(refusal(409, "document_not_found"));
    // 一覧を返していない関数でも、GitHub に聞き直して読める
    expect(await versions().get("packages/ui/README.md", human(MEMBER), inPull)).toMatchObject({ ok: true });
    // Pull Request の先頭でないコミットは、番号を添えても置き場の外を読めない
    expect(await versions().get("README.md", human(MEMBER), { commit: COMMIT, pull_request: 7 })).toMatchObject(refusal(409, "document_not_found"));
  });

  it("同じリポジトリが 2 つのプロジェクトにあっても、選んだプロジェクトの置き場で読む（#775）", async () => {
    const { w, list, get } = versions();
    const second = id("prj", 3);
    w.project(second, TEAM);
    w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 20), project_id: second, github_repo: "acme/Web", installation_id: 1001, primary: false, added_at: "2026-12-01T00:00:00.000Z", doc_paths: ["packages"] }));
    const inSecond = { project_id: second };
    // 置き場の外の変えた文書は、プロジェクトごとに違う
    const outside = async (item: object) => ((await list(human(MEMBER), { ref: "pr:7", ...item })).items[0]!["documents"] as { path: string; listed: boolean }[]).map((d) => d.path);
    expect((await list(human(MEMBER), { ref: "pr:7", ...inSecond })).items[0]).toMatchObject({ project_id: second });
    expect(await outside(inSecond)).toEqual(["packages/ui/README.md", "docs/a.md"]);
    expect(await outside({})).toContain("docs/b.md");
    const inPull = { commit: commitOf("refs/pull/7/head"), pull_request: 7 };
    expect(await get("docs/a.md", human(MEMBER), { ...inPull, ...inSecond })).toMatchObject({ ok: true, item: { project_id: second } });
    expect(await get("docs/b.md", human(MEMBER), { ...inPull, ...inSecond })).toMatchObject(refusal(409, "document_not_found"));
  });

  it("フォークからの Pull Request と、変えたファイルを読み切れないことを伝える", async () => {
    const many = Object.fromEntries(Array.from({ length: 501 }, (_, k) => [`src/${k}.ts`, "ADDED"]));
    const head = "refs/pull/8/head";
    const inPull = (pull: FakePull) => setup(FILES, { branches: { [head]: FILES }, pulls: { 8: pull } }).list(human(MEMBER), { ref: "pr:8" });
    expect((await inPull({ files: { ...many, "docs/a.md": "MODIFIED" }, fork: true })).items[0]).toMatchObject({ pull_request: { from_fork: true, changes_truncated: true } });
    // 100 件を超えても、続きのページまで読む
    expect((await inPull({ files: { ...Object.fromEntries(Object.entries(many).slice(0, 150)), "docs/a.md": "MODIFIED" } })).items[0]).toMatchObject({ pull_request: { changes_truncated: false }, documents: [{ path: "docs/a.md", changed: true }, {}, {}] });
    // 読む間に Pull Request が進んだら、変えたファイルを当てない
    expect((await inPull({ files: { "docs/a.md": "MODIFIED" }, head: COMMIT })).items[0]).toMatchObject({ pull_request: { changes_truncated: true }, documents: [{ changed: false }, {}, {}] });
  });
});

describe("文書の検索（#721）", () => {
  it("題・パス・本文を、全角と半角・大文字と小文字を区別せずに探し、題とパスに当たった文書を先に並べる", async () => {
    const { search, lines } = setup({ "docs/1.md": "# 一\nＡＰＩ の\nﾃﾞｰﾀ を読む\n", "docs/api.md": "# 二\n", "docs/3.md": "# 三\n" });
    expect((await search("api")).item).toMatchObject({ commit: COMMIT, matches: [{ path: "docs/api.md", excerpt: null }, { path: "docs/1.md", title: "一", excerpt: { before: "# 一 ", hit: "API", after: " の データ を読む" } }], truncated: false, unsearched: 0 });
    expect((await search("の データ")).item).toMatchObject({ matches: [{ path: "docs/1.md" }] });
    expect((await search("無い語")).item).toMatchObject({ matches: [] });
    expect(await search("　 ")).toMatchObject(refusal(400, "item_invalid"));
    // 検索の語をログに残さない
    expect(lines.join("\n")).not.toContain("無い語");
  });

  it("本文を読む上限を超えた文書は、ファイルの名前とパスだけを探し、件数を返す。当たりは 50 件まで", async () => {
    const many = Object.fromEntries(Array.from({ length: 302 }, (_, k) => [`docs/${String(k).padStart(4, "0")}.md`, `# 題 ${k}\n共通の語`]));
    const { search } = setup(many);
    const found = (await search("共通の語")).item as { matches: unknown[] };
    expect(found).toMatchObject({ truncated: true, unsearched: 2 });
    expect(found.matches).toHaveLength(50);
    expect((await search("0301")).item).toMatchObject({ matches: [{ path: "docs/0301.md", excerpt: null }], truncated: false });
  });

  it("開いている版だけを探し、チームの席の無い人と、App の読めないリポジトリを拒む", async () => {
    const other = { "docs/a.md": "# 別の版の語\n" };
    const { search } = setup(FILES, { branches: { other } });
    expect((await search("別の版の語")).item).toMatchObject({ matches: [] });
    expect((await search("別の版の語", { commit: commitOf("other") })).item).toMatchObject({ matches: [{ path: "docs/a.md" }] });
    expect(await search("A", { commit: "f".repeat(40) })).toMatchObject(refusal(409, "version_not_found"));
    expect(await search("A", {}, human(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
    expect(await setup(FILES, { readable: [] }).search("A")).toMatchObject(refusal(409, "documents_unreadable"));
  });

  it("HTML はフロントに出る文字だけを探す", () => {
    const html = '<!doctype html><style>.api{}</style><SCRIPT>const secret = "<b>";</SCRIPT><!-- memo --><p class="x">設<b>計</b>の &#x8a9e; &amp; 1 < 2</p><p>次</p>';
    expect(searchableOf("html", html)).toBe("設計の 語 & 1 < 2 次");
    // 閉じていない要素があっても終わる
    expect(searchableOf("html", "前<script>隠す")).toBe("前");
    expect(searchableOf("html", "前<p")).toBe("前");
  });

  it("抜粋は、当たった所の前後を短く切る", () => {
    const text = searchableOf("markdown", `${"前".repeat(100)}Target${"後".repeat(100)}`);
    expect(excerptOf(text, foldedOf("ｔＡＲＧＥＴ"))).toEqual({ before: "前".repeat(40), hit: "Target", after: "後".repeat(80) });
  });
});

describe("だれが文書を読めるか（#721）", () => {
  it("チームの席の無い人には、一覧も本文も 404 だけを返し、GitHub を呼ばない", async () => {
    const { list, get, requests } = setup(FILES);
    expect(await list(human(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
    expect(await get("docs/a.md", human(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
    expect(await list(delegation(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
    expect(requests).toEqual([]);
    expect(await list(delegation(MEMBER))).toMatchObject({ ok: true });
  });

  it("自分のチームのプロジェクトからも、登録していないリポジトリは読めない", async () => {
    const { list, requests } = setup(FILES);
    expect(await list(human(OUTSIDER), { project_id: OTHER_PRJ })).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await list(human(MEMBER), { repository: "acme/elsewhere" })).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(requests).toEqual([]);
  });

  it("GitHub App が読めないリポジトリは、一覧も本文も documents_unreadable", async () => {
    const { list, get } = setup(FILES, { readable: [] });
    expect(await list()).toMatchObject(refusal(409, "documents_unreadable"));
    expect(await get("docs/a.md")).toMatchObject(refusal(409, "documents_unreadable"));
    expect(await world().read(human(MEMBER), "documents.list", { project_id: PRJ, repository: "acme/web" })).toMatchObject(refusal(409, "documents_unreadable"));
  });

  it("App を外した後は、控えた本文も返さない（token の控えが切れる 5 分の後）", async () => {
    const { list, get, readable, now } = setup(FILES);
    await list();
    expect(await get("docs/a.md")).toMatchObject({ ok: true });
    readable.clear();
    now.ms += 300_000;
    expect(await get("docs/a.md")).toMatchObject(refusal(409, "documents_unreadable"));
  });

  it("文書の置き場の外・文書でない形式・無いパスを、どれも document_not_found にし、GitHub の中身を返さない", async () => {
    const { get } = setup(FILES);
    for (const path of ["src/index.ts", "docs/image.png", "README.md", "docs/none.md", "docsx/a.md"]) expect([path, await get(path)]).toEqual([path, expect.objectContaining(refusal(409, "document_not_found"))]);
    expect(await get("docs/../README.md")).toMatchObject(refusal(400, "item_invalid"));
    expect(await get("docs/a.md", human(MEMBER), { commit: "abcdef0" })).toMatchObject(refusal(400, "item_invalid"));
  });

  it("GitHub の呼び出しの上限は、権限の不足と分けて 503 github_rate_limited にする", async () => {
    const { list, limit } = setup(FILES);
    limit();
    expect(await list()).toMatchObject(refusal(503, "github_rate_limited"));
  });
});

describe("文書の本文（#721）", () => {
  it("一覧を開いた後は、同じコミットの本文を GitHub へ問い合わせずに返す。本文もパスもログに出さない", async () => {
    const { list, get, requests, lines } = setup(FILES);
    await list();
    const before = requests.length;
    expect((await get("docs/a.md")).item).toEqual({ project_id: PRJ, repository: "acme/Web", commit: COMMIT, path: "docs/a.md", format: "markdown", text: "# A\n" });
    expect(requests).toHaveLength(before);
    expect(lines.join("\n")).not.toMatch(/docs\/a\.md|# A|example-token/);
  });

  it("GraphQL が途中で切った本文は REST で読み直す", async () => {
    const { get, requests } = setup({ "docs/a.md": "# 長い本文の全体" }, { isTruncated: true });
    expect((await get("docs/a.md")).item).toMatchObject({ text: "# 長い本文の全体" });
    expect(requests.at(-1)!.path).toMatch(/^\/repos\/acme\/Web\/git\/blobs\//);
  });

  it("2 MB を超える本文と、文字でない本文を開かない", async () => {
    const { get } = setup({ "docs/big.md": "a".repeat(2 * 1024 * 1024 + 1), "docs/bin.md": "a\0b" });
    expect(await get("docs/big.md")).toEqual(refusalAtLimit("document_too_large", { now: 2 * 1024 * 1024 + 1, limit: 2 * 1024 * 1024, unit: "bytes", reduce: "shrink" }));
    expect(await get("docs/bin.md")).toMatchObject(refusal(409, "document_not_text"));
  });
});

describe("文書の名前と、本文の控え", () => {
  it("見出しが無ければ null", () => {
    expect(titleOf("markdown", "本文だけ\n#タグ\n")).toBeNull();
    expect(titleOf("html", "<p>本文</p>")).toBeNull();
  });

  it("上限を超えたら、使っていない古いものから消す", () => {
    const cache = createByteCache(40);
    cache.set("a", "123456789");
    cache.set("b", "123456789");
    expect(cache.get("a")).toBe("123456789");
    cache.set("c", "123456789");
    expect([cache.get("a"), cache.get("b"), cache.get("c")]).toEqual(["123456789", undefined, "123456789"]);
    cache.set("d", "x".repeat(40));
    expect([cache.get("d"), cache.get("c")]).toEqual([undefined, "123456789"]);
  });
});
