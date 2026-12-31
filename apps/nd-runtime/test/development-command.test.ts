import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { developmentCommand } from "../src/development-command.ts";
import { gitConfigEnv } from "./support.ts";

// 移行の記録を ndf-home へ push してから、リポジトリを作るか今あるものを使う所（issues/3476/design.md の「移行の記録」「途中で止まったとき」）。
// git は本物で、GitHub の代わりに手元の bare のリポジトリを使う

const HOME = "acme-user/ndf-home";
const NAME = "acme-user/sample";
const THEME = "thm_01935b4e-7c2a-7d10-8f3e-00000000a001";
const ENV = { PATH: env["PATH"], HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...gitConfigEnv({ "user.name": "acme", "user.email": "ops@example.com", "init.defaultBranch": "main" }) };

let root: string;
const git = async (dir: string, ...args: string[]): Promise<string> => {
  const { code, stdout, stderr } = await createCommandRunner("git", ENV)(args, { cwd: join(root, dir) });
  if (code !== 0) throw new Error(stderr);
  return stdout;
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-development-test-"));
  await git(".", "init", "-q", "--bare", "origin.git");
  await git(".", "clone", "-q", "origin.git", "home");
  await writeFile(join(root, "home", "README.md"), "# home\n");
  await git("home", "add", "-A");
  await git("home", "commit", "-q", "-m", "first");
  await git("home", "push", "-q", "origin", "HEAD:main");
  await git("home", "checkout", "-q", "-b", "mission/one");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const cmd = async (args: readonly string[], gh: CommandRunner = async () => { throw new Error("gh は使わない"); }) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await developmentCommand(args, { out: (line) => out.push(line), err: (line) => err.push(line), env: ENV }, { gh, home: async () => ({ repository: HOME, dir: join(root, "home") }) });
  return { code, err: err.join("\n"), last: out.length === 0 ? null : (JSON.parse(out.at(-1) ?? "") as Record<string, unknown>) };
};
const start = async (...more: string[]) => String((await cmd(["start", "sample", ...more])).last?.["folder"]);
/** GitHub（bare の main）にある記録 */
const recorded = async (folder: string) => JSON.parse(await git("origin.git", "show", `main:developments/${folder}/record.json`)) as DevelopmentRecord;

type Repo = { id: number; name: string; visibility: string; can_push: boolean; paths: string[] | null };
/** GitHub の代わり。paths が null なら、コミットが無い。create が、作成の 1 回ごとの起き方を決める */
const github = (repos: Repo[] = [], create: (make: () => void) => Promise<string | void> | string | void = (make) => make()) => {
  const writes: string[][] = [];
  const ok = (value: unknown) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
  const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
  const gh: CommandRunner = async (args) => {
    if (args[0] === "repo") {
      writes.push([...args]);
      const refused = await create(() => repos.push({ id: repos.length + 1, name: args[2] ?? "", visibility: args.includes("--private") ? "private" : "public", can_push: true, paths: ["README.md"] }));
      return typeof refused === "string" ? fail(refused) : ok("");
    }
    const put = args.includes("PUT");
    const path = args.find((arg) => arg.startsWith("repos")) ?? "";
    const found = repos.find(({ id, name }) => path === `repositories/${id}` || path === `repos/${name}` || path.startsWith(`repos/${name}/`));
    if (found === undefined) return fail("gh: Not Found (HTTP 404)");
    if (put) {
      writes.push([...args]);
      found.paths = ["README.md"];
      return ok("");
    }
    if (!path.includes("/git/trees/")) return ok(found);
    return found.paths === null ? fail("gh: Git Repository is empty. (HTTP 409)") : ok({ truncated: false, paths: found.paths });
  };
  return { gh, writes, repos };
};
const repo = (over: Partial<Repo> = {}): Repo => ({ id: 7, name: NAME, visibility: "private", can_push: true, paths: ["README.md"], ...over });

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

  it.each([[[]], [["start"]], [["start", "Sample"]], [["start", "../sample"]], [["start", "sample", "--from", "other"]], [["start", "sample", "--theme", "x"]], [["start", "a", "b"]], [["repository"]], [["repository", "a", "b", "c"]], [["other", "a"]]])("形の違う %j は何もしない", async (args) => {
    expect((await cmd(args)).code).toBe(2);
  });
});

