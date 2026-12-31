import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_PROMPT_MARK } from "@nd-factory/contracts/relay-prompt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hookCommand } from "../src/hook.ts";
import { CHAIN_MAX, continueChain } from "../src/relay-chain.ts";
import { processStart } from "../src/processes.ts";
import { waitForMessage } from "../src/messages.ts";
import { listSessions, type SessionNotice } from "../src/sessions.ts";
import { hookPlaces } from "./fixtures/container-files.ts";
import { fakeIo } from "./support.ts";

// 中継の子の代わりに、このテストのプロセスの子を使う（親が同じなら、同じ中継の子に見える）

let root: string;
let relayDir: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-chain-")));
  relayDir = join(root, "nd-relay", "dev-1");
  await mkdir(relayDir, { recursive: true });
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), "dev-1\n");
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

const claude = (): number => {
  const child = spawn("sleep", ["600"], { stdio: "ignore" });
  children.push(child);
  return child.pid!;
};

type Start = { pid: number; relaySession?: string; source?: string; entrypoint?: string; extraEnv?: Record<string, string> };
async function hook(event: string, id: string, { pid, relaySession, source = "startup", entrypoint = "cli", extraEnv = {} }: Start): Promise<readonly string[]> {
  const stdin = JSON.stringify({ session_id: id, transcript_path: join(root, "projects", `${id}.jsonl`), cwd: "/work/app", hook_event_name: event, source });
  const env = { CLAUDE_PID: String(pid), CLAUDE_CODE_ENTRYPOINT: entrypoint, ...(relaySession === undefined ? {} : { NDF_RELAY_SESSION: relaySession }), ...extraEnv };
  const fake = fakeIo({ home: root, env, stdin });
  fake.io.scriptPath = join(root, "nd-runtime.mjs");
  expect(await hookCommand(fake.io, join(root, "nd-relay"), undefined, hookPlaces(root))).toBe(0);
  expect(fake.err).toEqual([]);
  return fake.out;
}
const start = (id: string, over: Start): Promise<readonly string[]> => hook("SessionStart", id, over);
/** 中継が起動した会話 */
const launch = (id: string, over: Partial<Start> = {}): Promise<readonly string[]> => start(id, { pid: claude(), relaySession: id, ...over });
const sessions = async (): Promise<SessionNotice[]> => (await listSessions(relayDir, "dev-1")) as SessionNotice[];
const continuesOf = async (id: string): Promise<readonly string[] | undefined> => (await sessions()).find((s) => s.sessionId === id)?.continues;

describe("続きの会話のつなぎ", () => {
  it("同じ中継が続けて起動した会話は、前の会話の並びを持つ。止められて SessionEnd の来なかった前の会話は片付ける", async () => {
    for (const id of ["a", "b", "c", "d"]) await launch(id);
    expect(await sessions()).toMatchObject([{ sessionId: "d", continues: ["a", "b", "c"] }]);
  });

  it("同じ会話の起動し直し（アカウントの切り替え）では、並びを変えない", async () => {
    await launch("a");
    await launch("b");
    await launch("b", { source: "resume" });
    expect(await continuesOf("b")).toEqual(["a"]);
  });

  describe("セッションを再開して始まった会話（#885）", () => {
    // NDF 12.3.20 と 12.4.0 の中継が子に渡す変数（どちらも同じ。NDF の relay/signals.py の launch_env）。会話の ID も中継が決めた UUID
    const [A, B] = ["01a27c03-0000-4000-8000-00000000000a", "924e403d-0000-4000-8000-00000000000b"];
    const relayed = (id: string, source: string): Start => ({ pid: claude(), relaySession: id, source, extraEnv: { NDF_RELAY_DIR: join(root, "relay-state"), NDF_RELAY_LAUNCH: "0123456789abcdef0123456789abcdef" } });

    it("--resume で始まった会話から中継が切り替えても、続きの会話につながる", async () => {
      await start(A, relayed(A, "resume"));
      await start(B, relayed(B, "startup"));
      expect(await sessions()).toMatchObject([{ sessionId: B, continues: [A] }]);
    });

    it("前の版の hook がつなぎを書かずに始めた会話も、次の発言で並びに載り、続きの会話につながる", async () => {
      const resumed = relayed(A, "resume");
      await start(A, resumed);
      // つなぎを知らない版の hook が残す形
      const path = join(relayDir, "sessions", `${A}.json`);
      const { continues: _, ...file } = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      await writeFile(path, JSON.stringify(file));
      await rm(join(relayDir, "relays"), { recursive: true });
      await hook("UserPromptSubmit", A, resumed);
      expect(await continuesOf(A)).toEqual([]);
      await start(B, relayed(B, "startup"));
      expect(await sessions()).toMatchObject([{ sessionId: B, continues: [A] }]);
    });

    it("中継の外の会話と、対話でない会話は、発言してもつなぎを持たない", async () => {
      for (const [id, over] of [["outside", {}], ["print", { relaySession: "print", entrypoint: "sdk-cli" }]] as const) {
        const one: Start = { pid: claude(), ...over };
        await start(id, one);
        await hook("UserPromptSubmit", id, one);
        expect(await continuesOf(id)).toBeUndefined();
      }
    });
  });

  it("利用者が /clear・/resume で始め直した会話は続きにせず、その後の切り替えは始め直した会話につなぐ", async () => {
    const pid = claude();
    await launch("a", { pid });
    for (const source of ["clear", "resume"]) {
      await start(source, { pid, relaySession: "a", source });
      expect(await continuesOf(source)).toEqual([]);
    }
    await launch("b");
    expect(await continuesOf("b")).toEqual(["resume"]);
  });

  it("中継の外の会話・会話の中のシェルから始めた会話・claude -p は、つなぎを持たず、中継の会話も閉じない", async () => {
    await launch("a");
    await start("outside", { pid: claude() });
    // 親がこのテストのプロセスでない（中継の直接の子でない）
    await start("nested", { pid: process.pid, relaySession: "a" });
    await start("print", { pid: claude(), relaySession: "a", entrypoint: "sdk-cli" });
    expect((await sessions()).map((s) => [s.sessionId, s.continues])).toEqual([["a", []], ["nested", undefined], ["outside", undefined], ["print", undefined]]);
  });

  it("別の中継の会話は、プロセスの番号が使い回されても、つながない", async () => {
    await launch("a");
    const path = join(relayDir, "relays", `${process.pid}.json`);
    const file = JSON.parse(await readFile(path, "utf8")) as { relay: { pid: number; started: string } };
    await writeFile(path, JSON.stringify({ ...file, relay: { ...file.relay, started: "1" } }));
    await launch("b");
    expect(await continuesOf("b")).toEqual([]);
    expect((await sessions()).map((s) => s.sessionId)).toEqual(["a", "b"]);
  });

  it("フロントから表示を始めた開発コンテナの会話も、途中から表示した会話から続けてつなぐ", async () => {
    const id = "web-dev-1-a1b2c3";
    await writeFile(join(root, "container-id"), `${id}\n`);
    await hook("UserPromptSubmit", "a", { pid: claude(), relaySession: "a" });
    await launch("b");
    expect(await listSessions(join(root, "relay", "1000", id), id)).toMatchObject([{ containerId: id, sessionId: "b", continues: ["a"] }]);
    expect(await sessions()).toEqual([]);
  });

  it("並びは、上限を超えたら古い方から落とす", async () => {
    const pid = claude();
    const process = { pid, started: (await processStart(pid))! };
    let chain: readonly string[] | null = null;
    for (let i = 0; i <= CHAIN_MAX; i += 1) chain = await continueChain(relayDir, { id: `s${i}`, source: "startup" }, process, { NDF_RELAY_SESSION: `s${i}` });
    expect([chain?.length, chain?.[0]]).toEqual([CHAIN_MAX - 1, "s1"]);
  });
});

