import type * as childProcess from "node:child_process";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { EditorFileEvent } from "@nd-factory/core/editor-files";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { createEditorFiles, type EditorFiles, editorFilesCommand } from "../src/editor-files.ts";

// エディターのファイルの操作の、コンテナの中の側（session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// 本物の git の作業場所を一時の置き場に作り、作業場所の外（リンクの先・.git の中）を断ること、要約値が合うときだけ書くこと、検索と変わった知らせを確かめる

// 本物の子プロセスを起こしたまま、起こした子を見られるようにする
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof childProcess>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

let place: string;
let root: string;
let outside: string;
let files: EditorFiles;
const events: EditorFileEvent[] = [];

beforeEach(async () => {
  place = await mkdtemp(join(tmpdir(), "nd-editor-files-"));
  root = join(place, "demo");
  outside = join(place, "outside");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside-content\n");
  await writeFile(join(root, "src/lib.ts"), "export const needle = 1;\n");
  await writeFile(join(root, "notes.txt"), "a needle line\n");
  await writeFile(join(root, ".env"), "TOKEN=needle-value\n");
  await writeFile(join(root, ".gitignore"), "ignored/\n");
  await mkdir(join(root, "ignored"));
  await writeFile(join(root, "ignored/needle.txt"), "needle\n");
  await symlink(join(outside, "secret.txt"), join(root, "out-link.txt"));
  await symlink(outside, join(root, "out-dir"));
  await symlink("src/lib.ts", join(root, "in-link.ts"));
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "src/lib.ts", ".gitignore"]);
  events.length = 0;
  files = await createEditorFiles(root, { emit: (event) => events.push(event), watchMs: 20 });
});

afterEach(async () => {
  files.close();
  await rm(place, { recursive: true, force: true });
});

