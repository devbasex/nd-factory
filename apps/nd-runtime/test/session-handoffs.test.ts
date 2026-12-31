import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionProject } from "@nd-factory/contracts/machine-endpoint";
import { SESSION_HANDOFF_BODY_MAX, SESSION_HANDOFFS_MAX } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { hookCommand } from "../src/hook.ts";
import { collectHandoffs, createHandoffReceiver, createHandoffSender, createRelayFileReader, HANDOFFS_FILE, noteHandoffs, readHandoffNote } from "../src/session-handoffs.ts";
import { sha256Hex } from "../src/tail.ts";
import { fakeIo } from "./support.ts";

// 前のセッションから続ける（#1162。session-handoffs.md の「写しの決まり」「置く決まり」）の nd ランタイムの側

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const PROJECT: SessionProject = {
  name: "acme-web",
  consultation: false,
  repositories: [
    { github_repo: "acme/web", primary: true },
    { github_repo: "acme/plugins", primary: false },
  ],
  secrets: [],
  clouds: [],
};
const doc = (head: string, text = "# 引継ぎ\n"): string => `---\n${head}\n---\n${text}`;

let root: string;
let work: string;
let relay: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-handoffs-")));
  work = join(root, "work");
  relay = join(root, "relay");
  await mkdir(relay, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const put = async (repo: string, file: string, text: string): Promise<void> => {
  const dir = join(work, repo, ".ndf", "handoff");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), text);
};

describe("写すもの", () => {
  it("主リポジトリとサブリポジトリの .ndf/handoff/ の直下の、status が active か無い文書だけを、頭書きの purpose と written_at を添えて写す", async () => {
    await put("web", "organizer-acme.md", doc('status: active\npurpose: "ログインの改善を続ける"\nwritten_at: 2026-12-18T14:37:00+09:00'));
    await put("web", "organizer-acme-history.md", doc("status: active"));
    await put("web", "old.md", doc("status: done"));
    await put("web", "notes.txt", "メモ");
    await mkdir(join(work, "web", ".ndf", "handoff", "done"), { recursive: true });
    await writeFile(join(work, "web", ".ndf", "handoff", "done", "past.md"), doc("status: active"));
    await put("plugins", "dev-plugins.md", "頭書きの無い文書\n");
    await symlink(join(work, "plugins", ".ndf", "handoff", "dev-plugins.md"), join(work, "web", ".ndf", "handoff", "linked.md"));
    expect(await collectHandoffs(PROJECT, work)).toEqual({
      handoffs: [
        { repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: "2026-12-18T05:37:00.000Z", body: doc('status: active\npurpose: "ログインの改善を続ける"\nwritten_at: 2026-12-18T14:37:00+09:00') },
        { repository: "acme/plugins", name: "dev-plugins", purpose: null, written_at: null, body: "頭書きの無い文書\n" },
      ],
      too_large: 0,
    });
  });

  it("頭書きの written_at を読めなければ null にし、本文は送る", async () => {
    await put("web", "a.md", doc("written_at: きのう"));
    expect((await collectHandoffs(PROJECT, work)).handoffs).toEqual([expect.objectContaining({ name: "a", purpose: null, written_at: null })]);
  });

  it("64 KB を超える文書と、16 個を超えた分は写さず、数だけを残す", async () => {
    await put("web", "big.md", "x".repeat(SESSION_HANDOFF_BODY_MAX + 1));
    for (let n = 0; n < SESSION_HANDOFFS_MAX + 2; n += 1) await put("plugins", `d${String(n).padStart(2, "0")}.md`, "本文\n");
    const note = await collectHandoffs(PROJECT, work);
    expect([note.handoffs.length, note.too_large, note.handoffs.some((h) => h.name === "big")]).toEqual([SESSION_HANDOFFS_MAX, 3, false]);
  });

  it("置き場の無いリポジトリは空にする", async () => {
    expect(await collectHandoffs(PROJECT, work)).toEqual({ handoffs: [], too_large: 0 });
  });

  // 権限を外しても root では読めるので、フォルダーでないものを置いて読めなくする
  it("置き場を読めないリポジトリがあれば、読めた文書に、読めないものがある印を付ける", async () => {
    await put("plugins", "a.md", "本文\n");
    await mkdir(join(work, "web", ".ndf"), { recursive: true });
    await writeFile(join(work, "web", ".ndf", "handoff"), "フォルダーでない");
    expect(await collectHandoffs(PROJECT, work)).toMatchObject({ handoffs: [{ name: "a" }], too_large: 0, unread: true });
  });
});

