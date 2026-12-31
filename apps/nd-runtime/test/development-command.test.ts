import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createApi, createGithub, createHome, HOME, NAME, PROJECT, repo, TEAM, THEME } from "./development-world.ts";

// 移行の記録を ndf-home へ push してから、リポジトリを作るか今あるものを使う所（issues/3476/design.md の「移行の記録」「途中で止まったとき」）。
// git は本物で、GitHub の代わりに手元の bare のリポジトリを使う

let home: Awaited<ReturnType<typeof createHome>>;
beforeEach(async () => {
  home = await createHome();
});
afterEach(async () => {
  await home.remove();
});
const cmd = async (args: readonly string[], gh?: CommandRunner) => await home.cmd(args, gh === undefined ? {} : { gh });
const start = async (...more: string[]) => await home.start(...more);
const recorded = async (folder: string) => await home.recorded(folder);
const git = async (dir: string, ...args: string[]) => await home.git(dir, ...args);

describe("development start", () => {
  it("記録を ndf-home の main へ push し、作業場所のブランチとファイルは変えない", async () => {
    const { last } = await cmd(["start", "sample", "--theme", THEME]);
    expect(last).toMatchObject({ state: "started", folder: expect.stringMatching(/^\d{4}-\d{2}-\d{2}-sample$/) });
    expect(await recorded(String(last?.["folder"]))).toMatchObject({ theme: THEME, from: "conversation", issues: [] });
    expect(await git("origin.git", "show", "main:README.md")).toBe("# home\n");
    expect(await git("home", "status", "--porcelain", "--branch")).toBe("## mission/one\n");
  });

  it("同じテーマに終わっていない記録があれば、作らずにそれを出す。別のものは --new で作る", async () => {
    const folder = await start("--theme", THEME);
    expect((await cmd(["start", "other", "--theme", THEME])).last).toMatchObject({ state: "unfinished", folder });
    expect((await cmd(["start", "other", "--theme", THEME, "--new"])).last).toMatchObject({ state: "started" });
  });

  it.each([[[]], [["start"]], [["start", "Sample"]], [["start", "../sample"]], [["start", "sample", "--from", "other"]], [["start", "sample", "--theme", "x"]], [["start", "a", "b"]], [["repository"]], [["repository", "a", "b", "c"]], [["other", "a"]], [["next"]], [["next", "a", "b"]], [["next", "a", "--machine", "x"]], [["next", "a", "--project", "x"]]])("形の違う %j は何もしない", async (args) => {
    expect((await cmd(args)).code).toBe(2);
  });
});