describe("一覧と読む", () => {
  it("一覧はフォルダーを先に並べ、.git を出さず、外を指すリンクは outside として出す", async () => {
    const reply = await files.handle({ op: "list", path: "" });
    expect(reply).toMatchObject({ ok: true });
    const entries = "entries" in reply ? reply.entries : [];
    expect(entries.map((one) => one.name)).not.toContain(".git");
    expect(entries.filter((one) => one.kind === "directory").map((one) => one.name)).toEqual(["ignored", "src"]);
    expect(entries).toEqual(expect.arrayContaining([{ name: "out-link.txt", kind: "outside" }, { name: "out-dir", kind: "outside" }, { name: "in-link.ts", kind: "file" }, { name: "notes.txt", kind: "file" }]));
  });

  it("読むと中身と中身の SHA-256 を返す。中を指すリンクは開ける", async () => {
    expect(await files.handle({ op: "read", path: "src/lib.ts" })).toEqual({ ok: true, content: "export const needle = 1;\n", sha256: sha("export const needle = 1;\n") });
    expect(await files.handle({ op: "read", path: "in-link.ts" })).toMatchObject({ ok: true, content: "export const needle = 1;\n" });
  });

  it("10 MB を超えるファイルと、文字でないファイルは開かない", async () => {
    await writeFile(join(root, "big.txt"), Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
    await writeFile(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    expect(await files.handle({ op: "read", path: "big.txt" })).toEqual({ ok: false, error: "too_large" });
    expect(await files.handle({ op: "read", path: "image.bin" })).toEqual({ ok: false, error: "binary" });
  });
});

// 現状固定（#3318）: createEditorFiles を分ける前の答え
describe("一覧の種類と、読み書きの断り方", () => {
  it("リンクは指す先の種類で、壊れたリンクは other で出す", async () => {
    await symlink("src", join(root, "in-dir"));
    await symlink("gone.txt", join(root, "broken.txt"));
    const reply = await files.handle({ op: "list", path: "" });
    expect(reply).toMatchObject({ ok: true, entries: expect.arrayContaining([{ name: "in-dir", kind: "directory" }, { name: "in-link.ts", kind: "file" }, { name: "broken.txt", kind: "other" }]) });
  });

  it("ファイルの一覧とフォルダーを読むのは invalid、無いフォルダーの一覧と無いフォルダーへの保存は not_found、上限を超える保存は too_large で断る", async () => {
    expect(await files.handle({ op: "list", path: "notes.txt" })).toEqual({ ok: false, error: "invalid" });
    expect(await files.handle({ op: "read", path: "src" })).toEqual({ ok: false, error: "invalid" });
    expect(await files.handle({ op: "list", path: "nothing" })).toEqual({ ok: false, error: "not_found" });
    expect(await files.handle({ op: "write", path: "nothing/new.txt", content: "a", base: null })).toEqual({ ok: false, error: "not_found" });
    expect(await files.handle({ op: "write", path: "notes.txt", content: "a".repeat(10 * 1024 * 1024 + 1), base: sha("a needle line\n") })).toEqual({ ok: false, error: "too_large" });
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("a needle line\n");
  });

  it("git が落ちた検索は failed で断り、中身の検索の当たりなし（終了コード 1）は空の一覧で返す", async () => {
    const exits = async (code: number): Promise<EditorFiles> => createEditorFiles(root, { emit: () => undefined, git: async () => ({ code, stdout: "", stderr: "" }) });
    const broken = await exits(128);
    expect(await broken.handle({ op: "find", query: "a" })).toEqual({ ok: false, error: "failed" });
    expect(await broken.handle({ op: "grep", query: "a" })).toEqual({ ok: false, error: "failed" });
    expect(await (await exits(1)).handle({ op: "grep", query: "a" })).toEqual({ ok: true, matches: [] });
  });
});

describe("作業場所の外を断る", () => {
  it("外を指すリンク・外のフォルダーへのリンクの下・.git の中は、読まない", async () => {
    for (const path of ["out-link.txt", "out-dir/secret.txt", ".git/config"]) expect(await files.handle({ op: "read", path }), path).toEqual({ ok: false, error: "outside" });
    expect(await files.handle({ op: "list", path: "out-dir" })).toEqual({ ok: false, error: "outside" });
  });

  it("外を指すリンクへは書かず、外のファイルは変わらない", async () => {
    expect(await files.handle({ op: "write", path: "out-link.txt", content: "overwritten", base: sha("outside-content\n") })).toEqual({ ok: false, error: "outside" });
    expect(await files.handle({ op: "write", path: "out-dir/new.txt", content: "x", base: null })).toEqual({ ok: false, error: "outside" });
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-content\n");
  });

  it("壊れたリンクは開かない", async () => {
    await symlink(join(place, "missing"), join(root, "broken"));
    expect(await files.handle({ op: "read", path: "broken" })).toMatchObject({ ok: false });
    expect(await files.handle({ op: "write", path: "broken", content: "x", base: null })).toEqual({ ok: false, error: "outside" });
  });
});

describe("保存は中身の要約値が合うときだけ書く", () => {
  it("読んだときの要約値が今の中身と合えば書き、新しい要約値を返す", async () => {
    const reply = await files.handle({ op: "write", path: "notes.txt", content: "edited\n", base: sha("a needle line\n") });
    expect(reply).toEqual({ ok: true, sha256: sha("edited\n") });
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("edited\n");
  });

  it("読んだ後に大きさの同じ中身へ書き換えられていたら、書かずに今の要約値を返す", async () => {
    await writeFile(join(root, "notes.txt"), "A NEEDLE LINE\n");
    expect(await files.handle({ op: "write", path: "notes.txt", content: "mine\n", base: sha("a needle line\n") })).toEqual({ ok: false, error: "conflict", sha256: sha("A NEEDLE LINE\n") });
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("A NEEDLE LINE\n");
  });

  it("新しいファイル（要約値 null）は、無いときだけ作る", async () => {
    expect(await files.handle({ op: "write", path: "src/new.ts", content: "new\n", base: null })).toEqual({ ok: true, sha256: sha("new\n") });
    expect(await files.handle({ op: "write", path: "src/new.ts", content: "again\n", base: null })).toEqual({ ok: false, error: "conflict", sha256: sha("new\n") });
  });
});

describe("検索", () => {
  it("名前の検索は、git が追うファイルと .gitignore に当たらない新しいファイルから探す", async () => {
    expect(await files.handle({ op: "find", query: "LIB" })).toEqual({ ok: true, paths: ["src/lib.ts"] });
    const all = await files.handle({ op: "find", query: "." });
    expect("paths" in all ? all.paths : []).not.toContain("ignored/needle.txt");
  });

  it("中身の検索は .gitignore に従い、秘密を含みうるファイルを結果に出さない", async () => {
    const reply = await files.handle({ op: "grep", query: "needle" });
    expect(reply).toMatchObject({ ok: true });
    const matches = "matches" in reply ? reply.matches : [];
    expect(matches.map((one) => one.path).sort()).toEqual(["notes.txt", "src/lib.ts"]);
    expect(matches.find((one) => one.path === "notes.txt")).toEqual({ path: "notes.txt", line: 1, text: "a needle line" });
    expect(await files.handle({ op: "grep", query: "no-such-word-anywhere" })).toEqual({ ok: true, matches: [] });
  });
});

describe("サブリポジトリ", () => {
  let api: string;
  let multi: EditorFiles;
  const OTHERS = [{ repo: "acme/api", cloned: true }, { repo: "acme/ui", cloned: true }, { repo: "acme/later", cloned: false }];
  const repositories = async () => [["acme/demo", "demo"], ["acme/api", "api"], ["acme/ui", "ui"], ["acme/later", "later"]].map(([repo, name]) => ({ repo: repo!, root: join(place, name!) }));

  beforeEach(async () => {
    api = join(place, "api");
    for (const name of ["api", "ui"]) {
      await mkdir(join(place, name, "src"), { recursive: true });
      await writeFile(join(place, name, "src/lib.ts"), `export const needle = "${name}";\n`);
      await writeFile(join(place, name, ".env"), "TOKEN=needle-value\n");
      execFileSync("git", ["init", "-q", join(place, name)]);
    }
    multi = await createEditorFiles(root, { emit: (event) => events.push(event), watchMs: 20, repositories });
  });
  afterEach(() => multi.close());

  it("主リポジトリの一覧の答えに、ほかのリポジトリと clone の有無を添える。主リポジトリだけなら添えない", async () => {
    expect(await multi.handle({ op: "list", path: "" })).toMatchObject({ ok: true, others: OTHERS });
    const alone = await createEditorFiles(root, { emit: () => undefined, repositories: async () => [{ repo: "acme/demo", root }] });
    expect(await alone.handle({ op: "list", path: "" })).not.toHaveProperty("others");
  });

  it("同じ path のファイルを 3 つのリポジトリから読み、書いたリポジトリのファイルだけが変わる", async () => {
    expect(await multi.handle({ op: "list", path: "/acme/api" })).toMatchObject({ ok: true, entries: [{ name: "src", kind: "directory" }, { name: ".env", kind: "file" }] });
    for (const [path, content] of [["src/lib.ts", "export const needle = 1;\n"], ["/acme/api/src/lib.ts", 'export const needle = "api";\n'], ["/acme/ui/src/lib.ts", 'export const needle = "ui";\n']] as const) {
      expect(await multi.handle({ op: "read", path }), path).toMatchObject({ ok: true, content });
    }
    expect(await multi.handle({ op: "write", path: "/acme/api/src/lib.ts", content: "saved\n", base: sha('export const needle = "api";\n') })).toMatchObject({ ok: true });
    expect(await Promise.all(["demo", "api", "ui"].map((name) => readFile(join(place, name, "src/lib.ts"), "utf8")))).toEqual(["export const needle = 1;\n", "saved\n", 'export const needle = "ui";\n']);
  });

  it("名前と中身の検索は、clone のあるリポジトリをすべて探し、どのリポジトリでも秘密を含みうるファイルを中身の検索から除く", async () => {
    expect(await multi.handle({ op: "find", query: "lib" })).toMatchObject({ ok: true, paths: ["src/lib.ts", "/acme/api/src/lib.ts", "/acme/ui/src/lib.ts"] });
    const reply = await multi.handle({ op: "grep", query: "needle" });
    expect("matches" in reply ? reply.matches.map((one) => one.path).sort() : []).toEqual(["/acme/api/src/lib.ts", "/acme/ui/src/lib.ts", "notes.txt", "src/lib.ts"]);
  });

  it("検索の数の上限はリポジトリごとで、1 つのリポジトリの結果がほかを押し出さない", async () => {
    await writeFile(join(root, "many.txt"), "needle\n".repeat(300));
    const reply = await multi.handle({ op: "grep", query: "needle" });
    const paths = "matches" in reply ? reply.matches.map((one) => one.path) : [];
    expect(paths.filter((path) => !path.startsWith("/"))).toHaveLength(200);
    expect(paths).toContain("/acme/ui/src/lib.ts");
  });

  it("プロジェクトに無いリポジトリ・clone の無いリポジトリ・.git の中・ほかのリポジトリや外を指すリンクは断る", async () => {
    await symlink(join(outside, "secret.txt"), join(api, "out-link.txt"));
    await symlink(join(root, "notes.txt"), join(api, "main-link.txt"));
    const refused = ["/acme/unknown/a.txt", "/acme/later/a.txt", "/acme/demo/notes.txt", "/acme/api/.git/config", "/acme/api/out-link.txt", "/acme/api/main-link.txt"];
    for (const path of refused) {
      expect(await multi.handle({ op: "read", path }), path).toEqual({ ok: false, error: "outside" });
      expect(await multi.handle({ op: "write", path, content: "x", base: null }), path).toEqual({ ok: false, error: "outside" });
    }
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-content\n");
    // リポジトリを渡さなければ、サブリポジトリの path はどれも断る
    expect(await files.handle({ op: "read", path: "/acme/api/src/lib.ts" })).toEqual({ ok: false, error: "outside" });
  });

  it("clone の場所が外を指すリンクなら、clone とみなさない", async () => {
    await symlink(outside, join(place, "later"));
    execFileSync("git", ["init", "-q", outside]);
    expect(await multi.handle({ op: "list", path: "" })).toMatchObject({ others: OTHERS });
    expect(await multi.handle({ op: "read", path: "/acme/later/secret.txt" })).toEqual({ ok: false, error: "outside" });
  });

  it("変わった知らせは、変わったリポジトリの path で届く", async () => {
    await multi.handle({ op: "watch", paths: ["src/lib.ts", "/acme/api/src/lib.ts"] });
    await writeFile(join(api, "src/lib.ts"), "changed by ai\n");
    await vi.waitFor(() => expect(events).toEqual([{ event: "changed", path: "/acme/api/src/lib.ts", sha256: sha("changed by ai\n") }]), { timeout: 5_000, interval: 10 });
  });
});

describe("中身の検索を途中で止める", () => {
  const git = createCommandRunner("git");
  /** 開けるまで待たせる門 */
  const gate = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
    let resolve = (): void => undefined;
    const promise = new Promise<void>((open) => (resolve = open));
    return { promise, resolve: () => resolve() };
  };
  /** 起こした子プロセスが、終わりを待たずに止められたか */
  const signalsOf = async (children: readonly ChildProcess[]): Promise<(string | null)[]> =>
    await Promise.all(children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
      return child.signalCode;
    }));
  const spawned = (): ChildProcess[] => vi.mocked(spawn).mock.results.map((one) => one.value as ChildProcess);
  beforeEach(() => void vi.mocked(spawn).mockClear());

  it("秘密を含みうるファイルの一致が先に多く並んでも、残りの一致の先頭から 200 件を返し、そろったら git を止めて続きを読まない", async () => {
    const tail = "x".repeat(300);
    await writeFile(join(root, ".env"), `common ${tail}\n`.repeat(300));
    await writeFile(join(root, "a.txt"), `skip\nCommon ${tail}\n`.repeat(150));
    await writeFile(join(root, "b.txt"), `common ${tail}\n`.repeat(2_500));
    let lines = 0;
    let stdout: string | null = null;
    const counting: CommandRunner = async (args, opts) => {
      const result = await git(args, {
        ...opts,
        takeStdout: (chunk) => {
          lines += chunk.toString("latin1").split("\n").length - 1;
          return opts?.takeStdout?.(chunk) ?? true;
        },
      });
      stdout = result.stdout;
      return result;
    };
    const one = await createEditorFiles(root, { emit: () => undefined, git: counting });
    expect(await one.handle({ op: "grep", query: "common" })).toEqual({
      ok: true,
      matches: [
        ...Array.from({ length: 150 }, (_, index) => ({ path: "a.txt", line: index * 2 + 2, text: `Common ${tail}` })),
        ...Array.from({ length: 50 }, (_, index) => ({ path: "b.txt", line: index + 1, text: `common ${tail}` })),
      ],
    });
    expect(await signalsOf(spawned())).toEqual(["SIGKILL"]);
    // 秘密を含みうるファイルの 300 行と返す 200 行に、同じかたまりで届いた分（64 KiB まで）だけが加わる
    expect(lines).toBeLessThan(500 + 65_536 / tail.length);
    expect(stdout).toBe("");
  });

  it("200 件に満たない一致は、git の並びのまますべて返す", async () => {
    await writeFile(join(root, "a.txt"), "one\nNeedle\t二つ目\n\nneedle の終わり");
    expect(await files.handle({ op: "grep", query: "needle" })).toEqual({
      ok: true,
      matches: [
        { path: "a.txt", line: 2, text: "Needle\t二つ目" },
        { path: "a.txt", line: 4, text: "needle の終わり" },
        { path: "notes.txt", line: 1, text: "a needle line" },
        { path: "src/lib.ts", line: 1, text: "export const needle = 1;" },
      ],
    });
  });

  it("長い行は先頭の 400 字で返し、その行より後の一致も返す", async () => {
    const long = `needle ${"漢字と😀".repeat(50_000)}`;
    await writeFile(join(root, "a.txt"), `${long}\nneedle after\n`);
    const reply = await files.handle({ op: "grep", query: "needle" });
    expect("matches" in reply ? reply.matches.slice(0, 3) : []).toEqual([
      { path: "a.txt", line: 1, text: long.slice(0, 400) },
      { path: "a.txt", line: 2, text: "needle after" },
      { path: "notes.txt", line: 1, text: "a needle line" },
    ]);
  });

  it("長い行の上限を超えた分は溜めない。1 つの文字列に収まらない長さの行でも答える", async () => {
    // V8 の文字列の上限（約 5.4 億字）を超えるまで流すので、溜めていれば投げて failed になる
    const chunk = Buffer.alloc(4 * 1024 * 1024, "x");
    const endless: CommandRunner = async (_args, opts) => {
      opts?.takeStdout?.(Buffer.from("a.txt\0" + "1\0needle"));
      for (let sent = 0; sent < 2 ** 29; sent += chunk.length) opts?.takeStdout?.(chunk);
      opts?.takeStdout?.(Buffer.from("\na.txt\0" + "2\0needle after\n"));
      return { code: 0, stdout: "", stderr: "" };
    };
    const one = await createEditorFiles(root, { emit: () => undefined, git: endless });
    expect(await one.handle({ op: "grep", query: "needle" })).toEqual({
      ok: true,
      matches: [{ path: "a.txt", line: 1, text: `needle${"x".repeat(394)}` }, { path: "a.txt", line: 2, text: "needle after" }],
    });
  });

  describe("次の中身の検索が来たとき", () => {
    const roots = ["demo", "api"];
    const repositories = async () => roots.map((name) => ({ repo: `acme/${name}`, root: join(place, name) }));
    beforeEach(async () => {
      await mkdir(join(place, "api"));
      await writeFile(join(place, "api/lib.ts"), "needle\n");
      execFileSync("git", ["init", "-q", join(place, "api")]);
      vi.mocked(spawn).mockClear();
    });

    it("前の検索をすべてのリポジトリで止めて failed で答え、次の検索は単独のときと同じに返る。名前の検索は止めない", async () => {
      const alone = await (await createEditorFiles(root, { emit: () => undefined, repositories })).handle({ op: "grep", query: "needle" });
      vi.mocked(spawn).mockClear();
      const allRunning = gate();
      const release = gate();
      const sleep = createCommandRunner("sleep");
      let running = 0;
      const slow: CommandRunner = async (args, opts) => {
        if (args.includes("ls-files")) await release.promise;
        if (!args.includes("slow-word")) return await git(args, opts);
        const result = sleep(["600"], opts);
        running += 1;
        if (running === roots.length) allRunning.resolve();
        return await result;
      };
      const one = await createEditorFiles(root, { emit: () => undefined, git: slow, repositories });
      const found = one.handle({ op: "find", query: "lib" });
      const before = one.handle({ op: "grep", query: "slow-word" });
      await allRunning.promise;
      const stopped = spawned();
      const next = one.handle({ op: "grep", query: "needle" });
      expect(await before).toEqual({ ok: false, error: "failed" });
      expect(await signalsOf(stopped)).toEqual(["SIGKILL", "SIGKILL"]);
      expect(await next).toEqual(alone);
      release.resolve();
      expect(await found).toMatchObject({ ok: true, paths: ["src/lib.ts", "/acme/api/lib.ts"] });
    });

    it("前の検索の準備が後の検索より遅れても、止まるのは前の検索である", async () => {
      const ready = gate();
      let asked = 0;
      const one = await createEditorFiles(root, {
        emit: () => undefined,
        repositories: async () => {
          asked += 1;
          if (asked === 1) await ready.promise;
          return await repositories();
        },
      });
      const before = one.handle({ op: "grep", query: "needle" });
      const next = one.handle({ op: "grep", query: "needle" });
      ready.resolve();
      expect(await before).toEqual({ ok: false, error: "failed" });
      expect(await next).toMatchObject({ ok: true });
    });
  });
});

