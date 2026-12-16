import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type GithubApp, type GithubContents, GithubContentsError } from "../../src/modules/projects/github-app.ts";
import { delegation, human, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, TEAM, uuid, world } from "./world.ts";

// 共有文書の読み出し（docs/nd-factory/detail/documents.md の「共有文書」）。振り分け・認可・本物のハンドラーを、偽の表と、履歴を持つ偽の GitHub の上で動かす

const REPO = "acme/Shared";
const SOURCE = "shared_documents";
const doc = (n: number) => `doc_${uuid(0xd00 + n)}`;
const [REPORT, NOTE, REMOVED, THEIRS, MISSING] = [doc(1), doc(2), doc(3), doc(4), doc(9)];
const sha = (text: string) => createHash("sha1").update(text).digest("hex");

type Commit = { oid: string; at: string; files: Record<string, string> };
type Row = Record<string, unknown>;
const file = (project: string, id: string, name = "html") => `${project}/${id}/index.${name}`;

// 日付ごとに変えたファイル。null は消した
const commitsOf = (changes: readonly (readonly [string, Record<string, string | null>])[]): Commit[] => {
  let files: Record<string, string> = {};
  return changes.map(([day, change], k) => {
    files = Object.fromEntries(Object.entries({ ...files, ...change }).filter((entry): entry is [string, string] => entry[1] !== null));
    return { oid: sha(`commit-${k}`), at: `2026-${day}T00:00:00Z`, files };
  });
};

const HISTORY = commitsOf([
  ["08-01", { [file(PRJ, NOTE, "md")]: "# 古いメモ\n\n料金の流れ\n" }],
  ["12-01", { [file(PRJ, REPORT)]: "<title>遅い原因の報告</title><p>初めの版</p>" }],
  ["12-02", { [file(OTHER_PRJ, THEIRS)]: "<title>よそのチームの報告</title><p>料金の秘密</p>" }],
  ["12-03", { [file(PRJ, REMOVED, "md")]: "# 消す文書\n" }],
  ["12-04", { [file(PRJ, REPORT)]: "<title>遅い原因の報告</title><p>直した版</p>" }],
  ["12-05", { [file(PRJ, REMOVED, "md")]: null }],
  ["12-06", { [`${PRJ}/README.md`]: "# 文書でないファイル\n", [`${PRJ}/${MISSING}/notes.md`]: "# 文書でないファイル\n" }],
]);
const [, FIRST, , WITH_REMOVED, SECOND, REMOVAL, HEAD] = HISTORY.map((commit) => commit.oid);

function setup(over: { commits?: Commit[]; visibility?: string; readable?: boolean; placed?: boolean } = {}) {
  const commits = over.commits ?? HISTORY;
  const requests: string[] = [];
  const trees = new Map<string, Record<string, string>>();
  const texts = new Map(commits.flatMap((commit) => Object.values(commit.files).map((text) => [sha(text), text] as const)));
  const under = (commit: Commit | undefined, folder: string) => Object.entries(commit?.files ?? {}).filter(([path]) => path.startsWith(`${folder}/`));
  // フォルダの中身が変わったコミット。新しい順
  const historyOf = (at: number, folder: string) => commits.slice(0, at + 1).flatMap((commit, k) => (JSON.stringify(under(commit, folder)) === JSON.stringify(under(commits[k - 1], folder)) ? [] : [k])).reverse();
  const tree = (commit: Commit, folder: string): Row | null => {
    const inside = under(commit, folder).map(([path, text]) => [path.slice(folder.length + 1), text] as const);
    if (inside.length === 0) return null;
    const oid = sha(JSON.stringify(inside));
    trees.set(oid, Object.fromEntries(inside));
    return { type: "tree", object: { oid } };
  };
  const blob = (text: string | undefined) => (text === undefined ? null : { object: { oid: sha(text), byteSize: Buffer.byteLength(text), isBinary: false, isTruncated: false, text } });
  const node = (k: number, folder: string): Row => ({ oid: commits[k]!.oid, committedDate: commits[k]!.at, folder: tree(commits[k]!, folder) });
  const contents: GithubContents = {
    async query(selection, _params, variables = {}) {
      requests.push(JSON.stringify([selection, variables]));
      const value = (name: string) => String(variables[name]);
      if (selection === "visibility") return { visibility: over.visibility ?? "PRIVATE" };
      if (selection.startsWith("b0:")) return Object.fromEntries([...selection.matchAll(/(b\d+): object\(oid: "([0-9a-f]+)"\)/g)].map(([, name, oid]) => [name, { text: texts.get(oid!), isTruncated: false }]));
      if (selection.startsWith("at:")) {
        const at = commits.findIndex((commit) => selection.includes(commit.oid));
        return { at: Object.fromEntries(Object.keys(variables).map((name) => [name, { nodes: historyOf(at, value(name)).slice(0, 1).map((k) => node(k, value(name))) }])) };
      }
      const at = variables["version"] === undefined ? commits.length - 1 : commits.findIndex((commit) => `${commit.oid}^{commit}` === variables["version"]);
      const commit = commits[at];
      if (commit === undefined) return { head: null };
      const target: Row = {
        oid: commit.oid,
        committedDate: commit.at,
        ...(variables["p0"] === undefined ? {} : { p0: tree(commit, value("p0")) }),
        ...(variables["html"] === undefined ? {} : { html: blob(commit.files[value("html")]), md: blob(commit.files[value("md")]) }),
        ...(variables["folder"] === undefined ? {} : { history: { nodes: historyOf(at, value("folder")).slice(0, Number(/first: (\d+)/.exec(selection)![1])).map((k) => node(k, value("folder"))) } }),
      };
      return { head: variables["version"] === undefined ? { name: "main", target } : target };
    },
    async get(path) {
      requests.push(path);
      return { truncated: false, tree: Object.entries(trees.get(path.split(/[/?]/)[3]!)!).map(([name, text]) => ({ path: name, type: "blob", sha: sha(text), size: Buffer.byteLength(text) })) };
    },
  };
  const github = {
    contents: async (_installation: number, repository: string) => {
      if (over.readable === false || repository !== REPO) throw new GithubContentsError("access");
      return contents;
    },
  } as Partial<GithubApp> as GithubApp;
  const w = world({ github });
  // 2 つのチームのプロジェクトが、同じリポジトリを置き場にする
  if (over.placed !== false) {
    w.project(PRJ, TEAM, { shared_documents: { github_repo: REPO, installation_id: 1001 } });
    w.project(OTHER_PRJ, OTHER_TEAM, { shared_documents: { github_repo: REPO, installation_id: 1001 } });
  }
  const who = human(MEMBER);
  const list = (item: object = {}, as = who) => w.read(as, "documents.list", { project_id: PRJ, repository: SOURCE, ...item });
  const get = (document_id: string, item: object = {}, as = who) => w.read(as, "documents.get", { project_id: PRJ, document_id, ...item });
  const history = (document_id: string, item: object = {}, as = who) => w.read(as, "documents.history", { project_id: PRJ, document_id, ...item });
  const search = (query: string, item: object = {}, as = who) => w.read(as, "documents.search", { project_id: PRJ, repository: SOURCE, commit: HEAD, query, ...item });
  return { list, get, history, search, requests };
}

