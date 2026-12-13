import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/main.ts";
import { listSessions } from "../src/sessions.ts";
import { writeState } from "../src/state.ts";
import { fakeIo, homebrewNode, type FakeIo } from "./support.ts";

const SESSION = "0190a0b0-0000-7000-8000-00000000000c";

let home: string;
let state: string;
let relayRoot: string;
let settings: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-hook-")));
  state = join(home, ".local", "state", "nd-runtime");
  relayRoot = join(home, "nd-relay");
  settings = join(home, ".claude", "settings.json");
  await mkdir(join(home, ".claude", "projects"), { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** 配布物の代わりのファイルから、コマンドを 1 回打つ */
async function run(command: string, over: { stdin?: string; env?: NodeJS.ProcessEnv; script?: string; uid?: number; execPath?: string } = {}): Promise<FakeIo & { code: number }> {
  const fake = fakeIo({ home, env: over.env ?? {}, ...(over.stdin === undefined ? {} : { stdin: over.stdin }) });
  fake.io.scriptPath = over.script ?? join(state, "nd-runtime.mjs");
  if (over.execPath !== undefined) fake.io.execPath = over.execPath;
  const code = await main([command], fake.io.env, { io: fake.io, uid: over.uid ?? 1000, relayRoot });
  return { ...fake, code };
}

const transcript = (): string => join(home, ".claude", "projects", "-work-app", `${SESSION}.jsonl`);
const input = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: SESSION, transcript_path: transcript(), cwd: "/work/app", hook_event_name: "SessionStart", source: "startup", ...over });

describe("hook", () => {
  it("SessionStart の入力から listSessions が読めるセッションファイルを書き、SessionEnd で消す。標準出力には何も出さない", async () => {
    const started = await run("hook", { stdin: input() });
    expect([started.code, started.out, started.err]).toEqual([0, [], []]);
    const relay = join(state, "relay");
    expect(await listSessions(relay, "host")).toEqual([
      { containerId: "host", sessionId: SESSION, name: "app", role: "organizer", startedAt: expect.any(String), transcriptPath: transcript() },
    ]);
    expect((await run("hook", { stdin: input({ hook_event_name: "SessionEnd", reason: "other" }) })).code).toBe(0);
    expect(await listSessions(relay, "host")).toEqual([]);
  });

  it("ND_RUNTIME_NO_RELAY を付けて起動した会話は、送らない印（relay: false）を持つ", async () => {
    await run("hook", { stdin: input(), env: { ND_RUNTIME_NO_RELAY: "1" } });
    expect(await listSessions(join(state, "relay"), "host")).toMatchObject([{ sessionId: SESSION, noRelay: true }]);
  });

  it("CLAUDE_CONFIG_DIR を設定のディレクトリとして書き、会話の圧縮では書き直さない", async () => {
    const env = { CLAUDE_CONFIG_DIR: "/example/claude" };
    await run("hook", { stdin: input(), env });
    const [first] = await listSessions(join(state, "relay"), "host");
    expect(first).toMatchObject({ configDir: "/example/claude" });
    await run("hook", { stdin: input({ source: "compact", cwd: "/other" }), env });
    expect(await listSessions(join(state, "relay"), "host")).toEqual([first]);
  });

  it("開発コンテナの中では、コンテナの共有ディレクトリへ、ボリュームの中の実パスで書く（会話ログがまだ無くても、root でも）", async () => {
    const dir = join(relayRoot, "dev-1");
    await mkdir(join(dir, "projects"), { recursive: true });
    await rm(join(home, ".claude", "projects"), { recursive: true });
    await symlink(join(dir, "projects"), join(home, ".claude", "projects"));
    await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
    await writeFile(join(home, ".config", "nd-relay", "container-id"), "dev-1\n");
    expect((await run("hook", { stdin: input(), uid: 0 })).code).toBe(0);
    expect(await listSessions(dir, "dev-1")).toMatchObject([
      { containerId: "dev-1", sessionId: SESSION, transcriptPath: join(dir, "projects", "-work-app", `${SESSION}.jsonl`) },
    ]);
  });

  it("壊れた入力・置き場の外を指す ID・書けない場所でも 0 で終わり、入力の中身を出さない", async () => {
    for (const stdin of ["", "{ひみつ", "[]", input({ session_id: "../ひみつ" }), input({ transcript_path: 1 })]) {
      const result = await run("hook", { stdin });
      expect([result.code, result.out]).toEqual([0, []]);
      expect(result.err.join("\n")).not.toContain("ひみつ");
    }
    expect(await readdir(home)).not.toContain(".local");
    // 共有ディレクトリの場所にファイルがあり、ディレクトリを作れない
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "relay"), "");
    expect((await run("hook", { stdin: input() })).code).toBe(0);
    expect((await run("hook", { stdin: input({ hook_event_name: "SessionEnd" }) })).code).toBe(0);
  });
});

