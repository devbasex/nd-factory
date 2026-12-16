import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/main.ts";
import { CHAIN_MAX, continueChain } from "../src/relay-chain.ts";
import { processStart } from "../src/processes.ts";
import { waitForMessage } from "../src/messages.ts";
import { listSessions, type SessionNotice } from "../src/sessions.ts";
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

type Start = { pid: number; relaySession?: string; source?: string; entrypoint?: string };
async function hook(event: string, id: string, { pid, relaySession, source = "startup", entrypoint = "cli" }: Start): Promise<void> {
  const stdin = JSON.stringify({ session_id: id, transcript_path: join(root, "projects", `${id}.jsonl`), cwd: "/work/app", hook_event_name: event, source });
  const env = { CLAUDE_PID: String(pid), CLAUDE_CODE_ENTRYPOINT: entrypoint, ...(relaySession === undefined ? {} : { NDF_RELAY_SESSION: relaySession }) };
  const fake = fakeIo({ home: root, env, stdin });
  fake.io.scriptPath = join(root, "nd-runtime.mjs");
  expect(await main(["hook"], env, { io: fake.io, uid: 1000, relayRoot: join(root, "nd-relay") })).toBe(0);
  expect(fake.err).toEqual([]);
}
const start = (id: string, over: Start): Promise<void> => hook("SessionStart", id, over);
/** 中継が起動した会話 */
const launch = (id: string, over: Partial<Start> = {}): Promise<void> => start(id, { pid: claude(), relaySession: id, ...over });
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

  it("画面から表示を始めた開発コンテナの会話も、途中から表示した会話から続けてつなぐ", async () => {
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