describe("変わった知らせ", () => {
  it("見張るファイルが大きさの同じ中身へ書き換えられても知らせ、自分の保存では知らせない", async () => {
    expect(await files.handle({ op: "watch", paths: ["notes.txt"] })).toEqual({ ok: true });
    await files.handle({ op: "write", path: "notes.txt", content: "b needle line\n", base: sha("a needle line\n") });
    await writeFile(join(root, "notes.txt"), "c needle line\n");
    await vi.waitFor(() => expect(events).toContainEqual({ event: "changed", path: "notes.txt", sha256: sha("c needle line\n") }), { timeout: 5_000, interval: 10 });
    expect(events.filter((one) => one.sha256 === sha("b needle line\n"))).toEqual([]);
  });

  // 現状固定（#3318）
  it("見張るファイルから外したものは知らせず、残したものと、消えたことは知らせる", async () => {
    await files.handle({ op: "watch", paths: ["notes.txt", "src/lib.ts", "nothing.txt"] });
    expect(await files.handle({ op: "watch", paths: ["src/lib.ts"] })).toEqual({ ok: true });
    await writeFile(join(root, "notes.txt"), "unwatched\n");
    await unlink(join(root, "src/lib.ts"));
    await vi.waitFor(() => expect(events).toContainEqual({ event: "changed", path: "src/lib.ts", sha256: null }), { timeout: 5_000, interval: 10 });
    expect(events.map((one) => one.path)).toEqual(["src/lib.ts"]);
  });
});