describe("中継の指示の印（#911）", () => {
  /** NDF の relay/markers.py が、文を送る起動の前に置くもの */
  const mark = async (id: string, stateHome = join(root, ".local", "state")): Promise<void> => {
    const dir = join(stateHome, "ndf", "relay", "markers");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.json`), JSON.stringify({ session_id: id, at: "2026-01-02T00:00:00Z" }));
  };

  it("同じ中継が会話を起動し直して文を送るときだけ、印を出す", async () => {
    expect(await launch("a")).toEqual([]);
    expect(await launch("a", { source: "resume" })).toEqual([]);
    await mark("a");
    expect(await launch("a", { source: "resume" })).toEqual([RELAY_PROMPT_MARK]);
    expect(await continuesOf("a")).toEqual([]);
  });

  it("中継の最初の起動に利用者が添えた文には、印を出さない", async () => {
    await mark("a");
    expect(await launch("a")).toEqual([]);
    await mark("b");
    await rm(join(relayDir, "relays"), { recursive: true });
    expect(await launch("b", { source: "resume" })).toEqual([]);
  });

  it("NDF の状態の置き場を変えていても、マーカーを見つける", async () => {
    await launch("a");
    for (const name of ["NDF_STATE_HOME", "XDG_STATE_HOME"]) {
      await mark("a", join(root, name));
      expect(await launch("a", { source: "resume", extraEnv: { [name]: join(root, name) } })).toEqual([RELAY_PROMPT_MARK]);
    }
  });

  it("中継の外の会話と、対話でない会話には、マーカーがあっても印を出さない", async () => {
    await launch("a");
    await mark("a");
    await mark("outside");
    expect(await start("outside", { pid: claude(), relaySession: "a", source: "resume" })).toEqual([]);
    expect(await launch("a", { source: "resume", entrypoint: "sdk-cli" })).toEqual([]);
  });

  it.each([
    ["first:01a27c03-0000-4000-8000-00000000000a", [RELAY_PROMPT_MARK]],
    ["resume:01a27c03-0000-4000-8000-00000000000a+handover:acme", [RELAY_PROMPT_MARK]],
    ["start", []],
  ])("打ち直した中継（NDF_RELAY_AGAIN=%s）が最初に送る文", async (again, expected) => {
    // 中継の代わりのプロセスと、その子
    const relay = spawn("sh", ["-c", "sleep 600 & echo $!; wait"], { env: { ...process.env, NDF_RELAY_AGAIN: again }, stdio: ["ignore", "pipe", "ignore"] });
    children.push(relay);
    const pid = Number(await new Promise((resolve) => relay.stdout!.once("data", (data: Buffer) => resolve(data.toString()))));
    try {
      await mark("a");
      expect(await launch("a", { pid, source: "resume" })).toEqual(expected);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });
});

describe("止められた Claude Code に残った、文を待つ hook", () => {
  it("置かれた文を受け取らずに閉じる", async () => {
    const messages = join(relayDir, "messages");
    let asked = 0;
    const listening = async (): Promise<boolean> => {
      asked += 1;
      await writeFile(join(messages, "a.message"), JSON.stringify({ input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text: "続けて" }));
      return false;
    };
    expect(await waitForMessage(relayDir, "a", 1, undefined, listening)).toBeNull();
    expect(asked).toBe(1);
    await expect(readFile(join(messages, "a.handed"))).rejects.toThrow();
    await expect(readFile(join(messages, "a.message"))).rejects.toThrow();
  });
});