describe("hook が共有ディレクトリへ写す", () => {
  it("相談のセッションでは写さず、前に写したものも消す。設定の写しをまだ受け取っていなければ何もしない", async () => {
    await put("web", "a.md", "本文\n");
    await noteHandoffs(relay, null, work);
    await expect(readFile(join(relay, HANDOFFS_FILE), "utf8")).rejects.toThrow();
    await noteHandoffs(relay, PROJECT, work);
    expect(JSON.parse(await readFile(join(relay, HANDOFFS_FILE), "utf8"))).toMatchObject({ handoffs: [{ name: "a" }] });
    await noteHandoffs(relay, { ...PROJECT, consultation: true }, work);
    await expect(readFile(join(relay, HANDOFFS_FILE), "utf8")).rejects.toThrow();
  });

  it("応答の終わり（待つ hook）と会話の始まりと終わりに写す。発言の始まりには写さない。開発コンテナでは写さない", async () => {
    const home = join(root, "home");
    const relayRoot = join(root, "nd-relay");
    await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
    await writeFile(join(home, ".config", "nd-relay", "container-id"), "dev-1\n");
    await mkdir(join(relayRoot, "dev-1"), { recursive: true });
    const projectFile = join(root, "project.json");
    await writeFile(projectFile, JSON.stringify(PROJECT));
    const file = join(relayRoot, "dev-1", HANDOFFS_FILE);
    const SESSION = "0190a0b0-0000-7000-8000-00000000000c";
    const hook = async (event: Record<string, unknown>, wait = false, script = join(home, "nd-runtime.mjs")): Promise<void> => {
      const fake = fakeIo({ home, env: {}, stdin: JSON.stringify({ session_id: SESSION, transcript_path: join(home, "t.jsonl"), cwd: "/work/web", ...event }) });
      fake.io.scriptPath = script;
      expect(await hookCommand(fake.io, relayRoot, undefined, { wait, numbersFile: join(root, "none.json"), projectFile, workDir: work })).toBe(0);
    };
    const names = async (): Promise<string[]> => ((JSON.parse(await readFile(file, "utf8")) as { handoffs: { name: string }[] }).handoffs ?? []).map((h) => h.name);

    await put("web", "a.md", "本文\n");
    await hook({ hook_event_name: "SessionStart", source: "startup" });
    expect(await names()).toEqual(["a"]);
    await put("web", "b.md", "本文\n");
    await hook({ hook_event_name: "UserPromptSubmit", prompt: "続けて" });
    expect(await names()).toEqual(["a"]);
    await hook({ hook_event_name: "Stop" }, true);
    expect(await names()).toEqual(["a", "b"]);
    await put("web", "c.md", "本文\n");
    await hook({ hook_event_name: "SessionEnd" });
    expect(await names()).toEqual(["a", "b", "c"]);

    // フロントから表示を始めた開発コンテナ（配布物の隣に container-id がある）
    const base = join(root, "opt-nd-runtime");
    await mkdir(base);
    await writeFile(join(base, "container-id"), "web-dev-1-a1b2c3\n");
    await hook({ hook_event_name: "SessionStart", source: "startup" }, false, join(base, "nd-runtime.mjs"));
    await expect(readFile(join(base, "relay", "1000", "web-dev-1-a1b2c3", HANDOFFS_FILE), "utf8")).rejects.toThrow();
  });
});

