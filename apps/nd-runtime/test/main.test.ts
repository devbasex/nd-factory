import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/main.ts";
import { fakeIo } from "./support.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nd-runtime-main-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("main", () => {
  it("run は root（sudo）で動いていれば、終了コード 2 で止まる", async () => {
    const fake = fakeIo({ home });
    expect(await main(["run"], {}, { io: fake.io, uid: 0 })).toBe(2);
    expect(fake.err.join("\n")).toContain("root");
  });

  it("run は登録を終えていなければ、先に register を打つよう案内して終了コード 1", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    expect(await main(["run"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(1);
    expect(fake.err.join("\n")).toContain("register");
  });

  it("run に余計な引数を付けると終了コード 2", async () => {
    const fake = fakeIo({ home });
    expect(await main(["run", "--bogus"], {}, { io: fake.io, uid: 1000 })).toBe(2);
  });

  it("status は登録の前なら終了コード 1、余計な引数なら終了コード 2", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    expect(await main(["status"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(1);
    expect(fake.err.join("\n")).toContain("まだ登録していません");
    expect(await main(["status", "--bogus"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(2);
  });

  it("dev-containers は、add の名前が無いか、余計な引数があれば終了コード 2", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    for (const args of [["add"], ["remove", "dev"], ["input"], ["input", "yes"], ["input", "on", "more"], ["add", "dev", "more"]]) expect(await main(["dev-containers", ...args], fake.io.env, { io: fake.io, uid: 1000 })).toBe(2);
    expect(await main(["dev-containers"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(1);
    expect(fake.err.join("\n")).toContain("まだ登録していません");
  });

  it("pause で状態ディレクトリに paused ができ、resume で消える", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    const paused = join(home, "state", "nd-runtime", "paused");
    expect(await main(["pause"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(0);
    await expect(stat(paused)).resolves.toBeDefined();
    expect(await main(["resume"], fake.io.env, { io: fake.io, uid: 1000 })).toBe(0);
    await expect(stat(paused)).rejects.toThrow();
  });

  // 現状固定: コマンドの振り分けと、各コマンドの引数の検査（#1662 の振り分けの表への置き換えの前）
  it("コマンドが無いか、知らないコマンドなら、使い方を出して終了コード 2", async () => {
    const fake = fakeIo({ home });
    expect(await main([], {}, { io: fake.io, uid: 1000 })).toBe(2);
    expect(fake.err.join("\n")).toContain("コマンドを指定してください");
    expect(await main(["bogus"], {}, { io: fake.io, uid: 1000 })).toBe(2);
    expect(fake.err.join("\n")).toContain("未対応のコマンドです: bogus");
    expect(fake.err.join("\n")).toContain("使い方: node nd-runtime.mjs");
  });

  it("init・register・setup の欠けた引数と誤った --key-storage は終了コード 2", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    const run = (args: string[]) => main(args, fake.io.env, { io: fake.io, uid: 1000 });
    expect(await run(["init", "--key-storage", "keychain"])).toBe(2);
    expect(fake.err.join("\n")).toContain("--key-storage に指定できるのは file だけです");
    expect(await run(["register"])).toBe(2);
    expect(fake.err.join("\n")).toContain("--api で接続先を指定してください");
    expect(await run(["setup", "--api", "https://api.example.test"])).toBe(2);
    expect(fake.err.join("\n")).toContain("--api と --code を指定してください");
    expect(await run(["setup", "--api", "https://api.example.test", "--code", "c", "--key-storage", "x"])).toBe(2);
  });

  it("引数を受けないコマンドに余計な引数を付けると終了コード 2", async () => {
    const fake = fakeIo({ home, env: { XDG_STATE_HOME: join(home, "state") } });
    for (const args of [["pause", "--bogus"], ["resume", "--bogus"], ["diagnose", "--bogus"], ["diagnose", "sh"], ["uninstall", "--bogus"], ["hook-install", "--bogus"], ["hook-uninstall", "--bogus"], ["session-dockerfile", "a", "b"]]) {
      expect(await main(args, fake.io.env, { io: fake.io, uid: 1000 })).toBe(2);
    }
    expect(fake.err.join("\n")).toContain("session-dockerfile か session-dockerfile <ファイル> の形で実行してください");
  });
});
