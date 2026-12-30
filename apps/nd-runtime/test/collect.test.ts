import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COLLECT_TIMEOUT_MS,
  collectCommand,
  collectOnce,
  containerProjectsRoots,
  createCollectorContext,
  dockerContainerStates,
  sweepContainers,
  sweepOnce,
  type CollectorContext,
  type CollectResult,
  type Cursor,
  parseCollected,
} from "../src/collect.ts";
import { main } from "../src/main.ts";
import { RpcRefusal, RpcUnanswered } from "../src/rpc-peer.ts";
import { addContainerSession, collectExecs, fakeDocker, makeContainer, setTreeTimes, type FakeDocker } from "./fixtures/collector.ts";
import { jsonlLine, sampleStatus, writeStatusFile } from "./fixtures/sessions.ts";
import { fakeIo } from "./support.ts";

const sha = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-10T01:00:00Z");

let tmp: string;
let root: string;
let bundle: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-collect-")));
  root = join(tmp, "nd-relay");
  await mkdir(root);
  bundle = join(tmp, "nd-runtime.mjs");
  await writeFile(bundle, "// 配布物の見本\n");
});
afterEach(async () => {
  await chmod(root, 0o755).catch(() => undefined);
  for (const name of await readdir(root).catch(() => [] as string[])) await chmod(join(root, name), 0o755).catch(() => undefined);
  await rm(tmp, { recursive: true, force: true });
});

const ctxOf = (fake: FakeDocker): CollectorContext => createCollectorContext(fake.run, {}, bundle);
const bundleTarget = async (): Promise<string> => `/opt/nd-runtime/nd-runtime-${sha(await readFile(bundle)).slice(0, 12)}.mjs`;

/** collectCommand を直に打ち、標準出力の JSON を返す */
async function runCollect(request: unknown): Promise<{ code: number; response: CollectResult }> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const code = await collectCommand(root, Readable.from([JSON.stringify(request)]), sink);
  return { code, response: chunks.length === 0 ? (null as never) : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as CollectResult) };
}

