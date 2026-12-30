import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { CARRY_LIMITS, type CarryManifest, carryManifest, carryRef } from "@nd-factory/contracts/session-carry";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CarryLimits, type CarryPackOptions, carryReply, packSessionCarry, sessionCarryCommand } from "../src/session-carry.ts";
import { gitConfigEnv } from "./support.ts";

// 停止したセッションの作業場所を、再開用のコピーの中身にまとめる処理（docs/nd-factory/session-move.md の「運ぶもの」「上限」）。
// 本物の git と tar で作り、できたコピーを、GitHub に見立てたリポジトリの新しい clone に戻して中身を比べる

type First = Extract<CarryManifest, { part: "first" }>;
type Part<M> = { readonly manifest: M; readonly names: readonly string[]; read(path: string): Promise<string>; file(path: string): string; readonly raw: string };

const FACTS = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-000000000001", machine_id: "mch_01935b4e-7c2a-7d10-8f3e-000000000009", generation: 3, created_at: "2026-12-24T00:00:00.000Z" } as const;
const TALK = "01935b4e-7c2a-4d10-8f3e-000000000001";
const HOME = ".nd/home";
const MB = 1024 * 1024;

let root: string;
let work: string;
let relay: string;

function git(cwd: string, ...args: string[]): string {
  const who = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env["PATH"], HOME: root, GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ...who } }).trim();
}

async function put(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** 置き場のすべてのファイルの中身の要約値 */
async function contentsOf(folder: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const one of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (one.isFile()) found[join(one.parentPath, one.name)] = createHash("sha256").update(await readFile(join(one.parentPath, one.name))).digest("hex");
  }
  return found;
}

const packs = async (over: Partial<CarryPackOptions> = {}): Promise<{ out: string; packed: Awaited<ReturnType<typeof packSessionCarry>> }> => {
  const out = await mkdtemp(join(root, "out-"));
  return { out, packed: await packSessionCarry({ facts: FACTS, work, relay, out, ...over }) };
};
const limited = (over: Partial<CarryLimits>): { limits: CarryLimits } => ({ limits: { ...CARRY_LIMITS, ...over } });

/** 分を開き、一覧と中身が合うことを確かめる */
async function open<M extends CarryManifest>(file: string): Promise<Part<M>> {
  const at = await mkdtemp(join(root, "open-"));
  const tar = zstdDecompressSync(await readFile(file));
  await writeFile(join(at, "part.tar"), tar);
  const names = execFileSync("tar", ["-tf", "part.tar"], { cwd: at, encoding: "utf8" }).trim().split("\n");
  execFileSync("tar", ["-xf", "part.tar"], { cwd: at });
  const manifest = carryManifest.parse(JSON.parse(await readFile(join(at, "manifest.json"), "utf8"))) as M;
  expect(names).toEqual(["manifest.json", ...manifest.files.map((_, i) => `files/${i}`)]);
  for (const [i, { bytes, sha256 }] of manifest.files.entries()) {
    const body = await readFile(join(at, "files", String(i)));
    expect([body.length, createHash("sha256").update(body).digest("hex")]).toEqual([bytes, sha256]);
  }
  const place = (path: string): string => join(at, "files", String(manifest.files.findIndex((one) => one.path === path)));
  return { manifest, names, file: place, read: async (path) => await readFile(place(path), "utf8"), raw: tar.toString("latin1") };
}
const reasons = (manifest: CarryManifest): Record<string, string> => Object.fromEntries(manifest.omitted.map(({ path, reason }) => [path, reason]));
const pathsOf = (manifest: CarryManifest): string[] => manifest.files.map(({ path }) => path);