const titles = (set: Row | undefined) => (set?.["documents"] as Row[]).map((d) => d["title"]);

describe("共有文書を文書の ID で読む（#861）", () => {
  it("最新の版を返し、commit を渡すと前の版を返す。commit は、その文書を最後に直したコミット", async () => {
    const { get } = setup();
    expect((await get(REPORT)).item).toEqual({
      project_id: PRJ,
      repository: REPO,
      commit: SECOND,
      path: file(PRJ, REPORT),
      format: "html",
      text: "<title>遅い原因の報告</title><p>直した版</p>",
      title: "遅い原因の報告",
      updated_at: "2026-12-04T00:00:00.000Z",
    });
    expect((await get(REPORT, { commit: FIRST })).item).toMatchObject({ commit: FIRST, text: expect.stringContaining("初めの版") });
    expect((await get(NOTE)).item).toMatchObject({ format: "markdown", title: "古いメモ" });
  });

  it("消された文書は、無い文書と分けて理由を返し、消す前の版は読める", async () => {
    const { get, history } = setup();
    expect(await get(REMOVED)).toMatchObject(refusal(409, "shared_document_deleted"));
    expect((await get(REMOVED, { commit: WITH_REMOVED })).item).toMatchObject({ title: "消す文書" });
    expect((await history(REMOVED)).item["versions"]).toEqual([
      { commit: REMOVAL, committed_at: "2026-12-05T00:00:00.000Z", deleted: true },
      { commit: WITH_REMOVED, committed_at: "2026-12-03T00:00:00.000Z", deleted: false },
    ]);
    expect(await get(doc(99))).toMatchObject(refusal(409, "document_not_found"));
    expect(await history(doc(99))).toMatchObject(refusal(409, "document_not_found"));
  });

  it("無いコミットは version_not_found、ID とコミットの形が違えば受け付けない", async () => {
    const { get } = setup();
    expect(await get(REPORT, { commit: "f".repeat(40) })).toMatchObject(refusal(409, "version_not_found"));
    expect(await get("../README")).toMatchObject(refusal(400, "item_invalid"));
    expect(await get(REPORT, { commit: "branch:main" })).toMatchObject(refusal(400, "item_invalid"));
  });

  it("版は、新しい順に 20 件まで返す", async () => {
    const commits = commitsOf(Array.from({ length: 25 }, (_, k) => [`11-${String(k + 1).padStart(2, "0")}`, { [file(PRJ, REPORT)]: `<p>${k}</p>` }] as const));
    const versions = (await setup({ commits }).history(REPORT)).item["versions"] as Row[];
    expect(versions).toHaveLength(20);
    expect(versions[0]).toEqual({ commit: commits[24]!.oid, committed_at: "2026-11-25T00:00:00.000Z", deleted: false });
  });
});