describe("collectOnce・ensureCollectorBundle", () => {
  it("collect の exec を 1 回だけ打ち、cursors を標準入力に渡す。配布物が無いときだけ先に mkdir -p /opt/nd-runtime と cp を打つ", async () => {
    const fake = fakeDocker(root);
    const ctx = ctxOf(fake);
    const target = await bundleTarget();
    const cursors: Cursor[] = [{ container_id: "c1", path: join(root, "c1", "projects", "x.jsonl"), device: 1, inode: 2, offset: 10 }];
    const result = await collectOnce(ctx, cursors);
    expect("unavailable" in result).toBe(false);
    const execs = collectExecs(fake);
    expect(execs).toHaveLength(1);
    expect(execs[0]!.args).toEqual(["exec", "-i", "nd-relay-collector", "node", target, "collect"]);
    expect(JSON.parse(execs[0]!.input!)).toMatchObject({ op: "collect", cursors, max_bytes: 1_048_576 });
    expect(execs[0]!.timeoutMs).toBe(COLLECT_TIMEOUT_MS);
    const order = fake.calls.map((c) => c.args.slice(0, 3).join(" "));
    const mkdirAt = order.indexOf("exec nd-relay-collector mkdir");
    const cpAt = fake.calls.findIndex((c) => c.args[0] === "cp");
    const execAt = fake.calls.indexOf(execs[0]!);
    expect(fake.calls[mkdirAt]!.args).toEqual(["exec", "nd-relay-collector", "mkdir", "-p", "/opt/nd-runtime"]);
    expect(fake.calls[cpAt]!.args).toEqual(["cp", bundle, `nd-relay-collector:${target}`]);
    expect(mkdirAt).toBeLessThan(cpAt);
    expect(cpAt).toBeLessThan(execAt);

    // 2 回目は置いてあるので、mkdir と cp を打たない
    fake.calls.length = 0;
    await collectOnce(ctx, []);
    expect(fake.calls.some((c) => c.args[0] === "cp" || c.args[2] === "mkdir")).toBe(false);
    expect(collectExecs(fake)).toHaveLength(1);
  });

  it("収集コンテナにすでに配布物があれば mkdir と cp を打たない", async () => {
    const fake = fakeDocker(root);
    fake.placed.add(await bundleTarget());
    await collectOnce(ctxOf(fake), []);
    expect(fake.calls.some((c) => c.args[0] === "cp" || c.args[2] === "mkdir")).toBe(false);
  });

  it("コンテナが 0 個でも 3 個でも collect の exec は 1 回で、3 個のコンテナを返す", async () => {
    const fake = fakeDocker(root);
    const ctx = ctxOf(fake);
    const empty = await collectOnce(ctx, []);
    expect(collectExecs(fake)).toHaveLength(1);
    expect((empty as CollectResult).containers).toEqual([]);
    for (const id of ["c1", "c2", "c3"]) await makeContainer(root, id, { dockerId: `d-${id}` });
    const three = await collectOnce(ctx, []);
    expect(collectExecs(fake)).toHaveLength(2);
    expect((three as CollectResult).containers.map((c) => c.container_id)).toEqual(["c1", "c2", "c3"]);
  });

  it("収集コンテナが無ければ not_used、止まっていれば not_running、docker が無ければ docker_unavailable を返し、collect を打たない", async () => {
    for (const [collector, expected] of [
      ["missing", { unavailable: "not_used" }],
      ["stopped", { unavailable: "not_running", failure: "stopped" }],
      ["no-docker", { unavailable: "docker_unavailable" }],
    ] as const) {
      const fake = fakeDocker(root, { collector });
      expect(await collectOnce(ctxOf(fake), [])).toEqual(expected);
      expect(collectExecs(fake)).toHaveLength(0);
    }
  });

  it("docker のデーモンにつながらなければ docker_unavailable", async () => {
    const ctx = createCollectorContext(async () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }), {}, bundle);
    expect(await collectOnce(ctx, [])).toEqual({ unavailable: "docker_unavailable" });
  });

  it("collect の exec が失敗した・打ち切った・出力の形が違うときは、失敗の種類を添えて not_running を返す", async () => {
    const fake = fakeDocker(root);
    fake.failExec = true;
    expect(await collectOnce(ctxOf(fake), [])).toEqual({ unavailable: "not_running", failure: "exec" });
    fake.failExec = false;
    fake.badOutput = true;
    expect(await collectOnce(ctxOf(fake), [])).toEqual({ unavailable: "not_running", failure: "output" });
    const timedOut = createCollectorContext(
      async (args) => {
        if (args[0] === "inspect") return { code: 0, stdout: "true\n", stderr: "" };
        if (args[1] === "-i") throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        return { code: 0, stdout: "", stderr: "" };
      },
      {},
      bundle,
    );
    expect(await collectOnce(timedOut, [])).toEqual({ unavailable: "not_running", failure: "timed_out" });
  });

  /** 開いている通り道が、`collect` に決まった答えを返すか、失敗を投げる */
  const throughPart = async (collect: () => Promise<unknown>) =>
    await collectOnce({ ...ctxOf(fakeDocker(root)), part: { open: () => true, replaced: () => true, opening: () => false, collect: async (request) => parseCollected(request, await collect()) } }, []);

  it.each([
    ["時間切れ", new RpcUnanswered("timed_out"), "timed_out"],
    ["断られた", new RpcRefusal(-32602, "引数の形が違います"), "refused"],
    ["ほかの失敗", new Error("/home/example/secret"), "error"],
  ])("通り道が開いていて収集が%sとき、種類だけを返し、誤りの文を返さない（#3172）", async (_, error, failure) => {
    expect(await throughPart(() => Promise.reject(error))).toEqual({ unavailable: "not_running", failure });
  });

  it("応答の全体の形が違えば output を返す（#3172）", async () => {
    expect(await throughPart(async () => ({ op: "sweep", removed: [] }))).toEqual({ unavailable: "not_running", failure: "output" });
    expect(await throughPart(async () => ({ op: "collect" }))).toEqual({ unavailable: "not_running", failure: "output" });
  });

  it("1 つのセッションの置き場の応答の形が合わなくても、合わない件だけを外し、ほかのセッションを返す。外した置き場は、消えたとせず読めないとする（#3172）", async () => {
    const place = (container_id: string) => ({ container_id, container_json: true, container_name: null, changed_at: 1, docker_container_id: `d-${container_id}` });
    const session = (container_id: string) => ({ container_id, file: { session_id: `w-${container_id}` }, subagents: [] });
    const message = (container_id: string, session_id: string) => ({ container_id, session_id, phase: "busy", message: null, handed: null });
    const answer = {
      op: "collect",
      containers: [place("c1"), { ...place("c2"), changed_at: "昨日" }, place("c3")],
      sessions: [session("c1"), { ...session("c2"), subagents: null }, session("c3")],
      statuses: [],
      reads: [],
      questions: [],
      messages: [message("c1", "w-c1"), message("c3", "形の違う ID"), message("c3", "w-c3")],
    };
    expect(await throughPart(async () => answer)).toEqual({
      ...answer,
      containers: [place("c1"), { container_id: "c2", container_json: false, container_name: null, changed_at: null }, place("c3")],
      sessions: [session("c1"), session("c3"), { container_id: "c2", skipped: "unreadable" }, { container_id: "c3", skipped: "unreadable" }],
      messages: [message("c1", "w-c1"), message("c3", "w-c3")],
    });
  });

  it("文の置き場に会話の ID の形でない名前のファイルがあっても、すべてのセッションを集める（#3172）", async () => {
    for (const id of ["c1", "c2"]) await addContainerSession(await makeContainer(root, id, { dockerId: `d-${id}` }), `w-${id}`, { content: jsonlLine(1) });
    await mkdir(join(root, "c1", "messages"), { recursive: true });
    for (const name of ["w-c1.busy", "形の違う ID.busy"]) await writeFile(join(root, "c1", "messages", name), "1");
    const result = (await collectOnce(ctxOf(fakeDocker(root)), [])) as CollectResult;
    expect(result.sessions.map((s) => s.container_id)).toEqual(["c1", "c2"]);
    expect(result.sessions.some((s) => "skipped" in s)).toBe(false);
    expect(result.messages?.map((m) => m.session_id)).toEqual(["w-c1"]);
  });

  it("収集コンテナの名前を環境変数 ND_RUNTIME_COLLECTOR で変えられる", async () => {
    const fake = fakeDocker(root, { collector: "missing" });
    await collectOnce(createCollectorContext(fake.run, { ND_RUNTIME_COLLECTOR: "my-collector" }, bundle), []);
    expect(fake.calls[0]!.args).toEqual(["inspect", "--format", "{{.State.Running}}", "my-collector"]);
  });
});

