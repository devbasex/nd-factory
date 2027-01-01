import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitConfigEnv } from "./support.ts";

// 相談の材料の写し（session.sh の consult-material・consult-materials・consult-notes。docs/nd-factory/detail/work-repository.md の「材料を足す」）を、
// 本物の git で打つ。GitHub の代わりに手元の bare のリポジトリと、Issue の検索に答える偽の gh を使う。値はどれも作り物である

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/web";
const PRJ = "prj_01890a5d-ac96-774b-bcce-000000000001";
const PRJ2 = "prj_01890a5d-ac96-774b-bcce-000000000002";
type Ran = { code: number; out: string };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-materials-"));
  for (const dir of ["bin", "home", "work/.nd", "work/notes", "exchange", "tmp"]) await mkdir(join(root, dir), { recursive: true });
  // 偽の gh。呼ばれた引数を 1 行ずつ残し、Issue の検索には issues の数だけの Issue を、ページに分けて返す
  await writeFile(
    join(root, "bin", "gh"),
    `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
open(${JSON.stringify(join(root, "gh.log"))}, "a").write(json.dumps(args) + "\\n")
fields = {}
for k, a in enumerate(args):
    if args[k - 1] == "-f":
        key, value = a.split("=", 1)
        fields[key] = value
counts = json.load(open(${JSON.stringify(join(root, "issues.json"))}))
state = "open" if "is:open" in fields["q"] else "closed"
total = counts[state]
size, page = int(fields["per_page"]), int(fields["page"])
start = (page - 1) * size
items = [{"number": n + (0 if state == "open" else 10000), "title": "作業 %d" % n, "state": state, "labels": [{"name": "bug"}], "body": "本文 %d" % n, "closed_at": None if state == "open" else "2026-12-10T00:00:00Z"} for n in range(start + 1, min(start + size, total) + 1)]
print(json.dumps({"total_count": total, "items": items}))
`,
    { mode: 0o755 },
  );
  await issues(3, 1);
  await sh("git init -q --bare -b main origin.git");
  await upstream({ "docs/plan.md": "# 計画\n", "docs/notes/a.md": "# A\n", "docs/image.png": "x", "src/main.ts": "x", ".ndf/mvv.md": "# MVV\n" });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const issues = async (open: number, closed: number) => await writeFile(join(root, "issues.json"), JSON.stringify({ open, closed }));
const run = async (args: readonly string[], more: Record<string, string>, input?: string): Promise<Ran> =>
  await new Promise((resolve) => {
    const child = execFile("bash", args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, TMPDIR: join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` }), ...more } }, (error, stdout, stderr) =>
      resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` }),
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
  });
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
async function sh(command: string): Promise<string> {
  const { code, out } = await run(["--norc", "-euc", command], { HOME: join(root, "tmp"), ...IDENT });
  if (code !== 0) throw new Error(out);
  return out.trim();
}
/** GitHub の側に、ファイルを置いたコミットを足す */
async function upstream(files: Readonly<Record<string, string>>): Promise<void> {
  await sh("rm -rf other && git clone -q origin.git other 2> /dev/null && cd other && git checkout -q -B main");
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, "other", path, ".."), { recursive: true });
    await writeFile(join(root, "other", path), body);
  }
  await sh("cd other && git add -A && git commit -qm files && git push -q origin main");
}

