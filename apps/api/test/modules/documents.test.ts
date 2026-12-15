import { createHash, generateKeyPairSync } from "node:crypto";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createByteCache } from "../../src/modules/projects/byte-cache.ts";
import { titleOf } from "../../src/modules/projects/document-title.ts";
import { createGithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, id, MEMBER, OTHER_PRJ, OUTSIDER, OWNER, PRJ, refusal, T0, world } from "./world.ts";

// documents.list・documents.get・repositories.update。振り分けと本物のハンドラーと GitHub の読み手を、偽の GitHub の応答の上で動かす

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
const COMMIT = "a".repeat(40);
const oidOf = (text: string) => createHash("sha1").update(text).digest("hex");

type Repo = { branches: Record<string, Record<string, string>>; defaultBranch: string };

// 偽の GitHub。readable に無いリポジトリの token を 422 で拒む（App の導入の範囲の外か、権限の不足）
function setup(files: Record<string, string>, over: { branches?: Repo["branches"]; readable?: string[]; isTruncated?: boolean } = {}) {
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
      const branch = variables["ref"] === undefined ? repo.defaultBranch : variables["ref"].replace("refs/heads/", "");
      if (repo.branches[branch] === undefined) return Response.json({ data: { repository: { head: null } } });
      const places = Object.entries(variables).filter(([name]) => /^p\d+$/.test(name)).map(([name, dir]) => [name, treeOid(branch, dir)] as const);
      const target = { oid: COMMIT, committedDate: "2026-12-01T09:00:00+09:00", tree: { oid: treeOid(branch, "") }, ...Object.fromEntries(places.map(([name, oid]) => [name, oid === null ? null : { object: { oid } }])) };
      return Response.json({ data: { repository: { head: { name: branch, target } } }, ...(places.some(([, oid]) => oid === null) ? { errors: [{ type: "NOT_FOUND", path: ["repository", "head", "target", "p0"] }] } : {}) });
    }
    if (query.includes("file:")) {
      const text = repo.branches["main"]![variables["expression"]!.replace(`${COMMIT}:`, "")];
      return Response.json({ data: { repository: { file: text === undefined ? null : blob(text) } } });
    }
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
  return { w, list, get, requests, lines, now, readable, limit: () => (limited = true) };
}

const FILES = { "docs/b.md": "---\ntitle: x\n---\n```\n# コード\n```\n## `B` の **設計**\n", "docs/a.md": "# A\n", "docs/page.html": "<!doctype html><title>ページ &amp; 表</title>", "docs/image.png": "x", "src/index.ts": "secret", "README.md": "# 根\n" };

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
          documents: [
            { kind: "document", depth: 0, title: "A", path: "docs/a.md", format: "markdown", size: 4, listed: true },
            { kind: "document", depth: 0, title: "B の 設計", path: "docs/b.md", format: "markdown", size: Buffer.byteLength(FILES["docs/b.md"]), listed: true },
            { kind: "document", depth: 0, title: "ページ & 表", path: "docs/page.html", format: "html", size: Buffer.byteLength(FILES["docs/page.html"]), listed: true },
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
    expect(await get("docs/big.md")).toMatchObject(refusal(409, "document_too_large"));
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
