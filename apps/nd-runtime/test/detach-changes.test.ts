import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COUNT_SCRIPT, githubSlug, PACK_FILES_SCRIPT, parseCounted, SAVE_SCRIPT } from "../src/detach-changes.ts";
import { gitConfigEnv } from "./support.ts";

// 切り離すときに、残っている変更を数え、push か書き出しで残す手順（docs/nd-factory/pc-stop.md の「切り離す」）を、本物の Git で打つ。
// GitHub の代わりに、一時の場所の bare のリポジトリを使う

let root: string;
const at = (...names: string[]): string => join(root, ...names);
type Ran = { code: number; out: string; err: string };
const run = (script: string, args: readonly string[], more: Readonly<Record<string, string>> = {}): Promise<Ran> =>
  new Promise((resolve) => {
    execFile("bash", ["-c", script, "bash", ...args], { cwd: root, env: { ...env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv({ "protocol.file.allow": "always" }), ...more } }, (error, out, err) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, out, err }));
  });
/** 切り離しの手順を打つ。コミットの作者は渡さない（手順が自分で持つことも確かめるため） */
const bash = (script: string, ...args: string[]): Promise<Ran> => run(script, args);
/** 下準備のコミットの作者。CI には git の作者の設定が無い */
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
const sh = async (script: string): Promise<string> => {
  const { code, out, err } = await run(`set -e; ${script}`, [], IDENT);
  if (code !== 0) throw new Error(err);
  return out.trim();
};
const count = async () => parseCounted((await bash(COUNT_SCRIPT, at("work"))).out);
const save = (mode: "push" | "export", path = "web"): Promise<Ran> => bash(SAVE_SCRIPT, mode, at("work"), path, "nd-detach/my-mac/2026-12-27-1", at("out"), at("origin.git"));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-detach-"));
  await mkdir(at("work", ".nd"), { recursive: true });
  await sh("git init -q --bare -b main origin.git; git clone -q origin.git seed 2> /dev/null; cd seed; echo one > a.txt; echo '*.log' > .gitignore; git add -A; git commit -q -m first; git push -q origin main; cd ..; git clone -q origin.git work/web");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 未コミット 2・未 push のコミット 1・stash 1・別の作業ツリーの未コミット 1 */
const leaveWork = (): Promise<string> =>
  sh("cd work/web; echo stashed > a.txt; git stash -q; git switch -q -c topic; echo two > b.txt; git add b.txt; git commit -q -m second; echo changed > a.txt; echo new > 'new file.txt'; echo x > debug.log; git worktree add -q -b other ../web-other main; echo other > ../web-other/other.txt");

/** よけてある前の作業場所を 2 つ。1 つめは、元の絶対パスを指していて Git としては読めない作業ツリーを含む */
const leaveEarlier = (): Promise<string> =>
  sh("mkdir -p work/.nd/earlier/20261201T000000Z/.nd work/.nd/earlier/20261202T000000Z; cd work/.nd/earlier; git clone -q ../../../origin.git 20261201T000000Z/web; echo KEY=1 > 20261201T000000Z/web/.env; mkdir 20261201T000000Z/web-other; echo 'gitdir: /nowhere' > 20261201T000000Z/web-other/.git; echo draft > 20261201T000000Z/web-other/draft.txt; echo memo > 20261202T000000Z/memo.txt");

