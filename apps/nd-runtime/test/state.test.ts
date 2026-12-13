import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, readState, stateDir, writeState } from "../src/state.ts";

// 存在しない（動いていない）プロセスの ID。Linux の pid の上限（2^22）より大きいので必ず ESRCH になる
const DEAD_PID = 2_000_000_000;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-state-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("stateDir", () => {
  it("Linux は XDG_STATE_HOME の下の nd-runtime を返す", () => {
    expect(stateDir("linux", { XDG_STATE_HOME: "/xdg/state" }, "/home/u")).toBe("/xdg/state/nd-runtime");
  });

  it("Linux で XDG_STATE_HOME が無ければ ~/.local/state/nd-runtime を返す", () => {
    expect(stateDir("linux", {}, "/home/u")).toBe("/home/u/.local/state/nd-runtime");
  });

  it("XDG_STATE_HOME が空か相対パスなら既定を使う", () => {
    expect(stateDir("linux", { XDG_STATE_HOME: "" }, "/home/u")).toBe("/home/u/.local/state/nd-runtime");
    expect(stateDir("linux", { XDG_STATE_HOME: "relative/dir" }, "/home/u")).toBe("/home/u/.local/state/nd-runtime");
  });

  it("macOS は ~/Library/Application Support/nd-runtime を返し、XDG_STATE_HOME を見ない", () => {
    expect(stateDir("darwin", { XDG_STATE_HOME: "/xdg/state" }, "/Users/u")).toBe(
      "/Users/u/Library/Application Support/nd-runtime",
    );
  });

  it("対応しない OS で投げる", () => {
    expect(() => stateDir("win32", {}, "C:\\Users\\u")).toThrow(/win32/);
  });
});

describe("writeState・readState", () => {
  it("ディレクトリが無ければ 0700 で作り、state.json を 0600 で書いて読み戻せる", async () => {
    const dir = join(root, "nd-runtime");
    await writeState(dir, { extra_config_dirs: ["/a"], machine_id: "m1" });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "state.json"))).mode & 0o777).toBe(0o600);
    expect(await readState(dir)).toMatchObject({ machine_id: "m1", extra_config_dirs: ["/a"] });
  });

  it("書き直しても 0600 のままで、一時ファイルを残さない", async () => {
    const dir = join(root, "nd-runtime");
    await writeState(dir, { extra_config_dirs: [] });
    await writeState(dir, { extra_config_dirs: ["/b"] });
    expect((await stat(join(dir, "state.json"))).mode & 0o777).toBe(0o600);
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(dir)).toEqual(["state.json"]);
  });

  it("あとの版が足す項目を読み書きで落とさない", async () => {
    const dir = join(root, "nd-runtime");
    await writeState(dir, { extra_config_dirs: [], future_field: { a: 1 } } as never);
    const state = await readState(dir);
    expect((state as Record<string, unknown>).future_field).toEqual({ a: 1 });
  });

  it("ファイルが無ければ null を返す", async () => {
    expect(await readState(join(root, "none"))).toBeNull();
  });

  it("壊れた JSON と形の違う JSON は null を返す", async () => {
    const dir = join(root, "nd-runtime");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "state.json"), "{broken");
    expect(await readState(dir)).toBeNull();
    await writeFile(join(dir, "state.json"), JSON.stringify({ extra_config_dirs: "not-an-array" }));
    expect(await readState(dir)).toBeNull();
    await writeFile(join(dir, "state.json"), JSON.stringify([1, 2]));
    expect(await readState(dir)).toBeNull();
  });

  it("extra_config_dirs が無い state.json は空の並びとして読む", async () => {
    const dir = join(root, "nd-runtime");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "state.json"), JSON.stringify({ machine_id: "m1" }));
    expect((await readState(dir))?.extra_config_dirs).toEqual([]);
  });

  it("書けない場所で投げる", async () => {
    const blocker = join(root, "file");
    await writeFile(blocker, "x");
    await expect(writeState(join(blocker, "sub"), { extra_config_dirs: [] })).rejects.toThrow();
  });
});