describe("development repository", () => {
  it("無ければ private で 1 つだけ作り、もう一度実行しても作らない", async () => {
    const folder = await start();
    const { gh, writes } = github();
    expect((await cmd(["repository", folder], gh)).last).toEqual({ state: "undecided" });
    const ready = { state: "ready", repository: NAME, visibility: "private", contents: "readme_only" };
    expect((await cmd(["repository", folder, NAME], gh)).last).toEqual(ready);
    expect((await cmd(["repository", folder, NAME], gh)).last).toEqual(ready);
    expect(writes).toEqual([["repo", "create", NAME, "--private", "--add-readme"]]);
    expect((await recorded(folder)).repository).toEqual({ name: NAME, id: 1 });
  });

  it("GitHub に作成を頼むときには、名前がもう ndf-home にある", async () => {
    const folder = await start();
    let before: unknown;
    const { gh } = github([], async (make) => {
      before = (await recorded(folder)).repository;
      make();
    });
    await cmd(["repository", folder, NAME], gh);
    expect(before).toEqual({ name: NAME });
  });

  it("記録を push できなければ、GitHub に作成を頼まない", async () => {
    const folder = await start();
    await writeFile(join(root, "origin.git", "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { gh, writes } = github();
    expect(await cmd(["repository", folder, NAME], gh)).toMatchObject({ code: 1, err: expect.stringContaining("push できない") });
    expect(writes).toEqual([]);
  });

  it("作成の応答が無くても、できていれば、続きはそれを使う", async () => {
    const folder = await start();
    const { gh, writes } = github([], (make) => {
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
    const { gh } = github([], (make) => refusal ?? make());
    expect((await cmd(["repository", folder, NAME], gh)).last).toEqual({ state: "not_created", repository: NAME, reason: refusal });
    refusal = null;
    expect((await cmd(["repository", folder, `${NAME}-2`], gh)).last).toMatchObject({ state: "ready", repository: `${NAME}-2` });
  });

  it.each([
    ["README だけ", ["README.md", "LICENSE"], "readme_only"],
    ["コードあり", ["README.md", "src/index.ts"], "code"],
  ])("今あるリポジトリ（%s）は、作らず、書き換えずに使う", async (_, paths, contents) => {
    const folder = await start();
    const { gh, writes } = github([repo({ paths })]);
    expect((await cmd(["repository", folder, NAME], gh)).last).toMatchObject({ state: "ready", contents });
    expect((await recorded(folder)).repository).toEqual({ name: NAME, id: 7 });
    expect(writes).toEqual([]);
  });

  it("コミットの無いリポジトリには、名前だけの README を足す", async () => {
    const folder = await start();
    const { gh, writes } = github([repo({ paths: null })]);
    expect((await cmd(["repository", folder, NAME], gh)).last).toMatchObject({ state: "ready", contents: "readme_only" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain(`content=${Buffer.from("# sample\n").toString("base64")}`);
  });

  it.each([
    ["ndf-home", HOME, repo({ name: HOME })],
    ["書き込めないリポジトリ", NAME, repo({ can_push: false })],
  ])("%s は使わず、記録にも残さない", async (_, name, one) => {
    const folder = await start();
    expect((await cmd(["repository", folder, name], github([one]).gh)).code).toBe(1);
    expect((await recorded(folder)).repository).toBeUndefined();
  });

  it("決まったリポジトリが見えなくなっても、作り直さない。名前が変わっていれば、同じものを使う", async () => {
    const folder = await start();
    const { gh, repos, writes } = github([repo()]);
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
    await writeFile(join(root, "home", ".git", "hooks", "pre-push"), `#!/bin/sh\ncd "${join(root, "other")}" && env -u GIT_DIR git push -q origin HEAD:main 2> /dev/null\nexit 0\n`, { mode: 0o755 });
    expect((await cmd(["repository", folder, NAME], github([repo()]).gh)).last).toMatchObject({ state: "ready" });
    expect((await git("origin.git", "log", "--format=%s", "main")).split("\n")).toContain("other");
    expect((await recorded(folder)).repository).toEqual({ name: NAME, id: 7 });
  });

  it("同じ記録をほかのセッションが先に進めていれば、GitHub に頼まずに止まる", async () => {
    const folder = await start();
    const { gh, writes } = github();
    let raced = false;
    const racing: CommandRunner = async (args, opts) => {
      // 記録を読んだ後、名前を残す前に、ほかのセッションが別のリポジトリに決める
      if (!raced) {
        raced = true;
        await cmd(["repository", folder, "acme-user/chosen"], github([repo({ name: "acme-user/chosen" })]).gh);
      }
      return await gh(args, opts);
    };
    expect(await cmd(["repository", folder, NAME], racing)).toMatchObject({ code: 1, err: expect.stringContaining("先に進めた") });
    expect(writes).toEqual([]);
    expect((await recorded(folder)).repository).toEqual({ name: "acme-user/chosen", id: 7 });
  });
});