describe("ホストが読んで送る", () => {
  const runner = (result: CommandResult | Error, calls: string[][] = []): CommandRunner =>
    (async (args: readonly string[]) => {
      calls.push([...args]);
      if (result instanceof Error) throw result;
      return result;
    }) as CommandRunner;
  const NOTE = { handoffs: [{ repository: "acme/web", name: "a", purpose: null, written_at: null, body: "本文\n" }], too_large: 1 };

  it("収集コンテナで共有ディレクトリの写しを読み、本文の SHA-256 を計算し直す。無い・形が違えば null", async () => {
    const calls: string[][] = [];
    expect(await readHandoffNote(createRelayFileReader(runner({ code: 0, stdout: JSON.stringify(NOTE), stderr: "" }, calls), () => "nd-relay-collector"), SES)).toEqual({ handoffs: [{ ...NOTE.handoffs[0], sha256: sha256Hex("本文\n") }], too_large: 1, complete: false });
    expect(calls).toEqual([["exec", "nd-relay-collector", "cat", `/nd-relay/${SES}/${HANDOFFS_FILE}`]]);
    for (const result of [{ code: 1, stdout: "", stderr: "No such file" }, { code: 0, stdout: "{", stderr: "" }, { code: 0, stdout: JSON.stringify({ ...NOTE, extra: 1 }), stderr: "" }, new Error("docker が無い")]) {
      expect(await readHandoffNote(createRelayFileReader(runner(result), () => "nd-relay-collector"), SES)).toBeNull();
    }
  });

  it.each([
    ["上限で写さなかったものがある", { too_large: 1 }, false],
    ["読めないものがある", { too_large: 0, unread: true }, false],
    ["全部を写した", { too_large: 0 }, undefined],
  ])("一覧の、全部ではない印: %s", async (_label, over, complete) => {
    const read = await readHandoffNote(async () => JSON.stringify({ ...NOTE, ...over }), SES);
    expect(read?.complete).toBe(complete);
  });

  it("変わった写しだけを、セッションごとに今の全部として送る。送り終えたら、変わるまで送らない。無くなったセッションの控えは捨てる", () => {
    const sender = createHandoffSender();
    const one = [{ repository: "acme/web", name: "a", purpose: null, written_at: null, body: "本文\n", sha256: sha256Hex("本文\n") }];
    expect(sender.next()).toBeNull();
    expect(sender.update(SES, { handoffs: one })).toBe(true);
    expect(sender.next()).toEqual({ session_id: SES, list: { handoffs: one } });
    sender.sent({ session_id: SES, list: { handoffs: one } });
    expect([sender.update(SES, { handoffs: [...one] }), sender.next()]).toEqual([false, null]);
    // 中身が同じでも、全部ではない印が替わればもう一度送る
    expect(sender.update(SES, { handoffs: one, complete: false })).toBe(true);
    expect(sender.update(SES, { handoffs: [] })).toBe(true);
    expect(sender.next()).toEqual({ session_id: SES, list: { handoffs: [] } });
    sender.keep(new Set());
    expect(sender.next()).toBeNull();
  });
});

describe("始める段階で受け取る", () => {
  const SESSION = { session_id: SES, generation: 2 };
  const HANDOFF = { repository: "acme/web", name: "a", body: "本文\n", sha256: sha256Hex("本文\n") };

  it("待ちを 1 つずつ送り、渡された文書を返す。渡されない・本文と SHA-256 が合わなければ null", async () => {
    let woke = 0;
    const receiver = createHandoffReceiver(() => (woke += 1));
    const got = receiver.receive(SESSION);
    const none = receiver.receive(SESSION);
    const broken = receiver.receive(SESSION);
    expect([receiver.due(), woke]).toEqual([true, 3]);
    const asked: unknown[] = [];
    await receiver.exchange(async (request) => (asked.push(request), { handoff: HANDOFF }));
    await receiver.exchange(async () => ({ handoff: null }));
    await receiver.exchange(async () => ({ handoff: { ...HANDOFF, sha256: sha256Hex("別") } }));
    expect([await got, await none, await broken, asked, receiver.due()]).toEqual([{ repository: "acme/web", name: "a", body: "本文\n" }, null, null, [SESSION], false]);
  });

  it("送れなければ 3 回まで試し、受け取れなければ null にする", async () => {
    const receiver = createHandoffReceiver(() => undefined);
    const got = receiver.receive(SESSION);
    for (let n = 0; n < 3; n += 1) await receiver.exchange(async () => null);
    expect([await got, receiver.due()]).toEqual([null, false]);
  });
});
