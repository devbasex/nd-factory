import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import type { CarryOmitted } from "@nd-factory/contracts/session-carry";
import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { containerMain } from "../src/container-main.ts";
import type { EditorExec } from "../src/editor.ts";
import { sessionNames } from "../src/session-containers.ts";
import { sha256Hex } from "../src/tail.ts";
import { replying, speaking } from "./fixtures/runtime-container.ts";
import { createLinkWorld, LINK_SIDES, type LinkSide, type LinkWorld } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// 再開用のコピーの中身の扱いを、nd ランタイムのコンテナの部分か本体に頼む振り分け（#3016。docs/nd-factory/session-move.md の「本体とコンテナの分け方」）。
// まとめる処理は session-carry.test.ts、戻す処理は session-carry-restore.test.ts、送受信の流れは sender と receiver のテストが受け持つ

const STOPPED = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const RUNNING = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const OTHERS = "ses_01890a5d-ac96-774b-bcce-0000000000a3";
const factsOf = (session_id: string) => ({ session_id, machine_id: MACHINE_ID, generation: 3, created_at: "2026-12-24T00:00:00.000Z" }) as const;
const CARRY = sessionNames(STOPPED, MACHINE_ID).carry;
/** 復号の区切り（64 KB）をまたぐ大きさ */
const PLAIN = { first: Buffer.alloc(300_000, "最初の分"), rest: Buffer.from("後の分") };
const OMITTED: Record<"first" | "rest", CarryOmitted[]> = { first: [{ path: "web/.env", bytes: 12, reason: "ignored" }], rest: [] };
const RESTORED = { runs: "none", interrupted: [], kept: 0, omitted: OMITTED.first };

let identity: string;
let recipient: string;
beforeAll(async () => {
  identity = await generateHybridIdentity();
  recipient = await identityToRecipient(identity);
});

let world: LinkWorld;
let out: string;
/** 残っている一時のコンテナの数と、`docker` に打った引数 */
let carrying: number;
let calls: (readonly string[])[];
/** 戻すコマンドが受けた中身 */
let received: Buffer[];
/** まとめる処理と、戻すコマンドが中身を受け終えた後に、挟むこと */
let packing: () => Promise<void>;
let restoring: () => Promise<void>;
/** まとめる処理の答え */
let packed: (kind: "first" | "rest") => object;

beforeEach(async () => {
  out = await mkdtemp(join(tmpdir(), "nd-carry-work-"));
  await writeFile(join(out, "nd-runtime.mjs"), "// 配布物");
  [carrying, calls, received, packing, restoring] = [0, [], [], async () => undefined, async () => undefined];
  packed = (kind) => ({ file: `/tmp/nd-carry-a1B2c3/${kind}.tar.zst`, bytes: PLAIN[kind].length, omitted: OMITTED[kind] });
});
afterEach(async () => {
  await world.close();
  await rm(out, { recursive: true, force: true });
});

const docker: CommandRunner = async (args) => {
  calls.push(args);
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const missing = { code: 1, stdout: "", stderr: "Error: No such container" };
  const name = String(args.at(-1));
  if (args[0] === "container") {
    const id = [STOPPED, RUNNING, OTHERS].find((one) => name.startsWith(sessionNames(one, MACHINE_ID).container));
    if (id === undefined || (name === CARRY && carrying === 0) || (name !== CARRY && name.endsWith("-carry"))) return missing;
    const machine = id === OTHERS ? "mch_other" : MACHINE_ID;
    if (args.includes("--format")) return ok(`id-${name} ${machine} ${name === CARRY ? "carry" : "session"}`);
    return ok(JSON.stringify([{ Config: { Labels: { "dev.nd-factory.machine": machine, "dev.nd-factory.session": id } }, State: { Running: id === RUNNING }, Image: "sha256:made" }]));
  }
  if (args[0] === "run") carrying += 1;
  if (args[0] === "rm") carrying -= 1;
  if (args.includes("session-carry")) {
    await packing();
    return ok(JSON.stringify({ first: packed("first"), rest: packed("rest") }));
  }
  return ok();
};
const exec = async (args: readonly string[]): Promise<EditorExec> => {
  calls.push(args);
  if (args.includes("cat")) {
    const body = PLAIN[String(args.at(-1)).includes("first") ? "first" : "rest"];
    return { stream: Duplex.from({ readable: Readable.from([body]), writable: new PassThrough().resume() }), kill: () => undefined };
  }
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  void buffer(stdin).then(async (body) => {
    received.push(body);
    await restoring();
    stdout.end(`${JSON.stringify(RESTORED)}\n`);
  });
  return { stream: Duplex.from({ readable: stdout, writable: stdin }).on("error", () => undefined), kill: () => void stdin.end() };
};