describe("hook-install・hook-uninstall", () => {
  let script: string;
  beforeEach(async () => {
    script = join(home, "nd-runtime.mjs");
    await writeFile(script, "// bundle\n");
  });
  const read = async (): Promise<string> => await readFile(settings, "utf8");

  it("入れて外すと settings.json が元の文字列に戻り、入れている間もほかの hook と設定は変わらない。2 回入れても 1 つだけ", async () => {
    const other = { type: "command", command: "echo other" };
    const value = { model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [other] }], SessionStart: [{ hooks: [other] }] }, env: { A: "1" } };
    for (const before of [JSON.stringify(value, null, 2) + "\n", JSON.stringify(value, null, "\t"), JSON.stringify({ model: "opus" }, null, 4)]) {
      await writeFile(settings, before);
      await chmod(settings, 0o640);
      expect((await run("hook-install", { script })).code).toBe(0);
      const once = await read();
      expect((await run("hook-install", { script })).code).toBe(0);
      expect(await read()).toBe(once);
      const own = { hooks: [{ type: "command", command: `/usr/bin/node ${join(state, "nd-runtime.mjs")} hook`, timeout: 10 }] };
      const original = JSON.parse(before) as { hooks?: typeof value.hooks };
      expect(JSON.parse(once)).toEqual({
        ...original,
        hooks: { ...original.hooks, SessionStart: [...(original.hooks?.SessionStart ?? []), own], SessionEnd: [own] },
      });
      expect((await run("hook-uninstall", { script })).code).toBe(0);
      expect(await read()).toBe(before);
      expect((await lstat(settings)).mode & 0o777).toBe(0o640);
    }
  });

  it("Homebrew の形ではリンクの側のパスを書き、古いパスの hook がある settings.json で打ち直すと hook が 1 つだけになる", async () => {
    const { cellarNode, bin, link } = await homebrewNode(home);
    expect((await run("hook-install", { script, execPath: cellarNode })).out.join("\n")).toContain("打ち直してください");
    expect(await read()).toContain(cellarNode);
    const again = await run("hook-install", { script, execPath: cellarNode, env: { PATH: bin } });
    expect(again.code).toBe(0);
    expect(again.out.join("\n")).not.toContain("打ち直してください");
    const own = [{ hooks: [{ type: "command", command: `${link} ${join(state, "nd-runtime.mjs")} hook`, timeout: 10 }] }];
    expect(JSON.parse(await read())).toEqual({ hooks: { SessionStart: own, SessionEnd: own } });
  });

  it("settings.json が無ければ作り、外すと無い状態に戻る。hook が呼ぶ配布物を状態ディレクトリへ写す", async () => {
    expect((await run("hook-install", { script })).code).toBe(0);
    expect(await readFile(join(state, "nd-runtime.mjs"), "utf8")).toBe("// bundle\n");
    expect((await run("hook-uninstall", { script })).code).toBe(0);
    await expect(lstat(settings)).rejects.toThrow();
  });

  it("settings.json がリンクなら、リンクを残して指す先を書き換える", async () => {
    const target = join(home, "dotfiles.json");
    await writeFile(target, "{}\n");
    await symlink(target, settings);
    expect((await run("hook-install", { script })).code).toBe(0);
    expect((await lstat(settings)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toContain("SessionStart");
  });

  it("読めない形の settings.json は変えずに終了コード 1", async () => {
    for (const broken of ["{", "[]", '{"hooks":[]}', '{"hooks":{"SessionStart":{}}}']) {
      await writeFile(settings, broken);
      expect((await run("hook-install", { script })).code).toBe(1);
      expect((await run("hook-uninstall", { script })).code).toBe(1);
      expect(await read()).toBe(broken);
    }
  });

  it("登録済みで、常駐サービスの写しと違う配布物から打つと、写しも設定も変えずに install を案内する", async () => {
    await writeState(state, { extra_config_dirs: [], machine_id: "mch_example", token: "example" });
    const result = await run("hook-install", { script });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("install");
    expect(await readdir(state)).toEqual(["state.json"]);
    await expect(lstat(settings)).rejects.toThrow();
  });

  it("開発コンテナの外で root なら止める", async () => {
    expect((await run("hook-install", { script, uid: 0 })).code).toBe(2);
  });
});
