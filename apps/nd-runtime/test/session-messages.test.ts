import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { SessionMessageRequest } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCommandRunner, type CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { readRelay } from "../src/approval-triages.ts";
import type { SessionPlace } from "../src/session-approvals.ts";
import { createWithdrawableQueue, ndSessionMessageCommand, type SessionMessageCheckOutcome, type SessionMessageOutcome, sessionMessagesOf } from "../src/session-messages.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";

// 別のセッションへ指示を送る（docs/nd-factory/detail/session-messages.md）。コンテナの中の `nd-session-message` が共有の場所へ依頼を書き、
// nd ランタイムが API へ送って結果を書き戻すまで。API の判定は apps/api/test/modules/session-messages.test.ts、届いた文に付ける印は run.test.ts、会話へ渡すところは hook.test.ts が見る

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const TEXT = "#12 を次に流してください\n終わったら知らせて";

let root: string;
let relayRoot: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-session-message-")));
  relayRoot = join(root, "relay");
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), SESSION);
  await mkdir(join(relayRoot, SESSION), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const requestsDir = () => join(relayRoot, SESSION, "session-messages");
const requestNames = async () => (await readdir(requestsDir()).catch(() => [])).filter((name) => name.endsWith(".request"));

/** コマンドを打つ。`outcome` があれば、nd ランタイムの代わりに結果を書き戻す */
async function command(args: string[], over: { text?: string; outcome?: SessionMessageOutcome | SessionMessageCheckOutcome } = {}) {
  const [out, err, seen]: [string[], string[], unknown[]] = [[], [], []];
  const io = { home: root, stdin: Readable.from([over.text ?? TEXT]), out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const sleep = async () => {
    if (over.outcome === undefined) return;
    for (const name of await requestNames()) {
      seen.push(JSON.parse(await readFile(join(requestsDir(), name), "utf8")));
      await writeFile(join(requestsDir(), name.replace(/\.request$/, ".result")), JSON.stringify(over.outcome));
    }
  };
  const code = await ndSessionMessageCommand(args, io, { relayRoot, pollMs: 1, waitMs: 5, sleep });
  return { code, out: out.join("\n"), err: err.join("\n"), seen };
}

describe("コンテナの中の nd-session-message", () => {
  it("番号と名前と標準入力の文を依頼にし、受け付けたことを返す。送り元は依頼に書かない", async () => {
    const sent = await command(["S12", "--name", "ログインの改善"], { outcome: { result: "accepted" } });
    expect([sent.code, sent.err]).toEqual([0, ""]);
    expect(sent.out).toContain("S12 への指示を受け付けました");
    // 止まっている相手には、待たせることと、いつまで待つかを伝える（#3563）
    expect(sent.out).toContain("再開したら渡します。待たせるのは 24 時間");
    expect(sent.out).toContain(`--status ${(sent.seen[0] as { request_id: string }).request_id}`);
    expect(sent.seen).toEqual([{ request_id: expect.any(String), to_short_id: 12, to_name: "ログインの改善", text: TEXT }]);
    expect(await readdir(requestsDir())).toEqual([]);
  });

  it("名前の無い送り先は --no-name で指す", async () => {
    expect((await command(["S12", "--no-name"], { outcome: { result: "accepted" } })).seen).toMatchObject([{ to_name: null }]);
  });

  it("どちらもミッションのセッションでなければ送れず、理由を返す", async () => {
    const sent = await command(["S12", "--name", "開発"], { outcome: { result: "refused", reason: "not_mission" } });
    expect([sent.code, sent.out]).toEqual([1, ""]);
    expect(sent.err).toContain("どちらもミッションのセッションではない");
  });

  it("削除の途中のセッションへ送ると、送れない理由を返す", async () => {
    const sent = await command(["S12", "--name", "開発"], { outcome: { result: "refused", reason: "not_running" } });
    expect([sent.code, sent.out]).toEqual([1, ""]);
    expect(sent.err).toContain("削除の途中");
  });

  it("結果が届かなければ、届いたか分からないと返し、依頼を残さない", async () => {
    const sent = await command(["S12", "--name", "開発"]);
    expect([sent.code, sent.out]).toEqual([1, ""]);
    expect(sent.err).toContain("二重に送らないよう");
    expect(sent.err).toMatch(/--status [0-9a-f-]{36}/);
    expect(await readdir(requestsDir())).toEqual([]);
  });

  it.each<[string, string[], string]>([
    ["番号の形でない送り先", ["12", "--name", "開発"], TEXT],
    ["送り先が無い", ["--name", "開発"], TEXT],
    ["送り先が 2 つ", ["S1", "S2", "--name", "開発"], TEXT],
    ["名前が無い", ["S12"], TEXT],
    ["名前と --no-name の両方", ["S12", "--name", "開発", "--no-name"], TEXT],
    ["知らない引数", ["S12", "--name", "開発", "--force"], TEXT],
    ["空の文", ["S12", "--name", "開発"], " \n"],
    ["長すぎる文", ["S12", "--name", "開発"], "a".repeat(4_001)],
  ])("引数か文の誤りは、依頼を書かずに終了コード 2 で返す: %s", async (_name, args, text) => {
    const sent = await command(args, { text, outcome: { result: "accepted" } });
    expect([sent.code, sent.seen]).toEqual([2, []]);
    expect(sent.err).toContain("使い方");
  });

  describe("--status（#3477）", () => {
    const ID = "01890a5d-ac96-474b-8cce-000000000001";

    it("ID で指した文が渡ったかを、状態ごとに違う文で出す", async () => {
      const statuses = ["waiting", "delivered", "not_delivered", "unconfirmed", "withdrawn", "unknown"] as const;
      const outs = [];
      for (const status of statuses) {
        const read = await command(["--status", ID], { outcome: { result: "read", status } });
        expect([read.code, read.err]).toEqual([0, ""]);
        expect(read.seen).toEqual([{ request_id: expect.not.stringMatching(ID), sent_request_id: ID }]);
        expect(read.out.startsWith(`${status}: `)).toBe(true);
        outs.push(read.out);
      }
      expect(new Set(outs).size).toBe(statuses.length);
    });

    it("結果が届かないときと、サーバーが受けないときは、読めなかったと返す", async () => {
      expect(await command(["--status", ID])).toMatchObject({ code: 1, out: "" });
      expect(await command(["--status", ID], { outcome: { result: "failed", status: 404 } })).toMatchObject({ code: 1, out: "", err: expect.stringContaining("404") });
    });

    it.each([[["--status", "S12"]], [["S12", "--status", ID]], [["--status", ID, "--no-name"]]])("引数の誤りは、依頼を書かずに終了コード 2 で返す: %j", async (args) => {
      expect(await command(args, { outcome: { result: "read", status: "delivered" } })).toMatchObject({ code: 2, seen: [] });
    });
  });

  it("コンテナの外では送らない", async () => {
    await rm(join(root, ".config"), { recursive: true });
    expect(await command(["S12", "--name", "開発"], { outcome: { result: "accepted" } })).toMatchObject({ code: 1, seen: [] });
  });
});

describe("nd ランタイムが依頼を読む", () => {
  const id = (n: number) => `01890a5d-ac96-474b-8cce-${String(n).padStart(12, "0")}`;
  const item = (n: number, session_id = SESSION) => ({ request_id: id(n), session_id, to_short_id: 2, to_name: "開発", text: TEXT }) as SessionMessageRequest;

  it("送り元は依頼を読んだコンテナにし、送り元を書いた依頼は読まない", async () => {
    const { session_id: _session, ...plain } = item(1);
    const forged = item(2, "ses_01890a5d-ac96-774b-bcce-000000000009");
    const stdout = [plain, forged].map((request) => `session-messages/${request.request_id}.request\t${JSON.stringify(request)}`).join("\n");
    const place: SessionPlace = { container_id: SESSION, run: () => async () => ({ code: 0, stdout, stderr: "" }) };
    expect(sessionMessagesOf(await readRelay(place))).toEqual([item(1)]);
  });

  it("コマンドが待つのをやめて消した依頼は、後から送らない。結果を書いた依頼も、もう一度送らない", () => {
    const queue = createWithdrawableQueue<SessionMessageRequest>();
    const other = item(3, "ses_01890a5d-ac96-774b-bcce-000000000002");
    queue.replace(other.session_id, [other]);
    expect(queue.replace(SESSION, [item(1)])).toBe(true);
    expect(queue.replace(SESSION, [])).toBe(false);
    expect(queue.next()).toEqual(other);
    queue.settle(other);
    expect(queue.replace(other.session_id, [other])).toBe(false);
    expect(queue.next()).toBeNull();
  });
});

describe("runCommand: 別のセッションへの指示", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  /**
   * ミッションのセッションが 1 つ動いている docker。コンテナの中の sh は、共有の場所を一時のディレクトリにして本物を打つ。
   * 本物を打つのは共有の場所のパスを渡されたときだけ。配布物の入れ替えなどはホームの絶対パスを渡すので、打つとテストを流した環境の本物が替わる
   */
  const docker: CommandRunner = async (args, opts) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? "" : `${SESSION} running`);
    const at = args.indexOf("sh");
    if (args[0] === "exec" && at > 0 && args.some((arg) => arg.startsWith("/nd-relay/"))) return await createCommandRunner("sh", process.env)(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot)), opts);
    return { code: 1, stdout: "", stderr: "" };
  };
  const place = async (n: number) => {
    const request_id = `01890a5d-ac96-474b-8cce-${String(n).padStart(12, "0")}`;
    await mkdir(requestsDir(), { recursive: true });
    await writeFile(join(requestsDir(), `${request_id}.request`), JSON.stringify({ request_id, to_short_id: 2, to_name: "開発", text: TEXT }));
    return async () => JSON.parse(await readFile(join(requestsDir(), `${request_id}.result`), "utf8")) as unknown;
  };
  const sends = () => h!.server.paths.filter((path) => path.endsWith("/session_messages/create")).length;
  const finished = () => h!.io.err.some((line) => line.includes("session_message_sent"));

  it.each([
    [{ result: "accepted", input_id: "inp_01890a5d-ac96-774b-bcce-000000000001" }, { result: "accepted" }],
    [{ result: "refused", reason: "not_running" }, { result: "refused", reason: "not_running" }],
  ])("API へ送り、結果を送り元へ書き戻す: %j", async (result, written) => {
    h = await createStridedHarness();
    h.server.fixed.set("session_messages/create", { status: 200, body: { result, request_interval_seconds: 2 } });
    const read = await place(1);
    h.start({ sessionDocker: docker });
    await h.runUntil(finished);
    expect(await read()).toEqual(written);
    await h.runFor(30_000);
    expect(sends()).toBe(1);
    // 文と送り先の名前はログに残さない
    expect(h.io.err.join("\n")).not.toMatch(/次に流して|開発/);
  });

  it("渡ったかの依頼は、依頼を読んだコンテナを送り元にして API で読み、結果を書き戻す（#3477）", async () => {
    h = await createStridedHarness();
    h.server.fixed.set("session_messages/get", { status: 200, body: { status: "unconfirmed", request_interval_seconds: 2 } });
    const [request_id, sent_request_id] = ["01890a5d-ac96-474b-8cce-000000000007", "01890a5d-ac96-474b-8cce-000000000001"];
    await mkdir(requestsDir(), { recursive: true });
    await writeFile(join(requestsDir(), `${request_id}.request`), JSON.stringify({ request_id, sent_request_id }));
    const result = join(requestsDir(), `${request_id}.result`);
    h.start({ sessionDocker: docker });
    await h.runUntil(() => existsSync(result));
    expect(JSON.parse(await readFile(result, "utf8"))).toEqual({ result: "read", status: "unconfirmed" });
    expect(sends()).toBe(0);
  });

  it("サーバーにつながらない間は送り直し、要求を受けないサーバーなら、送れなかったと返す", async () => {
    h = await createStridedHarness();
    h.server.fixed.set("session_messages/create", { status: 404, body: { reason: "not_found" } });
    h.server.unavailable.add("session_messages/create");
    const read = await place(1);
    h.start({ sessionDocker: docker });
    await h.runUntil(() => sends() >= 2);
    expect(finished()).toBe(false);
    h.server.unavailable.clear();
    await h.runUntil(finished);
    expect(await read()).toEqual({ result: "failed", status: 404, reason: "not_found" });
  });
});