describe("dockerContainerStates", () => {
  it("ID ごとに running と paused と、それ以外をまとめた stopped を返す", async () => {
    const fake = fakeDocker(root, { ps: ["a1 running", "b2 exited", "c3 created", "d4 paused"] });
    const states = await dockerContainerStates(ctxOf(fake));
    expect([...(states ?? new Map())]).toEqual([
      ["a1", "running"],
      ["b2", "stopped"],
      ["c3", "stopped"],
      ["d4", "paused"],
    ]);
    expect(fake.calls[0]!.args).toEqual(["ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.State}}"]);
  });

  it("コンテナが 0 個なら空、docker が無ければ null", async () => {
    expect((await dockerContainerStates(ctxOf(fakeDocker(root))))?.size).toBe(0);
    expect(await dockerContainerStates(ctxOf(fakeDocker(root, { collector: "no-docker" })))).toBeNull();
  });
});

describe("collectCommand", () => {
  it("hook が受け取った文が、置いた後の会話ログに載ったかを返す。前に載った同じ文と、置き場の外の会話ログでは、載ったとしない（#841）", async () => {
    const container = await makeContainer(root, "c1");
    const { id, dir } = container;
    const text = "（nd-factory のフロントから ops が送った）\n\"続けて\" と答えて";
    const row = `${JSON.stringify({ type: "user", message: { role: "user", content: `Stop hook blocking error from command "Stop": ${text}\n` } })}\n`;
    const log = await addContainerSession(container, "w-org", { content: row });
    const fileOf = (kind: string): string => join(dir, "messages", `w-org.${kind}`);
    await mkdir(join(dir, "messages"));
    await writeFile(fileOf("idle"), "1");
    const message = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text };
    await runCollect({ op: "message", container_id: id, session_id: "w-org", message });
    await rename(fileOf("message"), fileOf("handed"));
    const landed = async () => (await runCollect({ op: "collect", cursors: [], max_bytes: 1 })).response.messages?.[0]?.landed;
    expect(await landed()).toBe(false);
    // 確認の画面で止まっている間は、queue-operation の行だけが載る（#903）
    await appendFile(log, `${JSON.stringify({ type: "queue-operation", operation: "enqueue", content: `Stop hook blocking error: ${text}` })}\n`);
    expect(await landed()).toBe(false);
    await appendFile(log, row);
    expect(await landed()).toBe(true);
    const outside = join(tmp, "outside.jsonl");
    await writeFile(outside, row);
    await writeFile(fileOf("log"), JSON.stringify({ input_id: message.input_id, path: outside, offset: 0 }));
    expect(await landed()).toBe(false);
  });

  it("Claude Code が山かっこの語の前に \\ を足して会話ログに書いても載ったとし、違う文だけが載ったときは載ったとしない（#1418）", async () => {
    const container = await makeContainer(root, "c1");
    const { id, dir } = container;
    const sent = (body: string) => `（nd-factory のフロントから ops が送った）\n「流し始めました: ${body}」の形で答えて`;
    const rowOf = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: `Stop hook blocking error from command "Stop": ${text}\n` } })}\n`;
    const log = await addContainerSession(container, "w-org", { content: "" });
    const fileOf = (kind: string): string => join(dir, "messages", `w-org.${kind}`);
    await mkdir(join(dir, "messages"));
    await writeFile(fileOf("idle"), "1");
    await runCollect({ op: "message", container_id: id, session_id: "w-org", message: { input_id: "inp_0190a0b0-0000-7000-8000-000000000002", text: sent("<status>") } });
    await rename(fileOf("message"), fileOf("handed"));
    const landed = async () => (await runCollect({ op: "collect", cursors: [], max_bytes: 1 })).response.messages?.[0]?.landed;
    await appendFile(log, rowOf(sent("<state>")));
    expect(await landed()).toBe(false);
    await appendFile(log, rowOf(sent("<\\status>")));
    expect(await landed()).toBe(true);
  });

  it("2 つのコンテナの 3 つのセッションファイル・status・cursors の増えた分を、コンテナの ID と container.json の名前を付けて返す", async () => {
    const c1 = await makeContainer(root, "c1-aaaaaa", { name: "開発 1", dockerId: "d1" });
    const c2 = await makeContainer(root, "c2-bbbbbb", { name: "開発 2", dockerId: "d2" });
    const head = jsonlLine(1, 3_000) + jsonlLine(2, 10);
    const added = jsonlLine(3);
    const p1 = await addContainerSession(c1, "w-org", { content: head + added });
    await addContainerSession(c1, "w-impl", { role: "conductor", content: jsonlLine(4) });
    const p3 = await addContainerSession(c2, "w-org2", { content: jsonlLine(5) });
    await writeStatusFile(c1.dir, "w-org", sampleStatus());
    await writeStatusFile(c2.dir, "w-org2", sampleStatus({ effort: "low" }));
    const st = await stat(p1);
    const offset = Buffer.byteLength(head);
    const { code, response } = await runCollect({
      op: "collect",
      cursors: [
        { container_id: c1.id, path: p1, device: st.dev, inode: st.ino, offset },
        { container_id: c2.id, path: p3, device: 0, inode: 0, offset: 0 },
      ],
      max_bytes: 1_048_576,
    });
    expect(code).toBe(0);
    expect(response.containers).toEqual([
      expect.objectContaining({ container_id: c1.id, container_json: true, container_name: "開発 1", docker_container_id: "d1" }),
      expect.objectContaining({ container_id: c2.id, container_json: true, container_name: "開発 2", docker_container_id: "d2" }),
    ]);
    const files = response.sessions.map((s) => ("file" in s ? [s.container_id, s.file["session_id"], s.file["role"]] : s));
    expect(files).toEqual([
      [c1.id, "w-impl", "conductor"],
      [c1.id, "w-org", "organizer"],
      [c2.id, "w-org2", "organizer"],
    ]);
    expect(response.statuses.map((s) => [s.container_id, s.session_id])).toEqual([
      [c1.id, "w-org"],
      [c2.id, "w-org2"],
    ]);
    expect(response.reads).toHaveLength(2);
    const first = response.reads[0]!;
    expect(Buffer.from(first.body, "base64").toString("utf8")).toBe(added);
    expect(first).toMatchObject({ path: p1, offset, size: Buffer.byteLength(head + added), device: st.dev, inode: st.ino });
    const original = Buffer.from(head + added);
    expect(first.prev_tail_sha256).toBe(sha(original.subarray(offset - 4_096, offset)));
    expect(Buffer.from(response.reads[1]!.body, "base64").toString("utf8")).toBe(jsonlLine(5));
    expect(response.reads[1]!.prev_tail_sha256).toBe("");
  });

  it("cursors の同一性が会話ログと違えば本文を返さず、同一性が 0（ホストがまだ知らない）なら送信済みの位置から読む", async () => {
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const path = await addContainerSession(c1, "w-1", { content: jsonlLine(1) + jsonlLine(2) });
    const st = await stat(path);
    const offset = Buffer.byteLength(jsonlLine(1));
    const { response } = await runCollect({
      op: "collect",
      cursors: [{ container_id: "c1", path, device: st.dev, inode: st.ino + 1, offset }],
      max_bytes: 1_048_576,
    });
    expect(response.reads[0]).toMatchObject({ body: "", inode: st.ino, size: Buffer.byteLength(jsonlLine(1) + jsonlLine(2)) });
    const unknown = await runCollect({ op: "collect", cursors: [{ container_id: "c1", path, device: 0, inode: 0, offset }], max_bytes: 1_048_576 });
    expect(Buffer.from(unknown.response.reads[0]!.body, "base64").toString("utf8")).toBe(jsonlLine(2));
  });

  it("changed_since を渡すと、その時刻から後に書かれた会話ログの大きさと時刻を、本文を付けずにコンテナごとに返す", async () => {
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    await makeContainer(root, "c2", { dockerId: "d2" });
    const path = await addContainerSession(c1, "w-new", { content: jsonlLine(1) });
    await setTreeTimes(await addContainerSession(c1, "w-old", { content: jsonlLine(2) }), 1_000);
    await setTreeTimes(path, 5_000);
    const { response } = await runCollect({ op: "collect", cursors: [], max_bytes: 1_048_576, changed_since: 5_000 });
    expect(response.changed_logs).toEqual([
      { container_id: "c1", logs: [{ path, size: Buffer.byteLength(jsonlLine(1)), modified_at: 5_000, created_at: expect.any(Number) as number }] },
      { container_id: "c2", logs: [] },
    ]);
    const without = await runCollect({ op: "collect", cursors: [], max_bytes: 1_048_576 });
    expect(without.response.changed_logs).toBeUndefined();
  });

  it("accounts/<名前>/projects の下の会話ログも読む", async () => {
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    await mkdir(join(c1.dir, "accounts", "a1", "projects", "p"), { recursive: true });
    const path = join(c1.dir, "accounts", "a1", "projects", "p", "s.jsonl");
    await addContainerSession(c1, "w-acc", { transcriptPath: path, content: jsonlLine(1) });
    const { response } = await runCollect({ op: "collect", cursors: [{ container_id: "c1", path, device: 0, inode: 0, offset: 0 }], max_bytes: 1_048_576 });
    expect(response.sessions.every((s) => "file" in s)).toBe(true);
    expect(Buffer.from(response.reads[0]!.body, "base64").toString("utf8")).toBe(jsonlLine(1));
  });

  it("合計が max_bytes を超える手前で止め、cursors の先の会話ログから読む", async () => {
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const a = await addContainerSession(c1, "w-a", { content: jsonlLine(1, 100) });
    const b = await addContainerSession(c1, "w-b", { content: jsonlLine(2, 100) });
    const size = Buffer.byteLength(jsonlLine(1, 100));
    const { response } = await runCollect({
      op: "collect",
      cursors: [
        { container_id: "c1", path: b, device: 0, inode: 0, offset: 0 },
        { container_id: "c1", path: a, device: 0, inode: 0, offset: 0 },
      ],
      max_bytes: size + 10,
    });
    expect(response.reads.map((r) => r.path)).toEqual([b]);
  });

  it("ほかのコンテナの projects を指すもの・リンク・外を指すもの・コンテナの ID が違うものを読まない", async () => {
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const c2 = await makeContainer(root, "c2", { dockerId: "d2" });
    const other = join(c2.projects, "-work-app", "secret.jsonl");
    await writeFile(other, jsonlLine(9));
    const link = join(c1.projects, "-work-app", "ln.jsonl");
    await symlink(other, link);
    const outside = join(tmp, "outside.jsonl");
    await writeFile(outside, jsonlLine(8));
    await addContainerSession(c1, "w-other", { transcriptPath: other });
    await addContainerSession(c1, "w-link", { transcriptPath: link });
    await addContainerSession(c1, "w-out", { transcriptPath: outside });
    await addContainerSession(c1, "w-mismatch", { content: jsonlLine(1), containerId: "c2" });
    const notes = join(c1.projects, "-work-app", "notes.txt");
    await writeFile(notes, jsonlLine(7));
    await addContainerSession(c1, "w-txt", { transcriptPath: notes });
    await addContainerSession(c1, "w-ok", { content: jsonlLine(2) });
    const { response } = await runCollect({
      op: "collect",
      cursors: [
        { container_id: "c1", path: other, device: 0, inode: 0, offset: 0 },
        { container_id: "c1", path: link, device: 0, inode: 0, offset: 0 },
      ],
      max_bytes: 1_048_576,
    });
    const c1Sessions = response.sessions.filter((s) => s.container_id === "c1");
    expect(c1Sessions.filter((s) => "file" in s).map((s) => ("file" in s ? s.file["session_id"] : null))).toEqual(["w-ok"]);
    // c2 の projects を指すもの・c2 を指すリンク・ボリュームの外は outside_volume、ID の違い・.jsonl でないものは rejected_path
    expect(c1Sessions.filter((s) => "skipped" in s).map((s) => ("skipped" in s ? s.skipped : null)).sort()).toEqual([
      "outside_volume",
      "outside_volume",
      "outside_volume",
      "rejected_path",
      "rejected_path",
    ]);
    // ほかのコンテナの会話ログとリンクを cursors で頼まれても読まない
    expect(response.reads).toEqual([]);
  });

  it("1 つのコンテナのディレクトリを読めなくても、ほかのコンテナの分は返す", async () => {
    if (process.getuid?.() === 0) return; // root は権限を越えて読めるので確かめられない
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const c2 = await makeContainer(root, "c2", { dockerId: "d2" });
    await addContainerSession(c1, "w-1", { content: jsonlLine(1) });
    const p2 = await addContainerSession(c2, "w-2", { content: jsonlLine(2) });
    await chmod(join(c1.dir, "sessions"), 0o000);
    const { response } = await runCollect({ op: "collect", cursors: [{ container_id: "c2", path: p2, device: 0, inode: 0, offset: 0 }], max_bytes: 1_048_576 });
    await chmod(join(c1.dir, "sessions"), 0o755);
    expect(response.sessions).toEqual([{ container_id: "c1", skipped: "unreadable" }, expect.objectContaining({ container_id: "c2" })]);
    expect(Buffer.from(response.reads[0]!.body, "base64").toString("utf8")).toBe(jsonlLine(2));
  });

  it("サブエージェントの会話ログの置き場を読めなければ、読めなかったと返し、会話は残す", async () => {
    if (process.getuid?.() === 0) return; // root は権限を越えて読めるので確かめられない
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const body = await addContainerSession(c1, "w-1", { content: jsonlLine(1) });
    const dir = join(body.slice(0, -".jsonl".length), "subagents");
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o000);
    const { response } = await runCollect({ op: "collect", cursors: [], max_bytes: 1_048_576 });
    await chmod(dir, 0o755);
    expect(response.sessions).toMatchObject([{ container_id: "c1", subagents: [] }]);
    expect(response.statuses).toEqual([{ container_id: "c1", session_id: "w-1", skipped: "unreadable" }]);
  });

  it("cursors の 1 つの会話ログを読めなくても、その会話ログだけを飛ばし、ほかのコンテナの分は返す", async () => {
    if (process.getuid?.() === 0) return; // root は権限を越えて読めるので確かめられない
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const c2 = await makeContainer(root, "c2", { dockerId: "d2" });
    const p1 = await addContainerSession(c1, "w-1", { content: jsonlLine(1) });
    const p2 = await addContainerSession(c2, "w-2", { content: jsonlLine(2) });
    // 属性は取れるが、読む権限が無い
    await chmod(p1, 0o000);
    const { code, response } = await runCollect({
      op: "collect",
      cursors: [
        { container_id: "c1", path: p1, device: 0, inode: 0, offset: 0 },
        { container_id: "c2", path: p2, device: 0, inode: 0, offset: 0 },
      ],
      max_bytes: 1_048_576,
    });
    await chmod(p1, 0o644);
    expect(code).toBe(0);
    expect(response.reads.map((r) => r.path)).toEqual([p2]);
    expect(Buffer.from(response.reads[0]!.body, "base64").toString("utf8")).toBe(jsonlLine(2));
  });

  it("会話ログと共有ディレクトリに書かない", async () => {
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p = await addContainerSession(c1, "w-1", { content: jsonlLine(1) });
    await writeStatusFile(c1.dir, "w-1", sampleStatus());
    const snapshot = async (): Promise<string> => {
      const parts: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const name of (await readdir(dir)).sort()) {
          const path = join(dir, name);
          const info = await stat(path);
          if (info.isDirectory()) await walk(path);
          else parts.push(`${path}:${info.size}:${info.mtimeMs}:${sha(await readFile(path))}`);
        }
      };
      await walk(root);
      return parts.join("\n");
    };
    const before = await snapshot();
    await runCollect({ op: "collect", cursors: [{ container_id: "c1", path: p, device: 0, inode: 0, offset: 0 }], max_bytes: 1_048_576 });
    expect(await snapshot()).toBe(before);
  });

  it("形の違う入力は終了コード 2 で、何も書かない", async () => {
    const { code, response } = await runCollect({ op: "collect" });
    expect(code).toBe(2);
    expect(response).toBeNull();
  });
});

describe("containerProjectsRoots", () => {
  it("projects と accounts/a1/projects の 2 つを返し、リンクの accounts/a2 と形の外の名前を返さない", async () => {
    const c1 = await makeContainer(root, "c1");
    await mkdir(join(c1.dir, "accounts", "a1", "projects"), { recursive: true });
    await mkdir(join(c1.dir, "accounts", "Bad Name", "projects"), { recursive: true });
    await mkdir(join(tmp, "elsewhere", "projects"), { recursive: true });
    await symlink(join(tmp, "elsewhere"), join(c1.dir, "accounts", "a2"));
    expect(await containerProjectsRoots(root, "c1")).toEqual([join(c1.dir, "projects"), join(c1.dir, "accounts", "a1", "projects")]);
  });

  it("accounts が無ければ projects だけ", async () => {
    const c1 = await makeContainer(root, "c1");
    await rm(join(c1.dir, "accounts"), { recursive: true });
    expect(await containerProjectsRoots(root, "c1")).toEqual([join(c1.dir, "projects")]);
  });
});

describe("sweepContainers・sweepOnce", () => {
  it("container.json のコンテナが並びに無く、どのファイルも 30 日を過ぎたディレクトリだけを消す", async () => {
    const gone = await makeContainer(root, "gone", { dockerId: "d-gone" });
    const young = await makeContainer(root, "young", { dockerId: "d-young" });
    const listed = await makeContainer(root, "listed", { dockerId: "d-listed" });
    const noJson = await makeContainer(root, "nojson");
    for (const c of [gone, young, listed, noJson]) await writeFile(join(c.projects, "-work-app", "s.jsonl"), jsonlLine(1));
    for (const c of [gone, young, listed, noJson]) await setTreeTimes(c.dir, NOW - 30 * DAY - 1);
    // 29 日 23 時間のファイルを 1 つ持つ
    await setTreeTimes(join(young.projects, "-work-app", "s.jsonl"), NOW - 30 * DAY + 3_600_000);
    const removed = await sweepContainers(root, new Set(["d-listed"]), NOW);
    expect(removed).toEqual(["gone"]);
    expect((await readdir(root)).sort()).toEqual(["listed", "nojson", "young"]);
  });

  it("30 日ちょうどのファイルは残し、それを過ぎたら消す", async () => {
    const c = await makeContainer(root, "c", { dockerId: "d" });
    await setTreeTimes(c.dir, NOW - 30 * DAY);
    expect(await sweepContainers(root, new Set(), NOW)).toEqual([]);
    expect(await sweepContainers(root, new Set(), NOW + 1)).toEqual(["c"]);
  });

  it("projects の中のリンクの先を消さない", async () => {
    const c = await makeContainer(root, "c", { dockerId: "d" });
    const keep = join(tmp, "keep");
    await mkdir(keep);
    await writeFile(join(keep, "important.jsonl"), jsonlLine(1));
    await symlink(keep, join(c.projects, "link"));
    await setTreeTimes(c.dir, NOW - 31 * DAY);
    expect(await sweepContainers(root, new Set(), NOW)).toEqual(["c"]);
    expect(await readFile(join(keep, "important.jsonl"), "utf8")).toBe(jsonlLine(1));
  });

  it("sweepOnce は docker ps の ID を渡して消したコンテナを返し、前の成功から 24 時間たっていなければ何もしない", async () => {
    const c = await makeContainer(root, "gone", { dockerId: "d-gone" });
    await makeContainer(root, "alive", { dockerId: "d-alive" });
    await setTreeTimes(root, NOW - 31 * DAY);
    const fake = fakeDocker(root, { ps: ["d-alive exited"] });
    const ctx = ctxOf(fake);
    expect(await sweepOnce(ctx, NOW, NOW - DAY + 1)).toBeNull();
    expect(fake.calls).toEqual([]);
    expect(await sweepOnce(ctx, NOW, NOW - DAY)).toEqual(["gone"]);
    const exec = collectExecs(fake)[0]!;
    expect(JSON.parse(exec.input!)).toEqual({ op: "sweep", docker_ids: ["d-alive"], now: NOW });
    expect(await readdir(root)).toEqual(["alive"]);
    expect(c.id).toBe("gone");
    expect(await sweepOnce(ctx, NOW, null)).toEqual([]);
  });

  it("docker を使えなければ null を返す", async () => {
    expect(await sweepOnce(ctxOf(fakeDocker(root, { collector: "no-docker" })), NOW, null)).toBeNull();
  });
});

describe("main collect", () => {
  it("collect は root でも動き、/nd-relay の中身を標準出力に返す", async () => {
    await makeContainer(root, "c1", { dockerId: "d1" });
    const out: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        out.push(chunk);
        callback();
      },
    });
    const fake = fakeIo({ home: tmp, stdin: JSON.stringify({ op: "collect", cursors: [], max_bytes: 1024 }) });
    expect(await main(["collect"], {}, { io: fake.io, uid: 0, relayRoot: root, stdout: sink })).toBe(0);
    expect(JSON.parse(Buffer.concat(out).toString("utf8")).containers[0].container_id).toBe("c1");
  });

  it("/nd-relay の無い所の collect は終了コード 2", async () => {
    const fake = fakeIo({ home: tmp, stdin: "{}" });
    expect(await main(["collect"], {}, { io: fake.io, uid: 0, relayRoot: join(tmp, "missing") })).toBe(2);
    expect(fake.err.join("\n")).toContain("nd-relay");
  });
});

describe("実行の会話の会話ログを読む（#1458）", () => {
  it("コンテナの会話ログの置き場の下の会話ログを、offset から最後の改行まで読む。無ければ gone、上へたどるパスとリンクは outside", async () => {
    await mkdir(join(root, "ses_a", "projects", "-work-x"), { recursive: true });
    await writeFile(join(root, "ses_a", "projects", "-work-x", "t1.jsonl"), "one\ntwo\nthr");
    const read = async (path: string, offset = 0, container_id = "ses_a") => (await runCollect({ op: "talk", container_id, path, offset })).response as unknown as { body: string; missing?: string };
    expect(Buffer.from((await read("-work-x/t1.jsonl")).body, "base64").toString()).toBe("one\ntwo\n");
    expect(Buffer.from((await read("-work-x/t1.jsonl", 4)).body, "base64").toString()).toBe("two\n");
    expect(await read("-work-x/t1.jsonl", 8)).toEqual({ op: "talk", body: "" });
    expect(await read("-work-x/none.jsonl")).toEqual({ op: "talk", body: "", missing: "gone" });
    expect(await read("-work-x/t1.jsonl", 0, "ses_other")).toEqual({ op: "talk", body: "", missing: "outside" });
    await writeFile(join(tmp, "secret.jsonl"), "secret\n");
    await symlink(join(tmp, "secret.jsonl"), join(root, "ses_a", "projects", "-work-x", "link.jsonl"));
    expect(await read("-work-x/link.jsonl")).toEqual({ op: "talk", body: "", missing: "outside" });
    // 形の違うパスは、要求の形の誤りとして読まない
    expect((await runCollect({ op: "talk", container_id: "ses_a", path: "../x/t1.jsonl", offset: 0 })).code).toBe(2);
  });
});
