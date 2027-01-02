import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import type { ProjectDocumentPlace, SharedDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CommandResult, type CommandRunner, createCommandRunner } from "../src/command.ts";
import { ndDocCommand, sharedMockRef } from "../src/shared-documents.ts";
import { fakeIo, gitConfigEnv } from "./support.ts";

// `nd-doc`（docs/nd-factory/shared-documents.md の「出す・直す」）を、本物の git で打つ。GitHub の代わりに手元の bare のリポジトリを使う

const PROJECT = "prj_01890a5d-ac96-774b-bcce-0000000000b1";
const OTHER_PROJECT = "prj_01890a5d-ac96-774b-bcce-0000000000b2";
const PLACE: SharedDocumentPlace = { web_origin: "https://nd.example.com", team_id: "team_01890a5d-ac96-774b-bcce-000000000001", project_id: PROJECT, github_repo: "acme/shared" };
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
const PRIVATE: CommandResult = { code: 0, stdout: "private\n", stderr: "" };

let root: string;
let git: CommandRunner;
let visibility: CommandResult;
/** push の直前に、GitHub の側で起きること */
let beforePush: () => Promise<unknown>;
let pushes: number;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-doc-test-"));
  git = createCommandRunner("git", { PATH: env["PATH"], HOME: root, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", ...IDENT, ...gitConfigEnv({ [`url.file://${root}/origin.git.insteadOf`]: "https://github.com/acme/shared.git" }) });
  visibility = PRIVATE;
  beforePush = async () => undefined;
  pushes = 0;
  await sh("init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  await sh("-C", join(root, "origin.git"), "config", "uploadpack.allowFilter", "true");
  await place(PLACE);
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function sh(...args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
const origin = (...args: string[]) => sh("-C", join(root, "origin.git"), ...args);
const commits = async (): Promise<number> => Number(await origin("rev-list", "--all", "--count"));
const place = (value: SharedDocumentPlace | readonly ProjectDocumentPlace[]) => writeFile(join(root, "place.json"), JSON.stringify(value));
const file = async (name: string, content: string | Uint8Array): Promise<string> => {
  await writeFile(join(root, name), content);
  return join(root, name);
};
/** `home` は会話のコンテナ。別の Claude アカウントの会話は、別のコンテナで表す */
const ndDoc = async (args: readonly string[], home = "home-a") => {
  const { io, out, err } = fakeIo({ home: join(root, home) });
  const watched: CommandRunner = async (argv, opts) => {
    if (argv.includes("push")) {
      pushes += 1;
      await beforePush();
    }
    return await git(argv, opts);
  };
  const code = await ndDocCommand(args, io, { placeFile: join(root, "place.json"), cwd: root, git: watched, gh: async () => visibility });
  return { code, out, err: err.join("\n") };
};
const published = async (path: string, home?: string): Promise<string> => {
  const { code, out, err } = await ndDoc(["publish", path], home);
  expect([code, err]).toEqual([0, ""]);
  return out[0]!;
};
const idIn = (url: string): string => new URL(url).searchParams.get("doc")!;
const stored = (url: string, name = "index.html") => origin("show", `main:${PROJECT}/${idIn(url)}/${name}`);
/** GitHub の側に、ほかのプロジェクトの文書を 1 つ足す */
const pushOther = async (n: number): Promise<void> => {
  const work = join(root, `other-${n}`);
  await sh("clone", "-q", join(root, "origin.git"), work);
  const dir = join(work, OTHER_PROJECT, `doc_01890a5d-ac96-774b-bcce-00000000000${n}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.md"), "# ほかのプロジェクト\n");
  await sh("-C", work, "add", ".");
  await sh("-C", work, "commit", "-qm", "other");
  await sh("-C", work, "push", "-q", "origin", "HEAD:main");
};

describe("nd-doc publish", () => {
  it("コミットの無い置き場にも出せて、URL を返す。--url を付けると、同じ URL のまま新しい版になる", async () => {
    const report = await file("report.html", "<title>報告</title>1");
    const url = await published(report);
    expect(url).toMatch(new RegExp(`^https://nd\\.example\\.com/p/${PROJECT}/docs\\?doc=doc_[0-9a-f-]{36}$`));
    expect(await stored(url)).toBe("<title>報告</title>1");
    await file("report.html", "<title>報告</title>2");
    expect(await ndDoc(["publish", report, "--url", url])).toEqual({ code: 0, out: [url], err: "" });
    expect(await stored(url)).toBe("<title>報告</title>2");
    expect(await commits()).toBe(2);
  });

  it("別の会話からは、URL で取り出して直せる。形式を替えると、前のファイルは残らない", async () => {
    const url = await published(await file("report.html", "<title>報告</title>1"));
    const got = await ndDoc(["get", url, join(root, "got")], "home-b");
    expect(got).toEqual({ code: 0, out: [join(root, "got", "index.html")], err: "" });
    expect(await readFile(got.out[0]!, "utf8")).toBe("<title>報告</title>1");
    expect((await ndDoc(["publish", await file("report.md", "# 直した\n"), "--url", url], "home-b")).code).toBe(0);
    expect(await origin("ls-tree", "-r", "--name-only", "main")).toBe(`${PROJECT}/${idIn(url)}/index.md`);
  });

  it("持っている版より新しい版があれば document_changed で止まり、上書きしない。取り出し直すと出せる", async () => {
    const url = await published(await file("report.html", "1"));
    await ndDoc(["get", url, join(root, "b")], "home-b");
    expect((await ndDoc(["publish", await file("b.html", "2"), "--url", url], "home-b")).code).toBe(0);
    const mine = await file("mine.html", "3");
    const stopped = await ndDoc(["publish", mine, "--url", url]);
    expect([stopped.code, stopped.out]).toEqual([1, []]);
    expect(stopped.err).toContain("document_changed");
    expect(await stored(url)).toBe("2");
    await ndDoc(["get", url, join(root, "again")]);
    expect((await ndDoc(["publish", mine, "--url", url])).code).toBe(0);
    expect(await stored(url)).toBe("3");
  });

  it("一度も取り出していない会話からは、URL があっても上書きしない", async () => {
    const url = await published(await file("report.html", "1"));
    expect((await ndDoc(["publish", await file("b.html", "2"), "--url", url], "home-b")).err).toContain("document_changed");
    expect(await stored(url)).toBe("1");
  });

  it.each([
    [3, 0, 4],
    [4, 1, 4],
  ])("ほかの文書の push と %i 回ぶつかると、終了コード %i。出し直すのは 3 回まで", async (collisions, code, tried) => {
    const url = await published(await file("report.html", "1"));
    pushes = 0;
    beforePush = async () => {
      if (pushes <= collisions) await pushOther(pushes);
    };
    const result = await ndDoc(["publish", await file("report.html", "2"), "--url", url]);
    expect([result.code, pushes]).toEqual([code, tried]);
    expect(await stored(url)).toBe(code === 0 ? "2" : "1");
    // ほかの文書を消していない
    expect(await origin("ls-tree", "-r", "--name-only", "main", `${OTHER_PROJECT}/`).then((out) => out.split("\n"))).toHaveLength(collisions);
  });

  it("ぶつかったのが同じ文書の新しい版なら、出し直さずに止まる", async () => {
    const url = await published(await file("report.html", "1"));
    await ndDoc(["get", url, join(root, "b")], "home-b");
    pushes = 0;
    beforePush = async () => {
      if (pushes === 1) expect((await ndDoc(["publish", await file("b.html", "2"), "--url", url], "home-b")).code).toBe(0);
    };
    expect((await ndDoc(["publish", await file("mine.html", "3"), "--url", url])).err).toContain("document_changed");
    expect(await stored(url)).toBe("2");
  });

  it("置き場が決まっていなければ、何も出さずに止まり、決めるページの URL を返す", async () => {
    await place({ ...PLACE, github_repo: null });
    const result = await ndDoc(["publish", await file("report.html", "1")]);
    expect([result.code, result.out, pushes]).toEqual([1, [], 0]);
    expect(result.err).toContain("shared_document_place_unset");
    expect(result.err).toContain(`https://nd.example.com/p/${PROJECT}/settings?item=shared-documents`);
  });

  it.each<[string, CommandResult]>([
    ["public", { code: 0, stdout: "public\n", stderr: "" }],
    ["internal", { code: 0, stdout: "internal\n", stderr: "" }],
    ["確かめられない", { code: 1, stdout: "", stderr: "error connecting to api.github.com" }],
    ["空の応答", { code: 0, stdout: "", stderr: "" }],
  ])("I40: 置き場が private と確かめられなければ、新しい文書も、直しも、削除も push しない: %s", async (_name, answer) => {
    const report = await file("report.html", "1");
    const url = await published(report);
    pushes = 0;
    visibility = answer;
    await file("report.html", "2");
    for (const args of [["publish", report], ["publish", report, "--url", url], ["remove", url]]) {
      const result = await ndDoc(args);
      expect(result.code).toBe(1);
      expect(result.err).toContain("repository_not_private");
    }
    expect([pushes, await commits(), await stored(url)]).toEqual([0, 1, "1"]);
  });

  it("I40: ぶつかって出し直す間に private でなくなれば、push しない", async () => {
    const url = await published(await file("report.html", "1"));
    pushes = 0;
    beforePush = async () => {
      await pushOther(1);
      visibility = { ...PRIVATE, stdout: "public\n" };
    };
    expect((await ndDoc(["publish", await file("report.html", "2"), "--url", url])).err).toContain("repository_not_private");
    expect([pushes, await stored(url)]).toEqual([1, "1"]);
  });

  it.each<[string, string, string | Uint8Array, string]>([
    ["秘密の形の文字", "a.md", `# 報告\n\n${"ghp_"}${"x".repeat(36)}\n`, "document_has_secret"],
    ["2 MB を超えるファイル", "a.html", "a".repeat(2 * 1024 * 1024 + 1), "document_too_large"],
    ["HTML と Markdown でない拡張子", "a.png", "a", "document_format_invalid"],
    ["拡張子だけが HTML の、文字でないファイル", "a.html", new Uint8Array([0xff, 0xd8, 0xff]), "document_format_invalid"],
    ["NUL を含むファイル", "a.html", "a\0b", "document_format_invalid"],
  ])("%sは出さない", async (_name, name, content, code) => {
    const result = await ndDoc(["publish", await file(name, content)]);
    expect([result.code, result.out, pushes]).toEqual([1, [], 0]);
    expect(result.err).toContain(code);
    expect(result.err).not.toContain("xxxx");
  });

  it("2 MB ちょうどは出せる", async () => {
    await published(await file("a.html", "a".repeat(2 * 1024 * 1024)));
  });

  it("フロントで動かない外部の読み込みは、止めずに伝える", async () => {
    const result = await ndDoc(["publish", await file("a.html", '<script src="https://cdn.example.com/a.js"></script>')]);
    expect([result.code, result.out.length]).toEqual([0, 1]);
    expect(result.err).toContain("埋め込んで");
  });

  it.each(["iframe", "frame", "object", "embed", "base"])("フロントが取り除く %s は、置き換え方を添えて伝え、公開は止めない（#4072）", async (name) => {
    const result = await ndDoc(["publish", await file("a.html", `<h1>場面</h1><${name.toUpperCase()} id="scene">`)]);
    expect([result.code, result.out.length]).toEqual([0, 1]);
    expect(result.err).toContain("フロントで取り除かれます");
    expect(result.err).toContain("同じページの中に並べ");
  });

  it.each([
    ["場面を並べただけの HTML", "<section>場面 1</section><section>場面 2</section>"],
    ["名前の似た要素", "<base-card></base-card><object-list></object-list>"],
    ["文字として書いた要素", "<code>&lt;iframe&gt;</code><!-- <iframe> -->"],
    ["スクリプトの中の文字", "<script>const tag = '<iframe>';</script>"],
  ])("%sでは、取り除かれる注意を出さない（#4072）", async (_name, html) => {
    const result = await ndDoc(["publish", await file("a.html", html)]);
    expect([result.code, result.err]).toEqual([0, ""]);
  });

  it("終わった後に、一時の clone を残さない", async () => {
    const before = (await readdir(tmpdir())).filter((name) => name.startsWith("nd-doc-"));
    await published(await file("report.html", "1"));
    expect((await readdir(tmpdir())).filter((name) => name.startsWith("nd-doc-") && !before.includes(name))).toEqual([]);
  });
});

describe("nd-doc get・list・remove", () => {
  it("get は、書きかけのファイルを上書きしない", async () => {
    const url = await published(await file("report.html", "1"));
    await ndDoc(["get", url, join(root, "got")]);
    await writeFile(join(root, "got", "index.html"), "書きかけ");
    expect((await ndDoc(["get", url, join(root, "got")])).err).toContain("file_exists");
    expect(await readFile(join(root, "got", "index.html"), "utf8")).toBe("書きかけ");
  });

  it("list は、このプロジェクトの文書の題・URL・更新の時刻だけを出す。無ければ空", async () => {
    expect(await ndDoc(["list"])).toEqual({ code: 0, out: [], err: "" });
    const html = await published(await file("a.html", "<title>比較</title>"));
    const md = await published(await file("b.md", "# 報告\n"));
    await pushOther(1);
    const { out } = await ndDoc(["list"]);
    expect(out.map((line) => line.split("\t").slice(1)).sort()).toEqual([["報告", md], ["比較", html]].sort());
    for (const line of out) expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z\t/);
  });

  it("remove は 1 つの文書だけを消し、消した文書は直せない", async () => {
    const report = await file("a.html", "1");
    const [url, kept] = [await published(report), await published(await file("b.html", "2"))];
    expect((await ndDoc(["remove", url])).code).toBe(0);
    expect(await origin("ls-tree", "-r", "--name-only", "main")).toBe(`${PROJECT}/${idIn(kept)}/index.html`);
    for (const args of [["remove", url], ["get", url, join(root, "got")], ["publish", report, "--url", url]]) expect((await ndDoc(args)).err).toContain("document_not_found");
  });

  it.each([
    ["ほかのプロジェクト", `https://nd.example.com/p/${OTHER_PROJECT}/docs?doc=doc_01890a5d-ac96-774b-bcce-000000000001`],
    ["ほかのサイト", `https://other.example.com/p/${PROJECT}/docs?doc=doc_01890a5d-ac96-774b-bcce-000000000001`],
    ["文書の ID でない", `https://nd.example.com/p/${PROJECT}/docs?doc=../../x`],
    ["URL でない", "index.html"],
  ])("このプロジェクトの共有文書でない URL を断る: %s", async (_name, url) => {
    for (const args of [["get", url, join(root, "got")], ["remove", url], ["publish", await file("a.html", "1"), "--url", url]]) expect((await ndDoc(args)).err).toContain("document_url_invalid");
    expect(pushes).toBe(0);
  });

  it("置き場のファイルが無ければ、待つよう伝える。形の違う引数は使い方を出す", async () => {
    await rm(join(root, "place.json"));
    expect((await ndDoc(["list"])).err).toContain("shared_document_place_unknown");
    for (const args of [[], ["--project"], ["publish"], ["get", "a"], ["list", "a"], ["remove", "a", "--url", "b"], ["--other"]]) expect((await ndDoc(args)).code).toBe(2);
  });
});

describe("開発コンテナの nd-doc（#863）", () => {
  const WEB: ProjectDocumentPlace = { ...PLACE, repositories: ["acme/Web", "acme/infra"] };
  const API: ProjectDocumentPlace = { ...PLACE, project_id: OTHER_PROJECT, repositories: ["acme/api", "acme/infra"] };
  const originIs = async (url: string) => {
    await sh("init", "-q", root);
    await sh("-C", root, "remote", "add", "origin", url);
  };
  beforeEach(() => place([API, WEB]));

  it.each([
    "https://github.com/acme/web.git",
    "https://github.com/ACME/web",
    "https://x-access-token:secret@github.com/acme/web.git",
    "git@github.com:acme/web.git",
    "ssh://git@github.com/acme/web.git",
    "ssh://git@ssh.github.com:443/acme/web.git",
  ])("今いるリポジトリの origin のプロジェクトに公開し、同じ URL のまま直せる: %s", async (url) => {
    await originIs(url);
    const report = await file("report.html", "1");
    const { code, out } = await ndDoc(["--dev", "publish", report]);
    expect([code, out[0]]).toEqual([0, expect.stringContaining(`/p/${PROJECT}/docs?doc=`)]);
    await file("report.html", "2");
    expect(await ndDoc(["--dev", "publish", report, "--url", out[0]!])).toMatchObject({ code: 0, out });
    expect(await stored(out[0]!)).toBe("2");
  });

  it.each<[string, string | null, string[], string[]]>([
    ["2 つのプロジェクトにあるリポジトリ", "https://github.com/acme/infra.git", [PROJECT, OTHER_PROJECT], []],
    ["どのプロジェクトにも無いリポジトリ", "https://github.com/acme/other.git", [PROJECT, OTHER_PROJECT], []],
    ["GitHub でない origin", "https://token:secret@git.example.com/acme/web.git", [PROJECT, OTHER_PROJECT], ["secret"]],
    ["origin が無い場所", null, [PROJECT, OTHER_PROJECT], []],
  ])("プロジェクトが 1 つに決まらなければ、出さずに止まり --project を求める: %s", async (_name, url, choices, hidden) => {
    if (url !== null) await originIs(url);
    const report = await file("report.html", "1");
    const { code, out, err } = await ndDoc(["--dev", "publish", report]);
    expect([code, out, pushes]).toEqual([1, [], 0]);
    for (const text of ["project_undetermined", "--project", ...choices]) expect(err).toContain(text);
    for (const text of hidden) expect(err).not.toContain(text);
    const chosen = await ndDoc(["--dev", "publish", report, "--project", OTHER_PROJECT]);
    expect([chosen.code, chosen.out[0]]).toEqual([0, expect.stringContaining(`/p/${OTHER_PROJECT}/docs?doc=`)]);
  });

  it("使えるプロジェクトが 1 つだけでも、origin が違えば選ばずに止まる", async () => {
    await place([WEB]);
    await originIs("https://github.com/acme/other.git");
    expect((await ndDoc(["--dev", "publish", await file("report.html", "1")])).err).toContain("project_undetermined");
    expect(pushes).toBe(0);
  });

  it("渡されていないプロジェクトは、--project で指しても使えない。1 つも渡されていなければ、使用するチームの確認を求める", async () => {
    const report = await file("report.html", "1");
    await place([WEB]);
    const other = await ndDoc(["--dev", "publish", report, "--project", OTHER_PROJECT]);
    expect([other.code, other.err]).toEqual([1, expect.stringContaining("project_not_found")]);
    await place([]);
    expect((await ndDoc(["--dev", "list"])).err).toContain("project_unavailable");
    expect(pushes).toBe(0);
  });

  it("セッションのコンテナでは、そのプロジェクトのほかを --project で指すと断る", async () => {
    await place(PLACE);
    expect((await ndDoc(["list", "--project", PROJECT])).code).toBe(0);
    expect((await ndDoc(["list", "--project", OTHER_PROJECT])).err).toContain("project_not_found");
  });
});

describe("取り次ぎの資料のモック（#1698）", () => {
  const id = "doc_01890a5d-ac96-774b-bcce-0000000000d1";
  const url = `https://nd.example.com/p/${PROJECT}/docs?doc=${id}`;
  const mockRef = async (target: string, answer: CommandResult) => await sharedMockRef(target, fakeIo({ home: root }).io, { placeFile: join(root, "place.json"), gh: async () => answer });
  const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });

  it("HTML の共有文書の URL を、プロジェクトと文書の ID にする。GitHub から読めないだけなら受ける", async () => {
    expect(await mockRef(url, ok("index.html\n"))).toEqual({ ref: `${PROJECT}/${id}` });
    expect(await mockRef(url, { code: 1, stdout: "", stderr: "gh: Bad Gateway (HTTP 502)" })).toEqual({ ref: `${PROJECT}/${id}` });
  });

  it("ほかのプロジェクトの URL・無い文書・HTML でない文書は、理由を返す", async () => {
    expect(await mockRef(url.replace(PROJECT, OTHER_PROJECT), ok("index.html\n"))).toEqual({ problem: expect.stringContaining("document_url_invalid") as string });
    expect(await mockRef(url, { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" })).toEqual({ problem: expect.stringContaining("document_not_found") as string });
    expect(await mockRef(url, ok("index.md\n"))).toEqual({ problem: expect.stringContaining("HTML の共有文書ではない") as string });
  });
});