/** 準備の済んだ置き場。git の子を何度も起こすのは 1 回だけにし、テストごとに写す */
let template: string;
beforeAll(async () => {
  template = root = await realpath(await mkdtemp(join(tmpdir(), "nd-carry-template-")));
  work = join(root, "work");
  relay = join(root, "relay");
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "seed");
  const seed = join(root, "seed");
  git(seed, "checkout", "-q", "-B", "main");
  await put(join(seed, ".gitignore"), ".env\nnode_modules/\n.worktrees/\n.ndf/run/\n.ndf/tmp/\n.ndf/handoff/\n");
  await put(join(seed, "a.txt"), "one\n");
  await put(join(seed, "b.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "seed");
  git(seed, "push", "-q", "origin", "main");
  await mkdir(work, { recursive: true });
  git(work, "clone", "-q", join(root, "origin.git"), "web");
  git(join(work, "web"), "remote", "set-url", "origin", "https://github.com/acme/web.git");
  await put(join(relay, "projects/-work-web", `${TALK}.jsonl`), '{"talk":"now"}\n');
  await put(join(work, ".nd/conversation"), `${TALK}\n`);
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-carry-")));
  await cp(template, root, { recursive: true });
  work = join(root, "work");
  relay = join(root, "relay");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Git の変更", () => {
  it("ステージ・未コミット・未追跡・stash・未 push・衝突の途中が束から戻り、元のリポジトリは変わらない", async () => {
    const web = join(work, "web");
    // stash（追跡していないファイルも含む）
    await put(join(web, "a.txt"), "stashed\n");
    git(web, "stash", "push", "-q", "-m", "取っておく");
    // push していないコミットと、作業場所に出していないブランチ
    git(web, "checkout", "-q", "-b", "parked");
    await put(join(web, "parked.txt"), "parked\n");
    git(web, "add", ".");
    git(web, "commit", "-qm", "parked");
    git(web, "checkout", "-q", "main");
    // 同じファイルの、ステージした中身と作業中の中身と、追跡していないファイル（実行の権限とバイナリ）
    await put(join(web, "a.txt"), "staged\n");
    git(web, "add", "a.txt");
    await put(join(web, "a.txt"), "working\n");
    await rm(join(web, "b.txt"));
    const binary = randomBytes(300);
    await writeFile(join(web, "tool"), binary, { mode: 0o755 });
    // 衝突の途中の worktree
    git(web, "worktree", "add", "-q", "-b", "run/7", ".worktrees/run/7", "main");
    const tree = join(web, ".worktrees/run/7");
    await put(join(tree, "a.txt"), "mine\n");
    git(tree, "commit", "-qam", "mine");
    git(web, "branch", "other", "main");
    git(web, "worktree", "add", "-q", ".worktrees/other", "other");
    await put(join(web, ".worktrees/other/a.txt"), "theirs\n");
    git(join(web, ".worktrees/other"), "commit", "-qam", "theirs");
    expect(() => git(tree, "merge", "-q", "other")).toThrow();

    const before = await contentsOf(work);
    const { packed } = await packs();
    expect(await contentsOf(work)).toEqual(before);

    const first = await open<First>(packed.first.file);
    const [repository] = first.manifest.repositories;
    expect(repository).toMatchObject({ directory: "web", repository: "acme/web", base: git(web, "rev-parse", "main"), bundle: ".nd/carry/0.bundle" });
    expect(repository!.branches.map(({ name }) => name).sort()).toEqual(["other", "parked", "run/7"]);

    // 新しい clone に戻す
    git(root, "clone", "-q", "origin.git", "fresh");
    const fresh = join(root, "fresh");
    git(fresh, "fetch", "-q", first.file(repository!.bundle!), "refs/nd-carry/*:refs/nd-carry/*");
    const show = (commit: string, path: string): string => git(fresh, "show", `${commit}:${path}`);
    const of = (path: string) => repository!.worktrees.find((one) => one.path === path)!;

    const main = of("web");
    expect(main).toMatchObject({ branch: "main", head: git(web, "rev-parse", "HEAD"), interrupted: false });
    expect([show(main.index, "a.txt"), show(main.index, "b.txt"), show(main.work, "a.txt")]).toEqual(["staged", "one", "working"]);
    expect(git(fresh, "ls-tree", "--name-only", main.index).split("\n")).toEqual([".gitignore", "a.txt", "b.txt"]);
    expect(git(fresh, "ls-tree", "--name-only", main.work).split("\n")).toEqual([".gitignore", "a.txt", "tool"]);
    const blob = createHash("sha1").update(`blob ${binary.length}\0`).update(binary).digest("hex");
    expect(git(fresh, "ls-tree", main.work, "tool")).toBe(`100755 blob ${blob}\ttool`);

    const conflicted = of("web/.worktrees/run/7");
    expect(conflicted).toMatchObject({ branch: "run/7", head: git(tree, "rev-parse", "HEAD"), index: git(tree, "rev-parse", "HEAD"), interrupted: true });
    expect(show(conflicted.work, "a.txt")).toContain("<<<<<<<");

    const parked = repository!.branches.find(({ name }) => name === "parked")!;
    expect(show(parked.commit, "parked.txt")).toBe("parked");
    expect(repository!.stashes).toMatchObject([{ message: "On main: 取っておく" }]);
    expect(show(repository!.stashes[0]!.commit, "a.txt")).toBe("stashed");
    expect(git(fresh, "for-each-ref", "--format=%(refname)", "refs/nd-carry")).toContain(carryRef(conflicted.work));
  });

  it("変更が無ければ束を作らず、push 済みのコミットを運ばない", async () => {
    const { packed } = await packs();
    const { manifest } = await open<First>(packed.first.file);
    const head = git(join(work, "web"), "rev-parse", "HEAD");
    expect(manifest.repositories).toEqual([{ directory: "web", repository: "acme/web", base: head, bundle: null, worktrees: [{ path: "web", branch: "main", head, index: head, work: head, interrupted: false }], branches: [], stashes: [] }]);
    expect(manifest.files.filter(({ kind }) => kind === "git_bundle")).toEqual([]);
  });

  it("中にある別のリポジトリと、.gitignore に当たらない worktree を束に混ぜない", async () => {
    const web = join(work, "web");
    git(web, "worktree", "add", "-q", "-b", "side", "side", "main");
    git(web, "init", "-q", "inner");
    await put(join(web, "new.txt"), "new\n");
    const { packed } = await packs();
    const { manifest, file } = await open<First>(packed.first.file);
    git(root, "clone", "-q", "origin.git", "fresh");
    git(join(root, "fresh"), "fetch", "-q", file(".nd/carry/0.bundle"), "refs/nd-carry/*:refs/nd-carry/*");
    const [main] = manifest.repositories[0]!.worktrees;
    expect(git(join(root, "fresh"), "diff", "--name-only", main!.head, main!.work)).toBe("new.txt");
    expect(manifest.repositories[0]!.worktrees.map(({ path }) => path)).toEqual(["web", "web/side"]);
  });

  it("リポジトリの設定が指すコマンドを動かさない", async () => {
    const web = join(work, "web");
    const mark = join(root, "ran");
    git(web, "config", "filter.spy.clean", `touch ${mark}; cat`);
    git(web, "config", "filter.spy.required", "true");
    git(web, "config", "core.fsmonitor", `touch ${mark}`);
    await put(join(web, ".gitattributes"), "*.txt filter=spy\n");
    await put(join(web, "new.txt"), "new\n");
    await packs();
    expect(await readdir(root)).not.toContain("ran");
  });

  it("土台が分からないリポジトリがあれば、変更を落とさずに断り、何も残さない", async () => {
    git(join(work, "web"), "remote", "set-head", "origin", "--delete");
    const out = await mkdtemp(join(root, "out-"));
    await expect(packSessionCarry({ facts: FACTS, work, relay, out })).rejects.toMatchObject({ code: "git" });
    expect(await readdir(out)).toEqual([]);
  });
});

describe("運ぶもの", () => {
  it("続ける会話・.ndf/・状態を最初の分に、ほかの会話ログ・画像・外のファイルを後の分に分ける", async () => {
    const butler = "01935b4e-7c2a-4d10-8f3e-000000000002";
    await put(join(work, HOME, ".local/state/ndf/relay/wrappers/butler/wrapper.json"), JSON.stringify({ session_id: butler }));
    await put(join(relay, "projects/-work-web", `${butler}.jsonl`), "{}\n");
    await put(join(relay, "projects/-work-web", TALK, "subagents/agent-1.jsonl"), "{}\n");
    await put(join(relay, "images/inp_1/0.png"), "png");
    await put(join(work, "web/.ndf/handoff/organizer.md"), "続き\n");
    await put(join(work, "web/.ndf/run/queue-run-1.json"), "{}\n");
    await put(join(work, "web/.ndf/tmp/x"), "x");
    await symlink("organizer.md", join(work, "web/.ndf/handoff/latest.md"));
    await symlink("/etc/passwd", join(work, "web/.ndf/handoff/outside.md"));
    await put(join(work, ".nd/planned-plugins"), "");
    await put(join(work, ".nd/awaiting-patrol-docs"), "41\n");
    await put(join(work, HOME, ".local/state/ndf/ask/q1/question.json"), "{}\n");
    await put(join(work, HOME, ".local/state/ndf/test-slots/slot-0.json"), "{}\n");
    await put(join(work, ".nd/triage/ledger.jsonl"), "{}\n");
    await put(join(work, ".nd/queue.log"), "log\n");
    await put(join(work, "draft/plan.md"), "plan\n");
    await put(join(work, "draft/node_modules/x/index.js"), "x\n");
    await put(join(work, HOME, "note.json"), "{}\n");

    const { packed } = await packs();
    const first = await open<First>(packed.first.file);
    const rest = await open(packed.rest.file);
    expect(first.manifest).toMatchObject({ ...FACTS, format: 1, conversations: [{ role: "organizer", conversation_id: TALK }, { role: "butler", conversation_id: butler }] });
    const at = `${HOME}/.claude/projects/-work-web`;
    expect(first.manifest.files.map(({ kind, path }) => `${kind} ${path}`).sort()).toEqual(
      [`conversation ${at}/${TALK}.jsonl`, `conversation ${at}/${butler}.jsonl`, "ndf web/.ndf/handoff/organizer.md", "ndf web/.ndf/run/queue-run-1.json", "state .nd/awaiting-patrol-docs", "state .nd/conversation", "state .nd/planned-plugins", "state .nd/triage/ledger.jsonl", `state ${HOME}/.local/state/ndf/ask/q1/question.json`].sort(),
    );
    expect(await first.read("web/.ndf/handoff/organizer.md")).toBe("続き\n");
    expect(first.manifest.links).toEqual([{ path: "web/.ndf/handoff/latest.md", target: "organizer.md" }]);
    expect(reasons(first.manifest)).toEqual({ "web/.ndf/handoff/outside.md": "unsupported" });
    expect(pathsOf(rest.manifest).sort()).toEqual([".nd/carry/images/inp_1/0.png", `${at}/${TALK}/subagents/agent-1.jsonl`, `${HOME}/note.json`, "draft/plan.md"].sort());
  });

  it("耐久ワークフローの記録は NDF の書き出しの口で絞ったものを運び、書き出せなければ断る", async () => {
    await put(join(work, "web/.ndf/run/dbos.sqlite"), "whole-database");
    const ndf = join(root, "ndf");
    await writeFile(ndf, `#!/bin/sh\n[ "$1 $2 $4" = "supervisor --export --repo" ] && printf 'only %s' "\${5##*/}" > "$3"\n`, { mode: 0o755 });
    const { packed } = await packs({ ndf });
    const first = await open<First>(packed.first.file);
    expect(await first.read(".nd/carry/records.sqlite")).toBe("only web");
    expect(first.raw).not.toContain("whole-database");
    await writeFile(ndf, "#!/bin/sh\nexit 2\n");
    await expect(packs({ ndf })).rejects.toMatchObject({ code: "records" });
  });

  it("シークレットとログインの置き場は、どちらの分にも入らない", async () => {
    const secret = "value-must-not-leave";
    const places = [
      ...[".aws/credentials", ".aws/sso/cache/a.json", ".codex/auth.json", ".config/gh/hosts.yml", ".config/gcloud/adc.json", ".claude.json", ".claude/.credentials.json", ".claude/ndf/accounts/g1/.credentials.json", ".claude/ndf/shared/claude.json", ".local/share/kiro-cli/data.sqlite3", ".docker/config.json", ".bash_history", ".npmrc"].map((path) => join(work, HOME, path)),
      join(work, ".nd/spawn.log"),
      join(work, "web/.env"),
      join(work, "draft/.env"),
      join(work, "draft/server.pem"),
      join(relay, "accounts/g1/.credentials.json"),
      join(relay, "container.json"),
    ];
    for (const path of places) await put(path, `${secret}\n`);
    await put(join(work, "draft/plan.md"), "plan\n");
    const { packed } = await packs();
    const [first, rest] = [await open<First>(packed.first.file), await open(packed.rest.file)];
    expect([first.raw, rest.raw].filter((raw) => raw.includes(secret))).toEqual([]);
    expect(pathsOf(rest.manifest)).toEqual(["draft/plan.md"]);
    // 作り直せない `.env` は、名前と理由を出す
    expect(reasons(first.manifest)).toEqual({ "web/.env": "ignored" });
    expect(reasons(rest.manifest)).toEqual({ "draft/.env": "unsupported", "draft/server.pem": "unsupported" });
  });

  it("GitHub から取り直せないリポジトリは、全体を外して名前を出す", async () => {
    git(work, "init", "-q", "trial/local");
    await put(join(work, "trial/local/a.txt"), "a\n");
    await put(join(work, "trial/readme.md"), "r\n");
    const { packed } = await packs();
    const { manifest } = await open(packed.rest.file);
    expect([pathsOf(manifest), reasons(manifest)]).toEqual([["trial/readme.md"], { "trial/local": "unsupported" }]);
  });
});

describe("読めない記録（#3561）", () => {
  // 権限を外したものを読めるのは root だけなので、root で流すときは飛ばす
  const unreadable = it.skipIf(process.getuid?.() === 0);
  const refusedAt = async (path: string): Promise<void> => {
    await chmod(path, 0o000);
    try {
      await expect(packs()).rejects.toMatchObject({ code: "failed" });
    } finally {
      await chmod(path, 0o755);
    }
  };

  unreadable.each([
    ["会話ログの置き場", () => join(relay, "projects")],
    ["会話ログの、作業場所ごとのフォルダー", () => join(relay, "projects/-work-web")],
    ["ほかの会話ログ", () => join(relay, "projects/-work-web/other.jsonl")],
    ["サブエージェントの会話ログの置き場", () => join(relay, "projects/-work-web", TALK, "subagents")],
    ["nd ランタイムの状態の置き場", () => join(work, ".nd")],
    ["nd ランタイムの状態", () => join(work, ".nd/planned-plugins")],
    ["NDF の状態", () => join(work, HOME, ".local/state/ndf/ask")],
    ["`.ndf/` のファイル", () => join(work, "web/.ndf/handoff/organizer.md")],
    ["ホーム", () => join(work, HOME)],
  ])("%s を読めなければ、漏れたまま成功にせずに断り、何も残さない", async (_name, pathOf) => {
    await put(join(relay, "projects/-work-web/other.jsonl"), "{}\n");
    await put(join(relay, "projects/-work-web", TALK, "subagents/agent-1.jsonl"), "{}\n");
    await put(join(work, ".nd/planned-plugins"), "");
    await put(join(work, HOME, ".local/state/ndf/ask/q1/question.json"), "{}\n");
    await put(join(work, "web/.ndf/handoff/organizer.md"), "続き\n");
    await refusedAt(pathOf());
    for (const name of (await readdir(root)).filter((one) => one.startsWith("out-"))) expect(await readdir(join(root, name))).toEqual([]);
  });

  it("記録のフォルダーが本当に無ければ、無いものとしてまとめる", async () => {
    await rm(relay, { recursive: true });
    await rm(join(work, ".nd"), { recursive: true });
    const { packed } = await packs();
    expect([pathsOf((await open(packed.first.file)).manifest), pathsOf((await open(packed.rest.file)).manifest)]).toEqual([[], []]);
  });

  unreadable("リポジトリの外のファイルを読めなければ、外して名前を出す", async () => {
    await put(join(work, "draft/plan.md"), "plan\n");
    await put(join(work, "listed/plan.md"), "plan\n");
    await chmod(join(work, "draft/plan.md"), 0o000);
    // 名前は読めるが、中へ入れないフォルダー
    await chmod(join(work, "listed"), 0o400);
    const { packed } = await packs().finally(() => chmod(join(work, "listed"), 0o755));
    expect(reasons((await open(packed.rest.file)).manifest)).toEqual({ "draft/plan.md": "unsupported", "listed/plan.md": "unsupported" });
  });
});

describe("上限", () => {
  const talkLog = async (name: string, size: number, day: number): Promise<string> => {
    const path = join(relay, "projects/-work-web", name);
    await put(path, randomBytes(size));
    await utimes(path, new Date(Date.UTC(2026, 0, day)), new Date(Date.UTC(2026, 0, day)));
    return `${HOME}/.claude/projects/-work-web/${name}`;
  };

  it("1 ファイルの上限は圧縮した後の大きさで見て、超えたものの名前と理由を出す", async () => {
    await put(join(work, "draft/random.bin"), randomBytes(200_000));
    await put(join(work, "draft/zeros.bin"), Buffer.alloc(200_000));
    await put(join(work, "web/huge.bin"), randomBytes(200_000));
    const { packed } = await packs(limited({ fileBytes: 100_000 }));
    const [first, rest] = [await open<First>(packed.first.file), await open(packed.rest.file)];
    expect([pathsOf(rest.manifest), rest.manifest.omitted]).toEqual([["draft/zeros.bin"], [{ path: "draft/random.bin", bytes: 200_000, reason: "file_limit" }]]);
    expect(first.manifest.omitted).toEqual([{ path: "web/huge.bin", bytes: 200_000, reason: "file_limit" }]);
    expect(packed).toMatchObject({ first: { omitted: first.manifest.omitted }, rest: { omitted: rest.manifest.omitted } });
  });

  it("後の分は、古い会話ログから外し、足りなければ外のファイルを外す", async () => {
    const old = await talkLog("old.jsonl", 100_000, 1);
    const recent = await talkLog("recent.jsonl", 100_000, 2);
    await put(join(work, "draft/plan.bin"), randomBytes(100_000));
    const run = async (rest: number) => await open((await packs(limited({ partBytes: { first: MB, rest } }))).packed.rest.file);
    const some = await run(250_000);
    expect([pathsOf(some.manifest), reasons(some.manifest)]).toEqual([[recent, "draft/plan.bin"], { [old]: "part_limit" }]);
    const none = await run(50_000);
    expect([pathsOf(none.manifest), reasons(none.manifest)]).toEqual([[], { [old]: "part_limit", [recent]: "part_limit", "draft/plan.bin": "part_limit" }]);
  });

  // 外すたびに本物の git で束を作り直す。混んだ機械で既定の 5 秒を超えないよう、1 件では 1 回だけまとめ、大きいファイルは「大きい」と数える下限にし、上限を明示する
  describe("最初の分", { timeout: 30_000 }, () => {
    beforeEach(async () => {
      await put(join(work, "web/big.bin"), randomBytes(MB));
      await put(join(work, "web/.ndf/run/1.out"), randomBytes(300_000));
    });
    const run = async (first: number): Promise<Part<First>> => await open<First>((await packs(limited({ partBytes: { first, rest: MB } }))).packed.first.file);

    it("追跡していない大きいファイルから外し、足りれば .ndf/ の実行ごとのログを残す", async () => {
      const { manifest } = await run(MB);
      expect(reasons(manifest)).toEqual({ "web/big.bin": "part_limit" });
      expect(pathsOf(manifest)).toContain("web/.ndf/run/1.out");
    });

    it("大きいファイルで足りなければ .ndf/ の実行ごとのログも外し、コミットしていない変更は残す", async () => {
      await put(join(work, "web/a.txt"), "working\n");
      await put(join(work, "web/.ndf/handoff/organizer.md"), "続き\n");
      const { manifest, file } = await run(100_000);
      expect(reasons(manifest)).toEqual({ "web/big.bin": "part_limit", "web/.ndf/run/1.out": "part_limit" });
      expect(pathsOf(manifest)).toContain("web/.ndf/handoff/organizer.md");
      const [main] = manifest.repositories[0]!.worktrees;
      git(root, "clone", "-q", "origin.git", "fresh");
      git(join(root, "fresh"), "fetch", "-q", file(".nd/carry/0.bundle"), "refs/nd-carry/*:refs/nd-carry/*");
      expect(git(join(root, "fresh"), "diff", "--name-only", main!.head, main!.work)).toBe("a.txt");
    });
  });

  it("ファイルの数の上限を超えた分を、古い会話ログから外す", async () => {
    const old = await talkLog("old.jsonl", 10, 1);
    const recent = await talkLog("recent.jsonl", 10, 2);
    // 会話・会話の ID・束の場所・2 つの会話ログで 5 つ
    const { packed } = await packs(limited({ files: 4 }));
    const { manifest } = await open(packed.rest.file);
    expect([pathsOf(manifest), reasons(manifest)]).toEqual([[recent], { [old]: "count_limit" }]);
  });

  it.each([
    ["続ける会話", async () => await put(join(relay, "projects/-work-web", `${TALK}.jsonl`), randomBytes(200_000))],
    [
      "push していないコミット",
      async () => {
        await put(join(work, "web/c.bin"), randomBytes(200_000));
        git(join(work, "web"), "add", ".");
        git(join(work, "web"), "commit", "-qm", "big");
      },
    ],
  ])("%s だけで上限を超えたら、コピーを作らない", async (_name, prepare) => {
    await prepare();
    await expect(packs(limited({ fileBytes: 100_000 }))).rejects.toMatchObject({ code: "too_large" });
    await expect(packs(limited({ partBytes: { first: 100_000, rest: MB } }))).rejects.toMatchObject({ code: "too_large" });
  });
});

describe("一時のコンテナの中のコマンド（session-carry）", () => {
  const run = async (): Promise<ReturnType<typeof carryReply.parse>> => {
    const lines: string[] = [];
    expect(await sessionCarryCommand(JSON.stringify(FACTS), { work, relayRoot: relay }, (line) => void lines.push(line))).toBe(0);
    expect(lines).toHaveLength(1);
    return carryReply.parse(JSON.parse(lines[0]!));
  };

  it("2 つの分のファイル・大きさ・外したものだけを 1 行で答える", async () => {
    const reply = await run();
    if ("refused" in reply) throw new Error(reply.refused);
    const { manifest } = await open<First>(reply.first.file);
    expect(manifest).toMatchObject({ ...FACTS, part: "first" });
    expect(reply.first).toMatchObject({ bytes: (await readFile(reply.first.file)).length, omitted: manifest.omitted });
    await rm(dirname(reply.first.file), { recursive: true });
  });

  it("まとめられなければ、理由の種類だけを答える", async () => {
    git(join(work, "web"), "remote", "set-head", "origin", "--delete");
    expect(await run()).toEqual({ refused: "git" });
  });
});