describe("共有文書の一覧と検索（#861）", () => {
  it("直したのが新しい順に、題と更新の時刻を返す。文書の形でないファイルは出さない", async () => {
    const { items } = await setup().list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ project_id: PRJ, repository: REPO, commit: HEAD, private: true, truncated: false, untitled: 0 });
    expect((items[0]!["documents"] as Row[]).map((d) => [d["title"], d["path"], d["updated_at"]])).toEqual([
      ["遅い原因の報告", file(PRJ, REPORT), "2026-12-04T00:00:00.000Z"],
      ["古いメモ", file(PRJ, NOTE, "md"), "2026-08-01T00:00:00.000Z"],
    ]);
  });

  it("90 日より前の文書も、検索に出る", async () => {
    expect((await setup().search("料金")).item).toMatchObject({ matches: [{ title: "古いメモ", path: file(PRJ, NOTE, "md") }], unsearched: 0 });
  });

  it("前のコミットの一覧は読め、ブランチと Pull Request の版は読めない", async () => {
    const { list } = setup();
    expect(titles((await list({ ref: `commit:${WITH_REMOVED}` })).items[0])).toEqual(["消す文書", "遅い原因の報告", "古いメモ"]);
    for (const ref of ["branch:main", "tag:v1", "pr:1"]) expect(await list({ ref })).toMatchObject(refusal(409, "version_not_found"));
  });

  it("まだ 1 つもコミットの無い置き場は、空の一覧を返す", async () => {
    const { list, get } = setup({ commits: [] });
    expect(await list()).toMatchObject({ ok: true, items: [] });
    expect(await get(REPORT)).toMatchObject(refusal(409, "document_not_found"));
  });
});

describe("共有文書を読める人（#861）", () => {
  it("チームの席が無い人とその委任には、4 つの操作とも 404 を返し、GitHub を呼ばない", async () => {
    const { list, get, history, search, requests } = setup();
    for (const as of [human(OUTSIDER), delegation(OUTSIDER)]) {
      for (const result of [await list({}, as), await get(REPORT, {}, as), await history(REPORT, {}, as), await search("報告", {}, as)]) expect(result).toMatchObject(refusal(404, "not_found"));
    }
    expect(requests).toEqual([]);
    expect(await get(REPORT, {}, delegation(MEMBER))).toMatchObject({ ok: true });
  });

  it("同じリポジトリを使うほかのプロジェクトの文書は、どの操作でも無い文書と同じで、一覧・検索・件数に出ない（I41）", async () => {
    const { list, get, history, search, requests } = setup();
    for (const as of [human(MEMBER), human(OWNER)]) {
      // 相手の文書があった版を指しても、同じ
      for (const item of [{}, { commit: HEAD }, { commit: HISTORY[2]!.oid }]) expect(await get(THEIRS, item, as)).toEqual(await get(doc(99), item, as));
      expect(await get(THEIRS, {}, as)).toEqual(refusal(409, "document_not_found"));
      expect(await history(THEIRS, {}, as)).toEqual(refusal(409, "document_not_found"));
      for (const item of [{}, { ref: `commit:${HISTORY[2]!.oid}` }]) expect(titles((await list(item, as)).items[0])).not.toContain("よそのチームの報告");
      for (const query of ["よそのチーム", "秘密", THEIRS, OTHER_PRJ]) expect((await search(query, {}, as)).item).toMatchObject({ matches: [], truncated: false, unsearched: 0 });
      expect((await list({}, as)).items[0]!["documents"]).toHaveLength(2);
    }
    // 相手のフォルダは、GitHub にも問い合わせない
    expect(requests.join("\n")).not.toContain(OTHER_PRJ);
    // 相手のチームからは、相手の文書だけが読める
    expect(titles((await list({ project_id: OTHER_PRJ }, human(OUTSIDER))).items[0])).toEqual(["よそのチームの報告"]);
    expect(await get(REPORT, { project_id: OTHER_PRJ }, human(OUTSIDER))).toMatchObject(refusal(409, "document_not_found"));
  });

  it("置き場のリポジトリを名前で指しても、共有文書は読めない", async () => {
    const { list } = setup();
    expect(await list({ repository: REPO })).toMatchObject(refusal(409, "repo_not_in_project"));
  });
});

describe("共有文書の置き場の状態（#861）", () => {
  it.each([["PUBLIC"], ["INTERNAL"]])("GitHub が %s と答えたら、private を偽にして一覧を返す", async (visibility) => {
    expect((await setup({ visibility }).list()).items[0]).toMatchObject({ private: false });
  });

  it("置き場を決めていなければ、4 つの操作とも理由を返す", async () => {
    const { list, get, history, search } = setup({ placed: false });
    for (const result of [await list(), await get(REPORT), await history(REPORT), await search("報告")]) expect(result).toMatchObject(refusal(409, "shared_document_place_unset"));
  });

  it("GitHub App が置き場を読めなければ documents_unreadable", async () => {
    const { list, get } = setup({ readable: false });
    expect(await list()).toMatchObject(refusal(409, "documents_unreadable"));
    expect(await get(REPORT)).toMatchObject(refusal(409, "documents_unreadable"));
  });
});
