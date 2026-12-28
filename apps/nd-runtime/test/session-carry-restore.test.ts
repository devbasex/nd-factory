import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex, PassThrough, Readable } from "node:stream";
import { zstdCompressSync } from "node:zlib";
import type { CarryPart, CarryRestored } from "@nd-factory/contracts/session-carry";
import { Encrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { packSessionCarry } from "../src/session-carry.ts";
import { restoreSessionCarry, sessionCarryRestoreCommand } from "../src/session-carry-restore.ts";
import { createLinkWorld, LINK_SIDES, type LinkWorld, type LinkWorldOptions } from "./fixtures/session-links.ts";
import { gitConfigEnv } from "./support.ts";

// 再開用のコピーを、別の PC に見立てた置き場へ戻す処理（docs/nd-factory/session-move.md の「移した先での戻し方」）。
// 本物の git と tar で、元の PC の置き場（from）からまとめ、移す先の PC の置き場（to）へ戻して比べる。GitHub の代わりに、手元の裸のリポジトリから clone する

type Place = { readonly work: string; readonly relay: string };

const FACTS = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-000000000001", machine_id: "mch_01935b4e-7c2a-7d10-8f3e-000000000009", generation: 3, created_at: "2026-12-24T00:00:00.000Z" } as const;
const TALK = "01935b4e-7c2a-4d10-8f3e-000000000001";
const HOME = ".nd/home";
const LOGS = `${HOME}/.claude/projects/-work-web`;

let root: string;
let from: Place;
let to: Place;

function git(cwd: string, ...args: string[]): string {
  const who = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env["PATH"], HOME: root, GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ...who } }).trimEnd();
}