const setup = async (side: LinkSide): Promise<void> => {
  world = await createLinkWorld(side, [], { docker, exec, sessionParts: { containersAllowed: () => true, bundlePath: join(out, "nd-runtime.mjs") } });
};
const seal = async (signal: AbortSignal = AbortSignal.timeout(20_000), session = STOPPED) => await world.carries.seal({ facts: factsOf(session), recipients: [recipient], out, signal });
const opened = async (file: string): Promise<Buffer> => {
  const opening = new Decrypter();
  opening.addIdentity(identity);
  return Buffer.from(await opening.decrypt(new Uint8Array(await readFile(file))));
};
const open = async (): Promise<unknown> => {
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const file = join(out, "received.age");
  await writeFile(file, await encrypter.encrypt(new Uint8Array(PLAIN.first)));
  return await world.carries.open({ part: "first", file, identity, facts: factsOf(RUNNING), signal: AbortSignal.timeout(20_000) });
};
/** セッションのコンテナを止める・作り直す・消す操作 */
const touched = (): (readonly string[])[] => calls.filter(([command, ...rest]) => ["stop", "kill", "restart", "rm"].includes(String(command)) && !String(rest.at(-1)).endsWith("-carry"));

describe.each(LINK_SIDES)("%sが行う", (side) => {
  beforeEach(async () => await setup(side));

  it("止まったセッションの 2 つの分をまとめ、宛先の鍵だけで開ける暗号文を置く。一時のコンテナは残さない", async () => {
    const sealed = await seal();
    expect([await opened(sealed.first.file), await opened(sealed.rest.file)]).toEqual([PLAIN.first, PLAIN.rest]);
    expect([sealed.first.omitted, sealed.rest.omitted]).toEqual([OMITTED.first, OMITTED.rest]);
    expect(sealed.first.bytes).toBe((await readFile(sealed.first.file)).length);
    expect(carrying).toBe(0);
  });

  it("受け取ったコピーを開いて、動いているセッションを止めずに、コンテナの中の戻すコマンドへ流す", async () => {
    expect(await open()).toEqual(RESTORED);
    expect(received).toEqual([PLAIN.first]);
    expect(touched()).toEqual([]);
  });

  it("まとめている途中でやめたら、一時のコンテナが消えてから終わる", async () => {
    const abort = new AbortController();
    packing = async () => {
      abort.abort(new Error("新しい指示"));
      await vi.waitFor(() => expect(carrying).toBe(0));
    };
    await expect(seal(abort.signal)).rejects.toThrow("新しい指示");
    expect(carrying).toBe(0);
  });

  it("まとめた中身が途中で切れたら、失敗にして、一時のコンテナを残さない", async () => {
    packed = (kind) => ({ file: `/tmp/nd-carry-a1B2c3/${kind}.tar.zst`, bytes: PLAIN[kind].length + 1, omitted: [] });
    await expect(seal()).rejects.toMatchObject({ code: "failed" });
    expect(carrying).toBe(0);
  });

  it.each([
    ["動いているセッション", RUNNING],
    ["ほかのマシンのセッション", OTHERS],
  ])("%sはまとめない", async (_name, session) => {
    await expect(seal(undefined, session)).rejects.toMatchObject({ code: "failed" });
    expect(calls.filter(([command]) => command === "run")).toEqual([]);
  });

  it("一時のコンテナに、作業場所と会話ログの自分の分だけを、読むだけでマウントする。外とつながらず、Docker のソケットと認証情報を渡さない", async () => {
    await seal();
    const args = calls.find(([command]) => command === "run") ?? [];
    const names = sessionNames(STOPPED, MACHINE_ID);
    expect(args.join(" ")).toContain("--cap-drop ALL --network none");
    expect(args.filter((_, i) => args[i - 1] === "--mount")).toEqual([`type=volume,src=${names.work},dst=/work,readonly`, `type=volume,src=nd-relay,dst=/nd-relay/${STOPPED},volume-subpath=${STOPPED},readonly`]);
    expect(args.slice(-5)).toEqual(["sha256:made", "bash", "/opt/nd-session/session.sh", "hold", "1800"]);
    expect(args.join(" ")).not.toContain("docker.sock");
  });
});