describe("acquireLock", () => {
  it("取れて、解くとファイルが消える。中身はプロセスの ID", async () => {
    const release = await acquireLock(root);
    expect(await readFile(join(root, "lock"), "utf8")).toBe(String(process.pid));
    await release();
    await expect(stat(join(root, "lock"))).rejects.toThrow();
  });

  it("name を変えるとロックのファイル名が変わり、互いに独立する", async () => {
    const a = await acquireLock(root);
    const b = await acquireLock(root, { name: "pause-log.lock" });
    await stat(join(root, "pause-log.lock"));
    await a();
    await b();
  });

  it("ディレクトリが無ければ 0700 で作る", async () => {
    const dir = join(root, "new");
    const release = await acquireLock(dir);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    await release();
  });

  it("動いているプロセスのロックで投げる", async () => {
    const first = await acquireLock(root);
    await expect(acquireLock(root)).rejects.toThrow(/ロック/);
    await first();
  });

  it("waitMs の間に解かれれば取れる", async () => {
    const first = await acquireLock(root);
    const pending = acquireLock(root, { waitMs: 2_000 });
    setTimeout(() => void first(), 60);
    const second = await pending;
    await second();
  });

  it("プロセスの無い古いロックを回収して取り直す", async () => {
    await writeFile(join(root, "lock"), String(DEAD_PID));
    const release = await acquireLock(root);
    expect(await readFile(join(root, "lock"), "utf8")).toBe(String(process.pid));
    await release();
    await expect(stat(join(root, "lock.reclaim"))).rejects.toThrow();
  });

  it("中身が壊れた（数でない）ロックも古いロックとして回収する", async () => {
    await writeFile(join(root, "lock"), "garbage");
    const release = await acquireLock(root);
    await release();
  });

  it("解く関数は、他のプロセスに取り直されたロックを消さない", async () => {
    const release = await acquireLock(root);
    await writeFile(join(root, "lock"), String(process.pid + 1));
    await release();
    expect(await readFile(join(root, "lock"), "utf8")).toBe(String(process.pid + 1));
  });

  it("2 つのプロセスが同じ古いロックを判定してから回収する順序でも、ロックを持つのは 1 つだけ", async () => {
    await writeFile(join(root, "lock"), String(DEAD_PID));
    // A は「持ち主がいない」と判定したところで止める。その間に B が回収して新しいロックを取る
    let resumeA!: () => void;
    const aStopped = new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    let aReachedJudgement!: () => void;
    const aJudged = new Promise<void>((resolve) => {
      aReachedJudgement = resolve;
    });
    const a = acquireLock(root, {
      beforeReclaim: async () => {
        aReachedJudgement();
        await aStopped;
      },
    }).then(
      (release) => ({ ok: true as const, release }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await aJudged;
    const releaseB = await acquireLock(root); // B: 回収して取り直す
    expect(await readFile(join(root, "lock"), "utf8")).toBe(String(process.pid));
    resumeA(); // A: 判定の後で回収に入る
    const aResult = await a;
    // A は B の新しいロックを消さず、取れずに投げる
    expect(aResult.ok).toBe(false);
    expect(await readFile(join(root, "lock"), "utf8")).toBe(String(process.pid));
    await expect(stat(join(root, "lock.reclaim"))).rejects.toThrow();
    await releaseB();
    await expect(stat(join(root, "lock"))).rejects.toThrow();
  });

  it("持ち主のいない回収用のファイルが残っていれば、ロックを消さずに waitMs の後に投げる", async () => {
    await writeFile(join(root, "lock"), String(DEAD_PID));
    await writeFile(join(root, "lock.reclaim"), String(DEAD_PID));
    await expect(acquireLock(root, { waitMs: 60 })).rejects.toThrow(/ロック/);
    expect(await readFile(join(root, "lock"), "utf8")).toBe(String(DEAD_PID));
  });
});