async function put(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const pack = async (ndf?: string): Promise<Record<CarryPart, string>> => {
  const { first, rest } = await packSessionCarry({ facts: FACTS, ...from, out: await mkdtemp(join(root, "out-")), ...(ndf === undefined ? {} : { ndf }) });
  return { first: first.file, rest: rest.file };
};
const restore = async (part: CarryPart, file: string, ndf?: string): Promise<CarryRestored> =>
  await restoreSessionCarry({ request: { part, bytes: (await stat(file)).size, facts: FACTS }, ...to, ...(ndf === undefined ? {} : { ndf }) }, createReadStream(file));

/** 置き場のファイルとリンクの、`/work` からのパス。`.git` の中は除く */
const namesIn = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((one) => !one.isDirectory())
    .map((one) => join(one.parentPath, one.name).slice(folder.length + 1))
    .filter((name) => !name.split("/").includes(".git"))
    .sort();

/** worktree の HEAD・ブランチ・ステージした中身・ファイルごとの違い・作業中の中身 */
async function lookOf(path: string): Promise<unknown> {
  const names = (await namesIn(path)).filter((name) => !name.startsWith(".worktrees/"));
  const files = await Promise.all(names.map(async (name) => [name, await readFile(join(path, name), "base64"), (await stat(join(path, name))).mode & 0o100]));
  return { head: git(path, "rev-parse", "HEAD"), branch: git(path, "branch", "--show-current"), staged: git(path, "write-tree"), status: git(path, "status", "--porcelain"), files };
}

const place = async (at: string): Promise<void> => {
  root = at;
  from = { work: join(root, "from/work"), relay: join(root, "from/relay") };
  to = { work: join(root, "to/work"), relay: join(root, "to/relay") };
  // 戻す処理が打つ git は、GitHub の代わりに手元の裸のリポジトリを読む
  await writeFile(join(root, ".gitconfig"), `[url "${root}/github/"]\n\tinsteadOf = https://github.com/\n`);
};
/** 準備の済んだ置き場。git の子を何度も起こすのは 1 回だけにし、テストごとに写す */
let template: string;
beforeAll(async () => {
  template = await realpath(await mkdtemp(join(tmpdir(), "nd-carry-restore-template-")));
  await place(template);
  await mkdir(join(root, "github/acme"), { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", "github/acme/web.git");
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "main", "seed");
  await put(join(seed, ".gitignore"), ".worktrees/\n.ndf/run/\n.ndf/handoff/\n");
  await put(join(seed, "a.txt"), "one\n");
  await put(join(seed, "b.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "seed");
  git(seed, "push", "-q", "https://github.com/acme/web.git", "main");
  await mkdir(from.work, { recursive: true });
  await mkdir(to.work, { recursive: true });
  git(from.work, "clone", "-q", "https://github.com/acme/web.git", "web");
  await put(join(from.relay, "projects/-work-web", `${TALK}.jsonl`), '{"talk":"now"}\n');
  await put(join(from.work, ".nd/conversation"), `${TALK}\n`);
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  const made = await realpath(await mkdtemp(join(tmpdir(), "nd-carry-restore-")));
  await cp(template, made, { recursive: true });
  await place(made);
  vi.stubEnv("HOME", root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("Git の変更", () => {
  /** push していないコミット・ステージ・未コミット・未追跡・stash・作業場所に出していないブランチ・衝突の途中を作る */
  async function change(): Promise<void> {
    const web = join(from.work, "web");
    await put(join(web, "a.txt"), "older\n");
    git(web, "stash", "push", "-q", "-m", "古い方");
    await put(join(web, "a.txt"), "newer\n");
    await put(join(web, "loose.txt"), "loose\n");
    git(web, "stash", "push", "-q", "-u", "-m", "新しい方");
    git(web, "checkout", "-q", "-b", "parked");
    git(web, "commit", "-q", "--allow-empty", "-m", "parked");
    git(web, "checkout", "-q", "-b", "feature", "main");
    await put(join(web, "c.txt"), "committed\n");
    git(web, "add", ".");
    git(web, "commit", "-qm", "not pushed");
    await put(join(web, "a.txt"), "staged\n");
    git(web, "add", "a.txt");
    await put(join(web, "a.txt"), "working\n");
    await rm(join(web, "b.txt"));
    await writeFile(join(web, "tool"), Buffer.from([0, 1, 2, 255]), { mode: 0o755 });
    git(web, "worktree", "add", "-q", "-b", "run/7", ".worktrees/run/7", "main");
    await put(join(web, ".worktrees/run/7/a.txt"), "mine\n");
    git(join(web, ".worktrees/run/7"), "commit", "-qam", "mine");
    git(web, "worktree", "add", "-q", "--detach", ".worktrees/loose", "main");
    await put(join(web, ".worktrees/loose/new.txt"), "new\n");
  }

  it("push していないコミットとコミットしていない変更が、移した先の worktree に残る。もう一度打っても同じになる", async () => {
    await change();
    const { first } = await pack();
    const web = { from: join(from.work, "web"), to: join(to.work, "web") };
    for (const _time of ["初めて", "もう一度"]) {
      expect(await restore("first", first)).toEqual({ runs: "none", interrupted: [], kept: 0, omitted: [] });
      for (const tree of ["", ".worktrees/run/7", ".worktrees/loose"]) expect(await lookOf(join(web.to, tree))).toEqual(await lookOf(join(web.from, tree)));
      const refs = ["for-each-ref", "--format=%(refname) %(objectname)"];
      expect(git(web.to, ...refs, "refs/heads/feature", "refs/heads/parked", "refs/heads/run", "refs/stash", "refs/nd-carry")).toBe(git(web.from, ...refs, "refs/heads/feature", "refs/heads/parked", "refs/heads/run", "refs/stash"));
      const stashes = ["stash", "list", "--format=%H %gs"];
      expect(git(web.to, ...stashes)).toBe(git(web.from, ...stashes));
    }
    expect(git(web.to, "remote", "get-url", "origin")).toBe(git(web.from, "remote", "get-url", "origin"));
  });

  it("取得してある clone へも戻せる。衝突の途中は作業中の中身だけを戻し、名前を返す", async () => {
    const web = join(from.work, "web");
    git(web, "checkout", "-q", "-b", "other");
    await put(join(web, "a.txt"), "theirs\n");
    git(web, "commit", "-qam", "theirs");
    git(web, "checkout", "-q", "main");
    await put(join(web, "a.txt"), "mine\n");
    git(web, "commit", "-qam", "mine");
    expect(() => git(web, "merge", "-q", "other")).toThrow();
    git(to.work, "clone", "-q", "https://github.com/acme/web.git", "web");
    expect(await restore("first", (await pack()).first)).toMatchObject({ interrupted: ["web"] });
    expect(await readFile(join(to.work, "web/a.txt"), "utf8")).toBe(await readFile(join(web, "a.txt"), "utf8"));
    expect(git(join(to.work, "web"), "status", "--porcelain")).toBe(" M a.txt");
    expect(git(join(to.work, "web"), "rev-parse", "HEAD")).toBe(git(web, "rev-parse", "HEAD"));
  });

  it("同じ場所に別のリポジトリの clone があれば、変えずに断る", async () => {
    git(to.work, "init", "-q", "web");
    git(join(to.work, "web"), "remote", "add", "origin", "https://github.com/acme/api.git");
    await expect(restore("first", (await pack()).first)).rejects.toMatchObject({ code: "git" });
    expect(await namesIn(to.work)).toEqual([]);
  });
});

describe("ファイル", () => {
  it("会話ログ・.ndf/・状態・リンクを元の場所に置き、一時の置き場を残さない。会話ログは会話ログの置き場に置く", async () => {
    await put(join(from.relay, "projects/-work-web/old.jsonl"), "{}\n");
    await put(join(from.relay, "images/inp_1/0.png"), "png");
    await put(join(from.work, "web/.ndf/handoff/organizer.md"), "続き\n");
    await symlink("organizer.md", join(from.work, "web/.ndf/handoff/latest.md"));
    await put(join(from.work, HOME, ".local/state/ndf/ask/q1/question.json"), "{}\n");
    await put(join(from.work, "draft/plan.md"), "plan\n");
    // コンテナの中では、ホームの会話ログの置き場は、作業場所の外（nd-relay）へのリンクである
    await mkdir(join(to.relay, "projects"), { recursive: true });
    await mkdir(join(to.work, HOME, ".claude"), { recursive: true });
    await symlink(join(to.relay, "projects"), join(to.work, HOME, ".claude/projects"));
    const parts = await pack();

    await restore("first", parts.first);
    const early = [".nd/carried.json", ".nd/carry-deps", ".nd/carry-rest", ".nd/conversation", `${HOME}/.claude/projects`, `${HOME}/.local/state/ndf/ask/q1/question.json`, "web/.gitignore", "web/.ndf/handoff/latest.md", "web/.ndf/handoff/organizer.md", "web/a.txt", "web/b.txt"];
    expect(await namesIn(to.work)).toEqual(early);
    expect(await namesIn(to.relay)).toEqual([`projects/-work-web/${TALK}.jsonl`]);
    expect(await readFile(join(to.work, LOGS, `${TALK}.jsonl`), "utf8")).toBe('{"talk":"now"}\n');
    expect(await readlink(join(to.work, "web/.ndf/handoff/latest.md"))).toBe("organizer.md");

    await restore("rest", parts.rest);
    // 後の分を置いたら、会話への案内の「入れている途中」を外す
    expect(await namesIn(to.work)).toEqual([...early.filter((name) => name !== ".nd/carry-rest"), "draft/plan.md"].sort());
    expect(await namesIn(to.relay)).toEqual(["images/inp_1/0.png", `projects/-work-web/${TALK}.jsonl`, "projects/-work-web/old.jsonl"].sort());
  });

  it("後の分は、会話が動いてから作られたファイルを上書きせず、置かなかった数を返す", async () => {
    await put(join(from.work, "draft/plan.md"), "前\n");
    await put(join(from.work, "draft/same.md"), "同じ\n");
    await put(join(to.work, "draft/plan.md"), "今\n");
    await put(join(to.work, "draft/same.md"), "同じ\n");
    expect(await restore("rest", (await pack()).rest)).toMatchObject({ kept: 1 });
    expect(await readFile(join(to.work, "draft/plan.md"), "utf8")).toBe("今\n");
  });
});

describe("途中の ndf run", () => {
  // 書き出しの口は作り物の記録を書き、読み戻しの口は、打った所のリポジトリへ置く
  const EXPORTS = `#!/bin/sh\n[ "$1 $2" = "supervisor --export" ] && printf 'run 7 at check' > "$3"\n`;
  const IMPORTS = `#!/bin/sh\n[ "$1 $2" = "supervisor --import" ] && mkdir -p .ndf/run && cp "$3" .ndf/run/dbos.sqlite\n`;
  const command = async (name: string, body: string): Promise<string> => {
    await writeFile(join(root, name), body, { mode: 0o755 });
    return join(root, name);
  };

  it("読み戻した記録から続く", async () => {
    await put(join(from.work, "web/.ndf/run/dbos.sqlite"), "whole-database");
    const { first } = await pack(await command("exports", EXPORTS));
    expect(await restore("first", first, await command("imports", IMPORTS))).toMatchObject({ runs: "continue" });
    expect(await readFile(join(to.work, "web/.ndf/run/dbos.sqlite"), "utf8")).toBe("run 7 at check");
  });

  it.each([
    ["断られた", "#!/bin/sh\nexit 1\n"],
    ["起動できない", null],
  ])("読み戻しが%sら、ほかの中身は戻したまま、始め直しが要ると返す", async (_name, body) => {
    await put(join(from.work, "web/.ndf/run/dbos.sqlite"), "whole-database");
    await put(join(from.work, ".nd/runs-to-continue"), '{"name":"#7","updated_at":"2026-12-23T00:00:00+00:00"}\n');
    await put(join(from.work, ".nd/runs-stopping"), '{"name":"#8"}\n{"name":"#7"}\n{"name":"#7","repo":"/work/web"}\n{"name":"#7","repo":"/work/tools"}\n壊れた行\n');
    const { first } = await pack(await command("exports", EXPORTS));
    expect(await restore("first", first, body === null ? join(root, "missing") : await command("imports", body))).toMatchObject({ runs: "restart" });
    // 続けるはずだった実行を、続けずに「始め直しが要る」と残す
    const marks = (await readFile(join(to.work, ".nd/runs-interrupted"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown);
    // 番号が同じでも、サブリポジトリの実行は別に残す（#2450）
    expect(marks).toEqual([{ name: "#7" }, { name: "#8" }, { name: "#7", repo: "/work/tools" }].map((run) => ({ ...run, updated_at: FACTS.created_at, restart: true, problem: expect.stringContaining("始め直し") })));
    expect(JSON.parse(await readFile(join(to.work, ".nd/carried.json"), "utf8"))).toEqual({ restart: true, runs: ["#7", "#8", "tools#7"], interrupted: [] });
    expect((await namesIn(join(to.work, ".nd"))).filter((name) => name.startsWith("runs-"))).toEqual(["runs-interrupted"]);
    expect(await readFile(join(to.work, "web/a.txt"), "utf8")).toBe("one\n");
  });
});

describe("置かないもの", () => {
  const BODY = "body\n";
  const sha256 = createHash("sha256").update(BODY).digest("hex");
  const file = (path: string, over: object = {}): object => ({ kind: "outside", path, bytes: BODY.length, sha256, executable: false, ...over });

  /** 一覧と中身を手で組んだ後の分。`disguise` は、中身を tar にする前に差し替える */
  async function craft(manifest: object, disguise: (stage: string) => Promise<void> = async () => undefined): Promise<string> {
    const stage = await mkdtemp(join(root, "craft-"));
    const all = { format: 1, part: "rest", ...FACTS, files: [], links: [], omitted: [], ...manifest };
    await put(join(stage, "manifest.json"), JSON.stringify(all));
    for (const index of all.files.keys()) await put(join(stage, "files", String(index)), BODY);
    await disguise(stage);
    const tar = execFileSync("tar", ["--create", "--file=-", "manifest.json", ...all.files.map((_, index) => `files/${index}`)], { cwd: stage });
    await writeFile(join(stage, "part"), zstdCompressSync(tar));
    return join(stage, "part");
  }

  it.each<[string, () => Promise<string>]>([
    ["中身の SHA-256 が一覧と違う", async () => await craft({ files: [file("ok.md"), file("draft.md", { sha256: "0".repeat(64) })] })],
    ["親へ上がるパス", async () => await craft({ files: [file("ok.md"), file("../outside.md")] })],
    ["絶対パス", async () => await craft({ files: [file("ok.md"), file("/outside.md")] })],
    ["/work の外を指すリンク", async () => await craft({ files: [file("ok.md")], links: [{ path: "link", target: "../outside.md" }] })],
    ["別のセッションのコピー", async () => await craft({ files: [file("ok.md")], session_id: "ses_01935b4e-7c2a-7d10-8f3e-000000000002" })],
    ["前の停止のコピー", async () => await craft({ files: [file("ok.md")], generation: 2 })],
    ["知らない版の形", async () => await craft({ files: [file("ok.md")], format: 2 })],
    [
      "中身の代わりのリンク",
      async () =>
        await craft({ files: [file("ok.md"), file("draft.md")] }, async (stage) => {
          await put(join(root, "outside.md"), BODY);
          await rm(join(stage, "files/1"));
          await symlink(join(root, "outside.md"), join(stage, "files/1"));
        }),
    ],
  ])("%sがあれば、何も置かずに断る", async (_name, make) => {
    await expect(restore("rest", await make())).rejects.toMatchObject({ code: "invalid" });
    expect([await namesIn(to.work), await namesIn(dirname(to.work))]).toEqual([[], []]);
  });

  it("置く所の途中か先が外を指すリンクでも、その先へ書かない", async () => {
    await put(join(root, "secret/config"), "keep\n");
    await symlink(join(root, "secret"), join(to.work, "shared"));
    await expect(restore("rest", await craft({ files: [file("shared/config")] }))).rejects.toMatchObject({ code: "invalid" });
    await symlink(join(root, "secret/config"), join(to.work, "config"));
    expect(await restore("rest", await craft({ files: [file("config")] }))).toMatchObject({ kept: 1 });
    expect([await readdir(join(root, "secret")), await readFile(join(root, "secret/config"), "utf8")]).toEqual([["config"], "keep\n"]);
  });

  it("ほかのリンクをたどると外へ出るリンクを残さない", async () => {
    const links = [
      { path: "a/b/up", target: "../../draft" },
      { path: "a/b/out", target: "up/../../" },
    ];
    await expect(restore("rest", await craft({ files: [file("draft/ok.md")], links }))).rejects.toMatchObject({ code: "invalid" });
    expect(await namesIn(to.work)).toEqual(["a/b/up", "draft/ok.md"]);
  });

  it("引き継がなかったものを、置いた後に返す", async () => {
    const omitted = [{ path: "web/.env", bytes: 10, reason: "ignored" }];
    expect(await restore("rest", await craft({ files: [file("ok.md")], omitted }))).toMatchObject({ omitted });
  });

  it("誤りの文に、ファイルの名前を出さない", async () => {
    const error = await restore("rest", await craft({ files: [file("secret-plan.md", { bytes: 1 })] })).catch((one: Error) => one);
    expect(String(error)).not.toContain("secret-plan");
  });
});

describe.each(LINK_SIDES)("暗号文を開く（%s）", (side) => {
  let identity: string;
  let sealed: string;
  /** コンテナの代わりに、同じプロセスで `session-carry-restore` を打つ。打った引数を残す */
  let ran: string[][];
  let world: LinkWorld | undefined;
  const restoring: LinkWorldOptions["exec"] = async (args) => {
    ran.push([...args]);
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    void sessionCarryRestoreCommand(args.at(-1)!, { work: to.work, relayRoot: to.relay }, stdin, (line) => void stdout.write(`${line}\n`)).finally(() => stdout.end());
    return { stream: Duplex.from({ readable: stdout, writable: stdin }), kill: () => undefined };
  };
  const open = async (over: { identity?: string } = {}, exec = restoring): Promise<CarryRestored> => {
    world = await createLinkWorld(side, [FACTS.session_id], { exec });
    return await world.carries.open({ part: "first", file: sealed, identity, facts: FACTS, signal: AbortSignal.timeout(30_000), ...over });
  };
  afterEach(async () => {
    await world?.close();
    world = undefined;
  });

  /** 復号の区切り（64 KB）を 2 つ以上またぐ大きさの中身 */
  const LARGE = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * i * 31 + (i >> 7) * 17) % 251));
  /** 鍵を作って包んだコピーは、どのテストでも同じなので 1 回だけ作る */
  let made: { readonly identity: string; readonly body: Uint8Array } | undefined;
  const seal = async (): Promise<NonNullable<typeof made>> => {
    const identity = await generateHybridIdentity();
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(identity));
    await put(join(from.work, "web/new.bin"), LARGE);
    await put(join(from.relay, "projects/-work-web", `${TALK}.jsonl`), Array.from({ length: 20_000 }, (_, i) => createHash("sha256").update(String(i)).digest("base64")).join("\n"));
    return { identity, body: await encrypter.encrypt(new Uint8Array(await readFile((await pack()).first))) };
  };

  beforeEach(async () => {
    ran = [];
    made ??= await seal();
    identity = made.identity;
    sealed = join(root, "first.age");
    await writeFile(sealed, made.body);
  });

  it("この PC の受け取りキーで開いて戻す。秘密鍵をコンテナへ渡さない", async () => {
    expect(await open()).toEqual({ runs: "none", interrupted: [], kept: 0, omitted: [] });
    expect((await readFile(join(to.work, "web/new.bin"))).equals(LARGE)).toBe(true);
    expect(ran).toHaveLength(1);
    expect(ran.flat().join(" ")).not.toContain(identity);
  });

  it.each<[string, (body: Buffer) => Buffer]>([
    ["頭", (body) => Buffer.concat([Buffer.from("x"), body.subarray(1)])],
    ["途中の 1 バイト", (body) => body.fill(body[body.length >> 1]! ^ 1, body.length >> 1, (body.length >> 1) + 1)],
    ["終わりの 1 バイト", (body) => body.fill(body.at(-1)! ^ 1, body.length - 1)],
    ["終わりを切ったもの", (body) => body.subarray(0, -70_000)],
  ])("改ざんした暗号文（%s）は、コンテナへ流さず、何も置かない", async (_name, tamper) => {
    await writeFile(sealed, tamper(await readFile(sealed)));
    await expect(open()).rejects.toMatchObject({ code: "invalid" });
    expect([ran, await namesIn(to.work)]).toEqual([[], []]);
  });

  it("ほかの PC の受け取りキーでは開けない", async () => {
    await expect(open({ identity: await generateHybridIdentity() })).rejects.toMatchObject({ code: "invalid" });
    expect(ran).toEqual([]);
  });

  it("コンテナの中の断りを、理由の種類で伝える。答えずに終わったら失敗にする", async () => {
    git(to.work, "init", "-q", "web");
    await expect(open()).rejects.toMatchObject({ code: "git" });
    await world?.close();
    const silent = async () => ({ stream: Duplex.from({ readable: Readable.from([]), writable: new PassThrough().resume() }), kill: () => undefined });
    await expect(open({}, silent)).rejects.toMatchObject({ code: "failed" });
  });
});