describe("コンテナの部分との受け渡し", () => {
  it("コンテナの部分に、端末キーと受け取りキーの秘密鍵と Docker のソケットを渡さない", async () => {
    await setup("本体");
    /** 通り道で本体から届いた行 */
    const lines: string[] = [];
    world.part.agent = async ({ stdin, stdout, scriptPath }) => {
      stdin.on("data", (chunk: Buffer) => lines.push(chunk.toString("utf8")));
      return await containerMain(["agent"], { stdin, stdout, scriptPath, relayRoot: out, stateRoot: `${out}-state` });
    };
    await world.renew();
    expect(world.container.open()).toBe(true);
    await seal();
    expect(await open()).toEqual(RESTORED);
    const all = lines.join("");
    expect(all).toContain("carry_restore_open");
    expect(all).not.toContain(identity);
    expect(all).not.toContain("AGE-SECRET-KEY");
    const made = world.part.calls.find(([command]) => command === "run") ?? [];
    expect(made.filter((_, i) => made[i - 1] === "--mount")).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    expect(made.join(" ")).toContain("--network none");
  });

  it("仕事を名乗らないコンテナの部分には頼まず、本体で行う", async () => {
    await setup("本体");
    const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    world.part.agent = speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL - 1, jobs: ["read_approvals"] } }], sha256Hex, empty);
    await world.renew();
    expect(world.container.open()).toBe(true);
    expect(await opened((await seal()).first.file)).toEqual(PLAIN.first);
    expect(await open()).toEqual(RESTORED);
    expect(world.container.open()).toBe(true);
  });

  it("まとめている途中でコンテナの部分が切れたら、本体で始めからやり直す", async () => {
    await setup("コンテナの部分");
    let tries = 0;
    packing = async () => {
      tries += 1;
      if (tries === 1) world.part.cut();
    };
    const sealed = await seal();
    expect([await opened(sealed.first.file), await opened(sealed.rest.file)]).toEqual([PLAIN.first, PLAIN.rest]);
    expect([tries, carrying, world.container.open()]).toEqual([2, 0, false]);
  });

  it("戻している途中でコンテナの部分が切れたら、前の戻すコマンドが終わるのを待ってから、本体で始めからやり直す", async () => {
    await setup("コンテナの部分");
    let tries = 0;
    restoring = async () => {
      tries += 1;
      if (tries === 1) world.part.cut();
    };
    expect(await open()).toEqual(RESTORED);
    expect(received).toEqual([PLAIN.first, PLAIN.first]);
    const order = calls.flatMap((args) => (args.includes("session-carry-restore") ? ["restore"] : args.join(" ").includes("pgrep") ? ["await"] : []));
    expect(order).toEqual(["restore", "await", "restore"]);
    expect(touched()).toEqual([]);
  });

  it("コンテナの部分が、上限を超える長さの暗号文を返し続けたら、受けるのをやめる", async () => {
    await setup("本体");
    const jobs = ["carry_seal_open", "carry_seal_read", "carry_restore_open", "carry_restore_write", "carry_restore_read", "carry_close"];
    const data = Buffer.alloc(1_000_000).toString("base64");
    world.part.agent = replying(jobs, (method) => (method === "carry_seal_read" ? { result: { state: "data", part: "first", data } } : method.startsWith("carry_") ? { result: null } : undefined));
    await world.renew();
    await expect(seal()).rejects.toMatchObject({ code: "too_large" });
  });
});

it("前の起動が残した一時のコンテナを消す", async () => {
  await setup("本体");
  carrying = 1;
  await world.carries.sweep(STOPPED);
  expect(carrying).toBe(0);
});