describe("名前の変更", () => {
  const textOf = (path: string): Promise<string> => readFile(join(root, path), "utf8");

  it("中身を変えずに名前だけが替わり、元の名前は残らない", async () => {
    expect(await files.handle({ op: "rename", path: "src/lib.ts", name: "main.ts" })).toEqual({ ok: true });
    expect(await readdir(join(root, "src"))).toEqual(["main.ts"]);
    expect(await textOf("src/main.ts")).toBe("export const needle = 1;\n");
  });

  it("同じ名前のファイル・フォルダー・壊れたリンクがあれば exists で断り、どちらの中身も変わらない", async () => {
    await symlink("gone.txt", join(root, "broken.txt"));
    for (const name of [".env", "src", "broken.txt", "notes.txt"]) expect(await files.handle({ op: "rename", path: "notes.txt", name }), name).toEqual({ ok: false, error: "exists" });
    expect(await textOf("notes.txt")).toBe("a needle line\n");
    expect(await textOf(".env")).toBe("TOKEN=needle-value\n");
    expect(await readlink(join(root, "broken.txt"))).toBe("gone.txt");
  });

  it("作業場所の外と .git の中は outside で断り、中身も名前も変わらない", async () => {
    // 外のフォルダーと .git の中に、作業場所の中を指すリンクがあっても、そのリンクの名前は変えない
    await symlink(join(root, "notes.txt"), join(outside, "back.txt"));
    await symlink(join(root, "notes.txt"), join(root, ".git/back.txt"));
    await symlink(".git", join(root, "git-dir"));
    const before = [await readdir(outside), await readdir(join(root, ".git"))];
    for (const path of ["out-link.txt", "out-dir/secret.txt", "out-dir/back.txt", ".git/config", "git-dir/config", "git-dir/back.txt"]) expect(await files.handle({ op: "rename", path, name: "moved" }), path).toEqual({ ok: false, error: "outside" });
    expect([await readdir(outside), await readdir(join(root, ".git"))]).toEqual(before);
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-content\n");
    expect(await readdir(root)).not.toContain("moved");
  });

  it("フォルダー・フォルダーを指すリンク・無いファイルは not_found で断る", async () => {
    await symlink("src", join(root, "in-dir"));
    for (const path of ["src", "in-dir", "nothing.txt"]) expect(await files.handle({ op: "rename", path, name: "moved" }), path).toEqual({ ok: false, error: "not_found" });
    expect(await readdir(root)).toEqual(expect.arrayContaining(["src", "in-dir"]));
  });

  it("リンクは、指す先でなくリンクの名前だけが変わる", async () => {
    expect(await files.handle({ op: "rename", path: "in-link.ts", name: "renamed.ts" })).toEqual({ ok: true });
    expect((await lstat(join(root, "renamed.ts"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(root, "renamed.ts"))).toBe("src/lib.ts");
    expect(await readdir(join(root, "src"))).toEqual(["lib.ts"]);
    expect(await readdir(root)).not.toContain("in-link.ts");
  });

  it("見張りが新しい名前へ移り、外からの書き換えが届いて、元の名前が消えた知らせは出ない", async () => {
    await files.handle({ op: "watch", paths: ["notes.txt"] });
    expect(await files.handle({ op: "rename", path: "notes.txt", name: "memo.txt" })).toEqual({ ok: true });
    await writeFile(join(root, "memo.txt"), "by ai\n");
    await vi.waitFor(() => expect(events).toContainEqual({ event: "changed", path: "memo.txt", sha256: sha("by ai\n") }), { timeout: 5_000, interval: 10 });
    expect(events.filter((one) => one.path === "notes.txt" || one.sha256 === null)).toEqual([]);
  });

  it("元の名前を消せなければ failed を返し、新しい名前を残さず、元の名前の見張りを続ける", async () => {
    const stuck = await createEditorFiles(root, {
      emit: (event) => events.push(event),
      watchMs: 20,
      remove: async (path) => {
        if (path.endsWith("notes.txt")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        await unlink(path);
      },
    });
    try {
      await stuck.handle({ op: "watch", paths: ["notes.txt"] });
      expect(await stuck.handle({ op: "rename", path: "notes.txt", name: "memo.txt" })).toEqual({ ok: false, error: "failed" });
      expect(await readdir(root)).not.toContain("memo.txt");
      expect(await textOf("notes.txt")).toBe("a needle line\n");
      await writeFile(join(root, "notes.txt"), "by ai\n");
      await vi.waitFor(() => expect(events).toContainEqual({ event: "changed", path: "notes.txt", sha256: sha("by ai\n") }), { timeout: 5_000, interval: 10 });
    } finally {
      stuck.close();
    }
  });

  it("受けない名前は、直に呼んでも invalid で断る", async () => {
    for (const name of ["../moved", ".git", "-x"]) expect(await files.handle({ op: "rename", path: "notes.txt", name }), name).toEqual({ ok: false, error: "invalid" });
    expect(await textOf("notes.txt")).toBe("a needle line\n");
  });
});

describe("editor-files のコマンド", () => {
  it("1 行 1 つの JSON で要求を受け、同じ番号で答える。形の違う要求は invalid で答える", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (chunk: Buffer) => lines.push(...chunk.toString("utf8").split("\n").filter((one) => one !== "")));
    const done = editorFilesCommand(root, input, output, async () => []);
    input.write(`${JSON.stringify({ id: 3, op: "read", path: "src/lib.ts" })}\n`);
    input.write(`${JSON.stringify({ id: 4, op: "read", path: "../outside/secret.txt" })}\n`);
    input.end();
    expect(await done).toBe(0);
    const replies = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(replies).toEqual(expect.arrayContaining([expect.objectContaining({ id: 3, ok: true, content: "export const needle = 1;\n" }), { id: 4, ok: false, error: "invalid" }]));
  });
});