describe("残っている変更を数える", () => {
  it("push 済みのリポジトリは数えない", async () => {
    expect(await count()).toEqual([]);
  });

  it("未コミット・未 push・stash を、別の作業ツリーの分も入れて 1 つのリポジトリとして数える", async () => {
    await leaveWork();
    expect(await count()).toEqual([expect.objectContaining({ kind: "repo", path: "web", changes: 3, commits: 1, stashes: 1, unknown: false })]);
  });

  it("数が同じでも、中身が変われば見分ける。変わらなければ同じ値になる", async () => {
    await leaveWork();
    const before = await count();
    expect(await count()).toEqual(before);
    await writeFile(at("work", "web", "a.txt"), "changed again\n");
    expect((await count())?.[0]).toMatchObject({ changes: 3 });
    expect((await count())?.[0]?.digest).not.toBe(before?.[0]?.digest);
  });

  it("リポジトリの外に置いたファイルと、壊れたリポジトリも落とさない", async () => {
    await writeFile(at("work", "memo.txt"), "memo");
    await mkdir(at("work", "broken"));
    await writeFile(at("work", "broken", ".git"), "gitdir: /nowhere\n");
    expect(await count()).toEqual([expect.objectContaining({ kind: "repo", path: "broken", unknown: true }), expect.objectContaining({ kind: "files", changes: 1 })]);
  });

  it("サブモジュールの中の変更を、別の 1 件として数える", async () => {
    await sh(`cd work/web; git submodule add -q '${at("origin.git")}' sub 2> /dev/null; git commit -q -m sub; git push -q origin main; echo dirty > sub/a.txt`);
    expect(await count()).toEqual([expect.objectContaining({ path: "web/sub", changes: 1 })]);
  });

  it("よけてある前の作業場所を、時刻ごとに 1 件として、.gitignore で除くファイルも入れて数える", async () => {
    await leaveEarlier();
    await mkdir(at("work", ".nd", "earlier", "20261203T000000Z", ".nd"), { recursive: true });
    const before = await count();
    expect(before).toEqual([
      expect.objectContaining({ kind: "earlier", path: ".nd/earlier/20261201T000000Z", slug: null, unknown: false }),
      expect.objectContaining({ kind: "earlier", path: ".nd/earlier/20261202T000000Z", changes: 1 }),
    ]);
    expect(await count()).toEqual(before);
    await writeFile(at("work", ".nd", "earlier", "20261201T000000Z", "web", ".env"), "KEY=changed\n");
    const after = await count();
    expect(after?.[0]?.changes).toBe(before?.[0]?.changes);
    expect(after?.[0]?.digest).not.toBe(before?.[0]?.digest);
    expect(after?.[1]).toEqual(before?.[1]);
  });

  it("途中で切れた出力は、数えられなかったとみなす", () => {
    expect(parseCounted("repo\0web\0")).toBeNull();
  });
});

describe("push する", () => {
  it("未コミット・未 push・stash のすべてを新しいブランチだけに入れ、元のブランチと作業場所を変えない", async () => {
    await leaveWork();
    const [before, main] = [await count(), await sh("git -C origin.git rev-parse main")];
    const { code, out, err } = await save("push");
    expect([code, err]).toEqual([0, ""]);
    const branches = out.trim().split("\n");
    expect(await sh("git -C origin.git for-each-ref --format='%(refname:short)'")).toBe([...["main"], ...branches].join("\n"));
    expect(await sh("git -C origin.git rev-parse main")).toBe(main);
    expect(await count()).toEqual(before);

    const contents = await Promise.all(branches.map(async (b) => await sh(`cd origin.git; for f in $(git ls-tree -r --name-only -z '${b}' | tr ' \\0' '?\\n'); do git show "${b}:$(echo "$f" | tr '?' ' ')"; done`)));
    const all = contents.join("\n");
    for (const text of ["changed", "new", "two", "other", "stashed"]) expect(all).toContain(text);
    expect(await sh(`git -C origin.git ls-tree -r --name-only '${branches[0]}'`)).not.toContain("debug.log");
  });

  it("同じ名前のブランチがもうあれば、書き換えずに失敗する", async () => {
    await leaveWork();
    await sh("git -C origin.git branch nd-detach/my-mac/2026-12-27-1-1 main");
    expect((await save("push")).code).not.toBe(0);
    expect(await sh("git -C origin.git rev-parse nd-detach/my-mac/2026-12-27-1-1")).toBe(await sh("git -C origin.git rev-parse main"));
  });

  it("残すものが無ければ、何も push せずに失敗する", async () => {
    await sh("cd work/web; git switch -q -c topic");
    const before = await sh("git -C origin.git for-each-ref");
    expect((await save("push")).code).not.toBe(0);
    expect(await sh("git -C origin.git for-each-ref")).toBe(before);
  });

  it("リポジトリの設定とフィルターが指すコマンドを動かさない", async () => {
    await leaveWork();
    await sh(`cd work/web; echo '*.txt filter=evil' > .git/info/attributes; echo '*.txt filter=evil' > .gitattributes; git config filter.evil.clean 'touch ${at("ran")}; cat'; git config core.sshCommand 'touch ${at("ran")}'; printf '#!/bin/sh\\ntouch ${at("ran")}\\n' > .git/hooks/pre-push; chmod +x .git/hooks/pre-push; rm -f ${at("ran")}`);
    expect((await save("push")).code).toBe(0);
    expect(await readdir(root)).not.toContain("ran");
  });
});