describe("development repository", () => {
  it("無ければ private で 1 つだけ作り、もう一度実行しても作らない", async () => {
    const folder = await start();
    const { gh, writes } = createGithub();
    expect((await cmd(["repository", folder], gh)).last).toEqual({ state: "undecided" });
    const ready = { state: "ready", repository: NAME, visibility: "private", contents: "readme_only" };
    expect((await cmd(["repository", folder, NAME], gh)).last).toEqual(ready);
    expect((await cmd(["repository", folder, NAME], gh)).last).toEqual(ready);
    expect(writes.map(({ args }) => args)).toEqual([["repo", "create", NAME, "--private", "--add-readme"]]);
    expect((await recorded(folder)).repository).toEqual({ name: NAME, id: 1 });
  });

  it("GitHub に作成を頼むときには、名前がもう ndf-home にある", async () => {
    const folder = await start();
    let before: unknown;
    const { gh } = createGithub([], async (make) => {
      before = (await recorded(folder)).repository;
      make();
    });
    await cmd(["repository", folder, NAME], gh);
    expect(before).toEqual({ name: NAME });
  });

  it("記録を push できなければ、GitHub に作成を頼まない", async () => {
    const folder = await start();
    await writeFile(join(home.root, "origin.git", "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { gh, writes } = createGithub();
    expect(await cmd(["repository", folder, NAME], gh)).toMatchObject({ code: 1, err: expect.stringContaining("push できない") });
    expect(writes).toEqual([]);
  });

  it("作成の応答が無くても、できていれば、続きはそれを使う", async () => {
    const folder = await start();
    const { gh, writes } = createGithub([], (make) => {
      make();
      throw Object.assign(new Error("gh が時間内に終わりませんでした"), { code: "ETIMEDOUT" });
    });
    expect((await cmd(["repository", folder, NAME], gh)).code).toBe(1);
    expect((await cmd(["repository", folder], gh)).last).toEqual({ state: "pending", repository: NAME });
    expect((await cmd(["repository", folder, NAME], gh)).last).toMatchObject({ state: "ready", repository: NAME });
    expect(writes).toHaveLength(1);
  });

  it("作成を断られたら理由を出し、別の名前で作れる", async () => {
    const folder = await start();
    let refusal: string | null = "GraphQL: Name already exists on this account";
    const { gh } = createGithub([], (make) => refusal ?? make());
    expect((await cmd(["repository", folder, NAME], gh)).last).toEqual({ state: "not_created", repository: NAME, reason: refusal });
    refusal = null;
    expect((await cmd(["repository", folder, `${NAME}-2`], gh)).last).toMatchObject({ state: "ready", repository: `${NAME}-2` });
  });

  it.each([
    ["README だけ", ["README.md", "LICENSE"], "readme_only"],
    ["コードあり", ["README.md", "src/index.ts"], "code"],
  ])("今あるリポジトリ（%s）は、作らず、書き換えずに使う", async (_, paths, contents) => {
    const folder = await start();
    const { gh, writes } = createGithub([repo({ paths })]);
    expect((await cmd(["repository", folder, NAME], gh)).last).toMatchObject({ state: "ready", contents });
    expect((await recorded(folder)).repository).toEqual({ name: NAME, id: 7 });
    expect(writes).toEqual([]);
  });

  it("コミットの無いリポジトリには、名前だけの README を足す", async () => {
    const folder = await start();
    const { gh, writes } = createGithub([repo({ paths: null })]);
    expect((await cmd(["repository", folder, NAME], gh)).last).toMatchObject({ state: "ready", contents: "readme_only" });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.args).toContain(`content=${Buffer.from("# sample\n").toString("base64")}`);
  });

  it.each([
    ["ndf-home", HOME, repo({ name: HOME })],
    ["書き込めないリポジトリ", NAME, repo({ can_push: false })],
  ])("%s は使わず、記録にも残さない", async (_, name, one) => {
    const folder = await start();
    expect((await cmd(["repository", folder, name], createGithub([one]).gh)).code).toBe(1);
    expect((await recorded(folder)).repository).toBeUndefined();
  });

  it.each([
    ["メインのリポジトリ", { shared_document_repository: null, repositories: [NAME] }],
    ["共有文書の置き場", { shared_document_repository: NAME.toUpperCase(), repositories: ["acme-user/other"] }],
  ])("ほかのプロジェクトの%sは、理由を伝えて断り、記録に残さない。別の名前なら続けられる", async (reason, project) => {
    const folder = await start();
    const { gh, writes } = createGithub([repo()]);
    const { doFetch, world } = createApi();
    world.projects.push({ project_id: PROJECT, team_id: TEAM, name: "ほかの製品", ...project });
    expect(await home.cmd(["repository", folder, NAME], { gh, doFetch })).toMatchObject({ code: 1, err: expect.stringContaining(reason) });
    expect((await recorded(folder)).repository).toBeUndefined();
    expect(writes).toEqual([]);
    expect((await home.cmd(["repository", folder, `${NAME}-2`], { gh, doFetch })).last).toMatchObject({ state: "ready", repository: `${NAME}-2` });
  });

  it("決まったリポジトリが見えなくなっても、作り直さない。名前が変わっていれば、同じものを使う", async () => {
    const folder = await start();
    const { gh, repos, writes } = createGithub([repo()]);
    await cmd(["repository", folder, NAME], gh);
    repos[0]!.name = "acme-user/renamed";
    expect((await cmd(["repository", folder, NAME], gh)).last).toMatchObject({ state: "ready", repository: "acme-user/renamed" });
    repos.length = 0;
    expect((await cmd(["repository", folder, NAME], gh)).code).toBe(1);
    expect(writes).toEqual([]);
  });

  it("push の間際にほかの push が入っても、それを消さずに出し直す", async () => {
    const folder = await start();
    await git(".", "clone", "-q", "origin.git", "other");
    await git("other", "commit", "-q", "--allow-empty", "-m", "other");
    // 記録の push の直前に、ほかの clone が先に push する
    await writeFile(join(home.root, "home", ".git", "hooks", "pre-push"), `#!/bin/sh\ncd "${join(home.root, "other")}" && env -u GIT_DIR git push -q origin HEAD:main 2> /dev/null\nexit 0\n`, { mode: 0o755 });
    expect((await cmd(["repository", folder, NAME], createGithub([repo()]).gh)).last).toMatchObject({ state: "ready" });
    expect((await git("origin.git", "log", "--format=%s", "main")).split("\n")).toContain("other");
    expect((await recorded(folder)).repository).toEqual({ name: NAME, id: 7 });
  });

  it("同じ記録をほかのセッションが先に進めていれば、GitHub に頼まずに止まる", async () => {
    const folder = await start();
    const { gh, writes } = createGithub();
    let raced = false;
    const racing: CommandRunner = async (args, opts) => {
      // 記録を読んだ後、名前を残す前に、ほかのセッションが別のリポジトリに決める
      if (!raced) {
        raced = true;
        await cmd(["repository", folder, "acme-user/chosen"], createGithub([repo({ name: "acme-user/chosen" })]).gh);
      }
      return await gh(args, opts);
    };
    expect(await cmd(["repository", folder, NAME], racing)).toMatchObject({ code: 1, err: expect.stringContaining("先に進めた") });
    expect(writes).toEqual([]);
    expect((await recorded(folder)).repository).toEqual({ name: "acme-user/chosen", id: 7 });
  });
});