// ログインのある側は作業場所を見ず、作業場所の側はログインを持たない（一時のコンテナの違いを、環境変数で表す）
const material = async (project: string, primary = "yes", ...places: string[]) => await run([SCRIPT, "consult-material", project, REPO, primary, "", "2026-11-19", ...(places.length === 0 ? ["docs"] : places)], { HOME: join(root, "home"), ND_WORK: join(root, "no-work"), ND_EXCHANGE: join(root, "exchange") });
const replace = async (...projects: string[]) => await run([SCRIPT, "consult-materials", ...projects], { HOME: join(root, "tmp"), ND_WORK: join(root, "work"), ND_EXCHANGE: join(root, "exchange") });
const notes = async (projects: readonly object[]) => await run([SCRIPT, "consult-notes"], { HOME: join(root, "tmp"), ND_WORK: join(root, "work") }, JSON.stringify({ read_at: "2026-12-19T03:04:05.000Z", projects }));
const progress = { items: [], runs: [] };
const copied = (path: string) => readFile(join(root, "work/.nd/materials", path), "utf8");
const ghCalls = async (): Promise<string[][]> =>
  (await readFile(join(root, "gh.log"), "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);

describe("相談の材料の写し", () => {
  it("主のリポジトリの Issue・文書・MVV を写し、いつ読んだかと件数を案内に書く", async () => {
    expect(await material(PRJ)).toEqual({ code: 0, out: "" });
    expect(await replace(PRJ)).toEqual({ code: 0, out: "" });
    expect(await notes([{ project_id: PRJ, name: "acme-web", repositories: [REPO], progress, unread: [] }])).toEqual({ code: 0, out: "" });
    const issues = JSON.parse(await copied(`${PRJ}/${REPO}/issues.json`)) as { issues: { number: number; title: string; state: string; labels: string[]; body: string }[]; omitted: number };
    expect(issues.omitted).toBe(0);
    expect(issues.issues.map((i) => [i.number, i.state])).toEqual([
      [1, "open"],
      [2, "open"],
      [3, "open"],
      [10001, "closed"],
    ]);
    expect(issues.issues[0]).toEqual({ number: 1, title: "作業 1", state: "open", labels: ["bug"], body: "本文 1", closed_at: null });
    // 文書の置き場の文書だけを写し、ほかのファイルは写さない
    expect(await copied(`${PRJ}/${REPO}/docs/docs/plan.md`)).toBe("# 計画\n");
    expect(await copied(`${PRJ}/${REPO}/docs/docs/notes/a.md`)).toBe("# A\n");
    await expect(copied(`${PRJ}/${REPO}/docs/docs/image.png`)).rejects.toThrow();
    await expect(copied(`${PRJ}/${REPO}/docs/src/main.ts`)).rejects.toThrow();
    expect(await copied(`${PRJ}/${REPO}/mvv.md`)).toBe("# MVV\n");
    expect(await copied(`${PRJ}/progress.json`)).toContain('"runs"');
    expect(await copied("README.md")).toContain("2026-12-19T03:04:05.000Z に読んだ写しである");
    expect(await copied(`${PRJ}/README.md`)).toContain("Issue 4 件（開いているものと、30 日以内に閉じたもの。入れなかった Issue 0 件）");
    // 閉じた Issue は、渡した日から後に閉じたものだけを聞く
    expect((await ghCalls()).map((args) => args.find((a) => a.startsWith("q=")))).toEqual([`q=repo:${REPO} is:issue is:open`, `q=repo:${REPO} is:issue is:closed closed:>=2026-11-19`]);
  });

  it("Issue は 200 件までで、入れなかった件数を残す", async () => {
    await issues(180, 50);
    expect((await material(PRJ)).code).toBe(0);
    await replace(PRJ);
    await notes([{ project_id: PRJ, name: "acme-web", repositories: [REPO], progress, unread: [] }]);
    const found = JSON.parse(await copied(`${PRJ}/${REPO}/issues.json`)) as { issues: { state: string }[]; omitted: number };
    expect(found.issues).toHaveLength(200);
    expect(found.issues.filter((i) => i.state === "closed")).toHaveLength(20);
    expect(found.omitted).toBe(30);
    expect(await copied(`${PRJ}/README.md`)).toContain("入れなかった Issue 30 件");
  });

  it("開いている Issue だけで 200 件を超えても、入れなかった件数に数える", async () => {
    await issues(250, 7);
    expect((await material(PRJ)).code).toBe(0);
    const found = JSON.parse(await readFile(join(root, "exchange/materials", PRJ, REPO, "issues.json"), "utf8")) as { issues: unknown[]; omitted: number };
    expect([found.issues.length, found.omitted]).toEqual([200, 57]);
  });

  it("主でないリポジトリからは、文書だけを写す", async () => {
    expect((await material(PRJ, "no")).code).toBe(0);
    expect(await readdir(join(root, "exchange/materials", PRJ, REPO))).toEqual(expect.arrayContaining(["docs", "facts.json"]));
    expect(await readdir(join(root, "exchange/materials", PRJ, REPO))).not.toEqual(expect.arrayContaining(["issues.json"]));
    expect(await ghCalls()).toEqual([]);
  });

  it("GitHub には読む呼び出しだけをし、何も書かない", async () => {
    const before = await sh("git -C origin.git for-each-ref");
    await material(PRJ);
    for (const args of await ghCalls()) expect(args.slice(0, 3)).toEqual(["api", "-X", "GET"]);
    expect(await sh("git -C origin.git for-each-ref")).toBe(before);
  });

  it("写しは相談の clone の外に置き、commit に入らない", async () => {
    await sh("git -C work/notes init -q -b main");
    await material(PRJ);
    await replace(PRJ);
    expect(await sh("git -C work/notes status --porcelain --untracked-files=all")).toBe("");
    expect(await readdir(join(root, "work/.nd/materials"))).toEqual([PRJ]);
  });

  it("再開で渡されなかったプロジェクト（選ばなくなったか、見えなくなったもの）の写しは消す", async () => {
    await material(PRJ);
    await material(PRJ2);
    await replace(PRJ, PRJ2);
    expect((await readdir(join(root, "work/.nd/materials"))).sort()).toEqual([PRJ, PRJ2]);
    await rm(join(root, "exchange"), { recursive: true });
    await mkdir(join(root, "exchange"));
    await material(PRJ);
    expect(await replace(PRJ)).toEqual({ code: 0, out: "" });
    expect(await readdir(join(root, "work/.nd/materials"))).toEqual([PRJ]);
    // 何も選ばなければ、写しを残さない
    expect(await replace()).toEqual({ code: 0, out: "" });
    expect(await readdir(join(root, "work/.nd/materials"))).toEqual([]);
  });

  it("上限のために入れなかった進みとリポジトリは、残りの数と全部を見る方法を案内に書く（#3687）", async () => {
    await replace(PRJ);
    await notes([{ project_id: PRJ, name: "acme-web", repositories: [REPO], repositories_rest: 4, progress: { ...progress, rest: { items: 7, runs: 2 } }, unread: [] }]);
    const readme = await copied(`${PRJ}/README.md`);
    for (const text of ["計画の項目: 7 件。全部は", "実行: 2 件。全部は", "写しに入れなかったリポジトリ: 4 件。全部は"]) expect(readme).toContain(text);
  });

  it("読めなかったリポジトリは、案内にそう書く", async () => {
    await replace(PRJ);
    await notes([{ project_id: PRJ, name: "acme-web", repositories: [REPO], progress, unread: [REPO] }]);
    expect(await copied(`${PRJ}/README.md`)).toContain(`- ${REPO}: 読めなかった`);
  });
});