describe("PC に書き出す", () => {
  it("すべてのブランチ・stash・未コミットの変更を、リモートが無くても bundle とパッチから戻せる", async () => {
    await leaveWork();
    const { code, out } = await save("export");
    expect(code).toBe(0);
    expect((await readdir(at("out"))).sort()).toEqual(["repository.bundle", "uncommitted-1.patch", "uncommitted-2.patch"]);
    expect(out).toContain(await sh("sha256sum out/repository.bundle | cut -d' ' -f1"));
    await sh("rm -rf origin.git; git clone -q -b topic out/repository.bundle restored; cd restored; git apply ../out/uncommitted-1.patch");
    expect(await readFile(at("restored", "a.txt"), "utf8")).toBe("changed\n");
    expect(await readFile(at("restored", "new file.txt"), "utf8")).toBe("new\n");
    expect(await sh("cd restored; for b in $(git for-each-ref --format='%(refname)' refs/remotes/origin/nd-detach); do git show $b:a.txt; done")).toContain("stashed");
  });

  it("コミットが 1 つも無いリポジトリの、書きかけのファイルも残す", async () => {
    await sh("git init -q work/fresh; echo draft > work/fresh/draft.txt");
    expect((await save("export", "fresh")).code).toBe(0);
    await sh("git clone -q -b nd-detach/my-mac/2026-12-27-1-1 out/repository.bundle restored");
    expect(await readFile(at("restored", "draft.txt"), "utf8")).toBe("draft\n");
  });

  it("履歴が途中までの clone でも、リモートの clone の中で戻せる", async () => {
    await sh(`cd seed; echo next > a.txt; git commit -q -am next; git push -q origin main; cd ..; git clone -q --depth 1 'file://${at("origin.git")}' work/thin; cd work/thin; echo thin > thin.txt; git add -A; git commit -q -m thin`);
    expect((await save("export", "thin")).code).toBe(0);
    await sh("cd seed; git pull -q ../out/repository.bundle main");
    expect(await readFile(at("seed", "thin.txt"), "utf8")).toBe("thin\n");
  });

  it("リポジトリの外に置いたファイルを tar にする", async () => {
    await writeFile(at("work", "memo ' 1.txt"), "memo");
    expect((await bash(PACK_FILES_SCRIPT, at("work"), at("out"))).code).toBe(0);
    expect(await sh(`tar -xOf out/files.tar "./memo ' 1.txt"`)).toBe("memo");
    expect(await sh("tar -tf out/files.tar")).not.toContain("web");
  });

  it("よけてある前の作業場所は、選んだ時刻の分だけを、隠しファイルと Git の中身も入れて tar にする", async () => {
    await leaveEarlier();
    const { code, out } = await bash(PACK_FILES_SCRIPT, at("work"), at("out"), ".nd/earlier/20261201T000000Z");
    expect([code, out]).toEqual([0, expect.stringContaining("  files.tar")]);
    await sh("mkdir restored; tar -xf out/files.tar -C restored; diff -r restored/20261201T000000Z work/.nd/earlier/20261201T000000Z");
    expect(await readdir(at("restored"))).toEqual(["20261201T000000Z"]);
  });
});

describe("origin から GitHub のリポジトリを読む", () => {
  it.each([
    ["https://github.com/acme/web.git", "acme/web"],
    ["https://x-access-token:secret@github.com/acme/web", "acme/web"],
    ["git@github.com:acme/web.js.git", "acme/web.js"],
    ["https://github.com.example.com/acme/web.git", null],
    ["https://gitlab.example.com/acme/web.git", null],
    ["", null],
  ])("%s", (url, slug) => {
    expect(githubSlug(url)).toBe(slug);
  });
});
