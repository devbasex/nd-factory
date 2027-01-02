import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCommandRunner, type CommandRunner } from "../src/command.ts";
import { type DiagnosisOutcome, diagnosisAsksOf, ndDiagnoseCommand } from "../src/diagnosis.ts";
import { type LogRange, readDiagnosedStatus, readShownLines } from "../src/diagnosis-reading.ts";
import type { Io } from "../src/io.ts";
import { openLog, type RuntimeLogger } from "../src/logs.ts";
import { writeState } from "../src/state.ts";
import { pauseCommand, statusCommand, writeRuntimeStatus } from "../src/status.ts";
import { createHarness, readRunState, type Harness } from "./fixtures/run-harness.ts";
import { fakeIo, MACHINE_ID, TOKEN } from "./support.ts";

// セッションの中から nd ランタイムのログと状態を読む（docs/nd-factory/runtime-log-reading.md の「確かめるテスト」）

const MINE = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const OTHER = "ses_01890a5d-ac96-774b-bcce-0000000000b2";
const REQUEST_ID = "01890a5d-ac96-474b-8cce-000000000001";

let root: string;
let dir: string;
let relayRoot: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-diagnosis-")));
  dir = join(root, "state");
  relayRoot = join(root, "relay");
  await mkdir(join(dir, "logs"), { recursive: true });
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), MINE);
  await mkdir(join(relayRoot, MINE, "diagnosis"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** ログの 1 行。時刻は 2026-12-09 か 10 の「日T時:分」で渡す */
const line = (at: string, msg: string, fields: Record<string, unknown> = {}): string =>
  JSON.stringify({ level: "warn", time: `2026-12-${at}:00.000Z`, ...fields, request_id: "run-4242", fn: "nd-runtime", endpoint: "run", msg });

/** 行を日付ごとのファイルに置く */
async function place(lines: readonly string[]): Promise<void> {
  await rm(join(dir, "logs"), { recursive: true, force: true });
  await mkdir(join(dir, "logs"), { recursive: true });
  for (const date of ["2026-12-09", "2026-12-10"]) {
    const ofDate = lines.filter((text) => text.includes(`"time":"${date}`));
    if (ofDate.length > 0) await writeFile(join(dir, "logs", `nd-runtime-${date}.log`), `${ofDate.join("\n")}\n`);
  }
}

const RANGE: LogRange = { since: "2026-12-09T00:00:00.000Z", until: "2026-12-11T00:00:00.000Z", kinds: [] };
const read = async (range: Partial<LogRange> = {}, hidden: readonly string[] = []) => await readShownLines(dir, { ...RANGE, ...range }, { containerId: MINE, hidden });
const names = async (range: Partial<LogRange> = {}): Promise<string[]> => (await read(range)).lines.map(({ name }) => name);

describe("出す行を選ぶ", () => {
  it("日付をまたいで、頼んだ期間（始まりを含み、終わりを含まない）と種類の行だけを古い順に返す", async () => {
    await place([line("09T22:59", "paused"), line("09T23:00", "wake_connected"), line("09T23:30", "run_started"), line("10T00:10", "wake_closed", { reason: "closed" }), line("10T01:00", "wake_connected")]);
    const range = { since: "2026-12-09T23:00:00.000Z", until: "2026-12-10T01:00:00.000Z" };
    expect(await names(range)).toEqual(["wake_connected", "run_started", "wake_closed"]);
    expect(await names({ ...range, kinds: ["wake"] })).toEqual(["wake_connected", "wake_closed"]);
    expect(await names({ ...range, kinds: ["wake", "service"] })).toHaveLength(3);
  });

  it("4 つの場面の種類と理由を、項目ごと返す", async () => {
    const scenes: [string, Record<string, unknown>][] = [
      ["send_failed", { kind: "heartbeat", reason: "503", status: 503, api_reason: "unavailable", signed: true, since: "2026-12-10T00:00:00.000Z", failures: 9 }],
      ["send_recovered", { kind: "heartbeat", since: "2026-12-10T00:00:00.000Z", lasted_ms: 300_000, failures: 10 }],
      ["chunks_held", { session_id: MINE, reason: "queued", since: "2026-12-10T00:00:00.000Z", lasted_ms: 89_000, ended: true }],
      ["wake_closed", { reason: "closed", connected_ms: 1_000, close_code: 1006 }],
      ["runtime_rolled_back", { from: "2.0.0", to: "1.0.0", reason: "new_not_started" }],
      ["run_start_failed", { version: "2.0.0", step: "state", error: "ENOENT" }],
      ["storage_unmeasured", { reason: "slow", last_measured_at: null, step: "vdisk" }],
      ["session_start_trouble", { session_id: MINE, step: "clone", problem: "clone_failed", text: "fatal: not found", relaunched: false }],
      ["session_instruction_failed", { session_id: MINE, instruction: "stop", step: "stop", problem: "stop_failed", text: "", relaunched: false }],
    ];
    await place(scenes.map(([name, fields], i) => line(`10T00:1${i}`, name, fields)));
    expect((await read()).lines.map(({ name, fields }) => [name, fields])).toEqual(scenes);
  });

  const OTHERS = [
    line("10T00:01", "session_start_trouble", { session_id: OTHER, step: "clone", problem: "clone_failed", text: "other-project" }),
    line("10T00:02", "send_failed", { kind: "chunk", session_id: OTHER, reason: "503" }),
    line("10T00:02", "chunks_held", { session_id: OTHER, reason: "queued", lasted_ms: 89_000 }),
    // どのセッションの分か分からない要求と、ほかのセッションの数が入る行
    line("10T00:03", "send_failed", { kind: "chunk", reason: "503" }),
    line("10T00:04", "containers_swept", { count: 3 }),
    line("10T00:05", "storage_decision", { session_id: "", kind: "worktree" }),
    // 全体の行に、ほかのセッションの ID が紛れた
    line("10T00:06", "paused", { session_id: OTHER }),
  ];
  const OWN = [line("10T00:00", "run_started", { version: "1.0.0" }), line("10T00:07", "message_not_delivered", { session_id: MINE, reason: "closed" })];

  it("ほかのセッションの行があっても、無いログと 1 文字も違わないものを返す", async () => {
    await place([...OWN, ...OTHERS]);
    const mixed = JSON.stringify(await read());
    await place(OWN);
    expect(mixed).toBe(JSON.stringify(await read()));
    expect(mixed).toContain("message_not_delivered");
    expect(mixed).not.toContain(OTHER);
  });

  it("会話の送信が途切れた行は、種類 connection で自分のセッションの分だけを返す", async () => {
    await place([line("10T00:01", "chunks_held", { session_id: MINE, reason: "backoff" }), line("10T00:02", "chunks_held", { session_id: OTHER, reason: "queued" }), ...OWN]);
    expect((await read({ kinds: ["connection"] })).lines).toMatchObject([{ name: "chunks_held", fields: { session_id: MINE, reason: "backoff" } }]);
  });

  it("食い違いの照らしの行は、種類 front で自分のセッションの分だけを返し、ほかのセッションの数を返さない", async () => {
    const counts = { target: "talk", reason: "result_missing", found: 1, fixed: 0, asked: 0, noticed: 0, lasted_ms: 600_000 };
    await place([line("10T00:00", "front_checked", { session_id: MINE, ...counts }), line("10T00:01", "front_checked", { session_id: OTHER, ...counts, found: 4242 }), line("10T00:02", "run_started")]);
    expect(await read({ kinds: ["front"] })).toMatchObject({ lines: [{ kind: "front", name: "front_checked", fields: { session_id: MINE, ...counts } }] });
    expect(JSON.stringify(await read({ kinds: ["front"] }))).not.toMatch(new RegExp(`${OTHER}|4242`));
  });

  it("ほかのセッションの行が上限より多く残っていても、続きがあるとは言わない", async () => {
    await place([...Array.from({ length: 4_000 }, (_, i) => line(`09T${String(i % 24).padStart(2, "0")}:00`, "session_checked", { session_id: OTHER, runs: i })), ...OWN]);
    expect(await read()).toMatchObject({ lines: [{ name: "run_started" }, { name: "message_not_delivered" }], next_until: null });
  });

  it("表に無い行と項目、プロセスの ID、伏せる項目を出さず、値に混ざった PC を特定できる文字列を伏せる", async () => {
    await place([
      line("10T00:00", "unknown_line", { reason: "x" }),
      line("10T00:01", "run_error", { reason: "signing_failed", key_storage: "secure_enclave", detail: "/Users/alice/key", machine_id: MACHINE_ID }),
      line("10T00:02", "session_start_trouble", { session_id: MINE, step: "container", text: `mount /Users/alice/state/x: ${MACHINE_ID} api.example.com` }),
      "{途中で切れた行",
    ]);
    const { lines } = await read({}, [MACHINE_ID, "api.example.com", "/Users/alice/state", "/Users/alice"]);
    expect(lines.map(({ fields }) => fields)).toEqual([{ reason: "signing_failed" }, { session_id: MINE, step: "container", text: "mount [redacted]/x: [redacted] [redacted]" }]);
    expect(JSON.stringify(lines)).not.toContain("4242");
  });

  it("上限を超えたら新しい方から返し、続きの --until でたどると、同じ時刻の行も含めて欠けも重なりも無く読める", async () => {
    // 1 分に 7 行ずつ。上限の 300 行の境目が、同じ時刻の行の途中に来る
    const total = 700;
    await place(Array.from({ length: total }, (_, i) => line(`10T${String(Math.floor(i / 420)).padStart(2, "0")}:${String(Math.floor(i / 7) % 60).padStart(2, "0")}`, "clock_jumped", { moved_ms: i })));
    const seen: unknown[] = [];
    let until: string | null = RANGE.until;
    while (until !== null) {
      const page: Awaited<ReturnType<typeof read>> = await read({ until });
      expect(page.lines.length).toBeLessThanOrEqual(300);
      seen.unshift(...page.lines.map(({ fields }) => fields["moved_ms"]));
      until = page.next_until;
    }
    expect(seen).toEqual(Array.from({ length: total }, (_, i) => i));
  });

  it("行が少なくても、結果をコマンドの引数 1 つで渡せる大きさに収める", async () => {
    await place(Array.from({ length: 60 }, (_, i) => line(`10T00:${String(i).padStart(2, "0")}`, "session_start_trouble", { session_id: MINE, text: "あ".repeat(1_000) })));
    const page = await read();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(100 * 1024);
    expect(page.lines.at(-1)?.at).toBe("2026-12-10T00:59:00.000Z");
    expect(page.next_until).toBe(page.lines[0]?.at);
  });
});

describe("出す状態を選ぶ", () => {
  it("版・送った時刻・待ち・登録の状態・自分の会話を出し、PC を特定できる値とほかのセッションを出さない", async () => {
    await writeState(dir, { api: "https://api.example.com", token: TOKEN, machine_id: MACHINE_ID, machine_state: "online", key_storage: "secure_enclave" });
    await writeFile(join(dir, "lock"), String(process.pid));
    const session = (container_id: string, name: string) => ({ container_id, container_name: `nd-${container_id}`, session_id: `conversation-${name}`, name, role: "organizer", state: "sending" as const, transcript_path: `/secret/${name}.jsonl` });
    await writeRuntimeStatus(dir, {
      version: "1.2.3", pid: 4_242, started_at: "2026-12-10T00:00:00.000Z", paused: false,
      limited: { kind: "request_limit", until: "2999-01-01T00:00:00.000Z" },
      last_request_at: "2026-12-10T00:01:00.000Z", last_ok_at: "2026-12-10T00:02:00.000Z",
      signing_failed: { at: "2026-12-10T00:03:00.000Z", key_storage: "secure_enclave", detail: "/Users/alice/key が無い" },
      sessions: [session(MINE, "mine"), session(OTHER, "theirs")],
      collector: "running", containers: [{ container_id: OTHER, state: "running", changed_at: "2026-12-10T00:00:00.000Z" }],
      log_dir: join(dir, "logs"), log_error: false,
    });
    const status = await readDiagnosedStatus(dir, MACHINE_ID, MINE);
    expect(status).toEqual({
      version: "1.2.3", started_at: "2026-12-10T00:00:00.000Z", paused_at: null, rest: null,
      last_request_at: "2026-12-10T00:01:00.000Z", last_ok_at: "2026-12-10T00:02:00.000Z",
      limited: { kind: "request_limit", until: "2999-01-01T00:00:00.000Z" },
      min_version: null, machine_state: "online", signing_failed_at: "2026-12-10T00:03:00.000Z", log_error: false, collector: "running",
      // プロセスの数など、ほかのセッションの様子が分かるものは入れない
      cpu: { run_id: expect.any(String), uptime_ms: expect.any(Number), used_ms: expect.any(Number) },
      conversations: [{ conversation_id: "conversation-mine", name: "mine", role: "organizer", state: "sending" }],
    });
    // PC で打つ status は、変わらずすべてを出す
    const io = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: true }, io.io)).toBe(0);
    for (const text of [MACHINE_ID, "https://api.example.com", OTHER, dir]) expect(io.out.join("\n")).toContain(text);
  });
});

describe("コンテナの中の nd-diagnose", () => {
  const requests = () => join(relayRoot, MINE, "diagnosis");
  /** コマンドを打つ。`outcome` があれば、nd ランタイムの代わりに結果を書き戻す */
  async function command(args: string[], outcome?: DiagnosisOutcome) {
    const [out, err, asked]: [string[], string[], unknown[]] = [[], [], []];
    const io = { home: root, out: (text: string) => out.push(text), err: (text: string) => err.push(text) } as unknown as Io;
    const sleep = async () => {
      for (const name of (await readdir(requests())).filter((one) => one.endsWith(".request"))) {
        asked.push(JSON.parse(await readFile(join(requests(), name), "utf8")));
        if (outcome !== undefined) await writeFile(join(requests(), name.replace(/\.request$/, ".result")), JSON.stringify(outcome));
      }
    };
    const code = await ndDiagnoseCommand(args, io, { relayRoot, pollMs: 1, waitMs: 2, sleep });
    return { code, out: out.join("\n"), err: err.join("\n"), asked: asked[0] };
  }
  const page = { lines: [{ at: "2026-12-10T00:00:00.000Z", level: "warn", kind: "wake" as const, name: "wake_closed", fields: { reason: "closed" } }], next_until: "2026-12-10T00:00:00.000Z" };

  it("使い方の文に、種類 front を挙げる", async () => {
    expect((await command([])).err).toMatch(/<種類> は .*front/);
  });

  it("期間と種類を依頼に書き、行と続きの読み方を出して、依頼と結果を消す", async () => {
    const { code, out, asked } = await command(["logs", "--since", "2h", "--until", "2026-12-10T01:00:00Z", "--kind", "wake", "--kind", "connection"], { result: "logs", page });
    expect(code).toBe(0);
    expect(asked).toMatchObject({ command: "logs", since: "2h", until: "2026-12-10T01:00:00Z", kinds: ["wake", "connection"] });
    expect(out).toContain('2026-12-10T00:00:00.000Z\twarn\twake\twake_closed\t{"reason":"closed"}');
    expect(out).toContain("--until 2026-12-10T00:00:00.000Z");
    expect(await readdir(requests())).toEqual([]);
  });

  it("--json の標準出力は JSON だけで、省いた期間は 1 時間前からになる", async () => {
    const { out, asked } = await command(["logs", "--json"], { result: "logs", page });
    expect(JSON.parse(out)).toEqual(page);
    expect(asked).toMatchObject({ since: "1h", kinds: [] });
  });

  it("当たる行が無ければ、終了コード 0 でそう伝える", async () => {
    expect(await command(["logs"], { result: "logs", page: { lines: [], next_until: null } })).toMatchObject({ code: 0, out: expect.stringContaining("当たる行はありません") });
  });

  it.each<[string, DiagnosisOutcome | undefined, string]>([
    ["トグルが Off", { result: "disabled" }, "この環境では使えません"],
    ["使ったことを書けない", { result: "log_unwritable" }, "PC がログを書けません"],
    ["読めなかった", { result: "failed", reason: "EACCES" }, "EACCES"],
    ["nd ランタイムから返らない", undefined, "nd ランタイムが止まっているか"],
  ])("%sときは、終了コード 1 で理由を出す", async (_name, outcome, text) => {
    expect(await command(["status"], outcome)).toMatchObject({ code: 1, out: "", err: expect.stringContaining(text) });
    expect(await readdir(requests()).then((all) => all.filter((name) => name.endsWith(".request")))).toEqual([]);
  });

  it.each([[[]], [["logs", "/etc/passwd"]], [["logs", "--since", "yesterday"]], [["logs", "--kind", "all"]], [["logs", "--file", "x"]], [["status", "--since", "1h"]], [["pause"]]])("引数の誤りは、頼まずに終了コード 2 で返す: %j", async (args) => {
    expect(await command(args)).toMatchObject({ code: 2, asked: undefined, err: expect.stringContaining("使い方") });
  });
});

describe("nd-diagnose cpu", () => {
  const STATUS = {
    version: "1.2.3", started_at: null, paused_at: null, rest: null, last_request_at: null, last_ok_at: null, limited: null,
    min_version: null, machine_state: "online", signing_failed_at: null, log_error: false, collector: "running", conversations: [],
  };
  const answer = (cpu?: { run_id: string; uptime_ms: number; used_ms: number } | null) => ({ result: "status", status: { ...STATUS, ...(cpu === undefined ? {} : { cpu }) } });
  const FIRST = { run_id: "a", uptime_ms: 100_000, used_ms: 50_000 };

  /** コマンドを打ち、依頼のたびに answers を順に書き戻す。尽きたら返さない */
  async function measure(args: string[], answers: readonly unknown[]) {
    const dirOf = join(relayRoot, MINE, "diagnosis");
    const [out, err, waits, asked, left]: [string[], string[], number[], unknown[], unknown[]] = [[], [], [], [], [...answers]];
    const io = { home: root, out: (text: string) => out.push(text), err: (text: string) => err.push(text) } as unknown as Io;
    const sleep = async (ms: number) => {
      waits.push(ms);
      for (const name of (await readdir(dirOf)).filter((one) => one.endsWith(".request"))) {
        asked.push(JSON.parse(await readFile(join(dirOf, name), "utf8")));
        const next = left.shift();
        if (next !== undefined) await writeFile(join(dirOf, name.replace(/\.request$/, ".result")), JSON.stringify(next));
      }
    };
    const code = await ndDiagnoseCommand(["cpu", ...args], io, { relayRoot, pollMs: 1, waitMs: 2, sleep });
    return { code, out: out.join("\n"), err: err.join("\n"), waited: waits.filter((ms) => ms > 1), asked };
  }

  it("10 分空けて状態を 2 回読み、増えた分を 1 コアに対する割合で出す", async () => {
    const { code, out, waited, asked } = await measure([], [answer(FIRST), answer({ run_id: "a", uptime_ms: 700_000, used_ms: 54_500 })]);
    expect({ code, waited }).toEqual({ code: 0, waited: [600_000] });
    expect(out).toBe("nd ランタイムとその子のプロセスの CPU: 平均で 1 コアの 0.75%（600.0 秒の間に 4.5 秒）");
    expect(asked).toEqual([{ request_id: expect.any(String), command: "status" }, { request_id: expect.any(String), command: "status" }]);
  });

  it("--for の長さだけ測り、--json は割合と時間だけを出す。1 コアを超えた分は 100% を超える", async () => {
    const { out, waited } = await measure(["--for", "1m", "--json"], [answer(FIRST), answer({ run_id: "a", uptime_ms: 160_000, used_ms: 140_000 })]);
    expect(waited).toEqual([60_000]);
    expect(JSON.parse(out)).toEqual({ percent_of_core: 150, used_ms: 90_000, measured_ms: 60_000 });
  });

  it.each<[string, unknown[], string]>([
    ["CPU を読めない", [answer(null)], "読めません"],
    ["nd ランタイムが、この項目を知らない版", [answer()], "読めません"],
    ["2 回目だけ読めない", [answer(FIRST), answer(null)], "読めません"],
    ["途中で起き直した", [answer(FIRST), answer({ run_id: "b", uptime_ms: 700_000, used_ms: 54_500 })], "起き直しました"],
    ["累計が進んでいない", [answer(FIRST), answer({ ...FIRST, uptime_ms: 700_000 })], "進んでいません"],
    ["累計が減った", [answer(FIRST), answer({ run_id: "a", uptime_ms: 700_000, used_ms: 40_000 })], "進んでいません"],
    ["2 回目が返らない", [answer(FIRST)], "nd ランタイムが止まっているか"],
    ["トグルが Off", [{ result: "disabled" }], "この環境では使えません"],
  ])("%sときは、割合を出さず、測れなかったことを終了コード 1 で伝える", async (_name, answers, text) => {
    for (const args of [[], ["--json"]]) {
      const { code, out, err } = await measure(args, answers);
      expect({ code, out }).toEqual({ code: 1, out: "" });
      expect(err).toContain("CPU を測れませんでした");
      expect(err).toContain(text);
    }
  });

  it.each([[["--for", "0m"]], [["--for", "2h"]], [["--for", "100m"]], [["x"]]])("引数の誤りは、頼まずに終了コード 2 で返す: %j", async (args) => {
    expect(await measure(args, [])).toMatchObject({ code: 2, asked: [], err: expect.stringContaining("nd-diagnose cpu") });
  });
});

describe("依頼の形", () => {
  const asksOf = (item: Record<string, unknown>) => diagnosisAsksOf({ container_id: MINE, mark: null, requests: new Map([["diagnosis", new Map([[REQUEST_ID, JSON.stringify({ request_id: REQUEST_ID, ...item })]])]]) });
  const LOGS = { command: "logs", since: "1h", kinds: [] };

  it("決めた形の依頼だけを受ける", () => {
    expect(asksOf(LOGS)).toHaveLength(1);
    expect(asksOf({ command: "status" })).toHaveLength(1);
  });

  it.each([
    ["パス", { ...LOGS, path: "/etc/passwd" }],
    ["ほかのセッションの ID", { ...LOGS, session_id: OTHER }],
    ["知らないコマンド", { command: "exec", args: ["id"] }],
    ["期間に混ざったコマンド", { ...LOGS, since: "1h; id" }],
    ["知らない種類", { ...LOGS, kinds: ["../../state.json"] }],
    ["状態の依頼の知らない項目", { command: "status", all: true }],
  ])("%sを入れた依頼は捨てる", (_name, item) => {
    expect(asksOf(item)).toEqual([]);
  });
});

describe("runCommand: nd-diagnose の依頼", { timeout: 30_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  /** 打たれた docker exec の相手と引数 */
  let execs: (readonly string[])[];
  /** セッションが 2 つ動いている docker。共有の場所のパスを渡された sh だけ、一時のディレクトリへ向けて本物を打つ */
  const docker: CommandRunner = async (args, opts) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? "" : `${MINE} running\n${OTHER} running`);
    const at = args.indexOf("sh");
    if (args[0] === "exec" && at > 0 && args.some((arg) => arg.startsWith("/nd-relay/"))) {
      execs.push(args);
      return await createCommandRunner("sh", process.env)(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot)), opts);
    }
    return { code: 1, stdout: "", stderr: "" };
  };

  const resultPath = (id: string) => join(relayRoot, MINE, "diagnosis", `${id}.result`);
  let asked = 0;
  /** 依頼を置き、結果が書き戻されるまで進める */
  async function ask(item: Record<string, unknown>): Promise<DiagnosisOutcome> {
    asked += 1;
    const id = `01890a5d-ac96-474b-8cce-${String(asked).padStart(12, "0")}`;
    await writeFile(join(relayRoot, MINE, "diagnosis", `${id}.request`), JSON.stringify({ request_id: id, ...item }));
    let result: DiagnosisOutcome | null = null;
    for (let i = 0; result === null && i < 40; i += 1) {
      await h!.runFor(5_000, 5_000);
      result = await readFile(resultPath(id), "utf8").then((text) => JSON.parse(text) as DiagnosisOutcome, () => null);
    }
    if (result === null) throw new Error("結果が書き戻されない");
    return result;
  }
  const LOGS = { command: "logs", since: "2020-01-01T00:00:00Z", kinds: ["connection"] };
  const UNAVAILABLE = { status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } };

  /** ログを時計に合わせて状態ディレクトリへ書く run を始める。行の時刻は本物の時計なので、範囲の終わりより前になるよう時計を先に置く */
  async function start(opts: { remembered?: boolean; logger?: RuntimeLogger } = {}): Promise<void> {
    execs = [];
    h = await createHarness({ server: { interval: 60 }, ...(opts.remembered === undefined ? {} : { state: { self_diagnosis: opts.remembered } }) });
    h.clock.advanceTo(Math.max(h.clock.now(), Date.now() + 86_400_000));
    h.start({ sessionDocker: docker, logger: opts.logger ?? openLog(h.dir, h.clock.now) });
  }
  const heartbeats = (): number => h!.server.paths.filter((path) => path.endsWith("heartbeats/create")).length;
  const logged = async (): Promise<Record<string, unknown>[]> => {
    const files = await readdir(join(h!.dir, "logs"));
    const texts = await Promise.all(files.map(async (name) => await readFile(join(h!.dir, "logs", name), "utf8")));
    return texts.flatMap((text) => text.split("\n").filter((one) => one !== "")).map((one) => JSON.parse(one) as Record<string, unknown>);
  };

  it("起きた直後から 503 が続いても、覚えたトグルの値で、要求の種類と理由と回数を返す", async () => {
    await start({ remembered: true });
    h!.server.fixed.set("heartbeats/create", UNAVAILABLE);
    await h!.runFor(120_000);
    const outcome = await ask(LOGS);
    expect(outcome).toMatchObject({ result: "logs" });
    const lines = outcome.result === "logs" ? outcome.page.lines : [];
    expect(lines.find(({ name }) => name === "send_failed")?.fields).toMatchObject({ kind: "heartbeat", status: 503, api_reason: "unavailable", failures: 1 });
  });

  it("一度も受けていなければ使えず、受けた値を次の起動のために覚え、Off になれば使えなくなる", async () => {
    await start();
    h!.server.fixed.set("heartbeats/create", UNAVAILABLE);
    expect(await ask({ command: "status" })).toEqual({ result: "disabled" });

    h!.server.fixed.clear();
    h!.server.featureFlags = [{ name: "self_diagnosis", on: true }];
    const before = heartbeats();
    await h!.runUntil(() => heartbeats() >= before + 2);
    expect(await ask({ command: "status" })).toMatchObject({ result: "status", status: { version: "0.1.0", machine_state: "online" } });
    expect((await readRunState(h!.dir)).self_diagnosis).toBe(true);

    h!.server.featureFlags = [];
    const later = heartbeats();
    await h!.runUntil(() => heartbeats() >= later + 2);
    expect(await ask({ command: "status" })).toEqual({ result: "disabled" });
    expect((await readRunState(h!.dir)).self_diagnosis).toBe(false);
  });

  it("使うたびに、時刻・セッション・読んだ種類と期間を 1 行だけ残し、読んだ中身は残さない。docker は自分の共有の場所の読み書きにしか使わない", async () => {
    await start({ remembered: true });
    h!.server.featureFlags = [{ name: "self_diagnosis", on: true }];
    await h!.runUntil(() => heartbeats() >= 1);
    execs = [];
    await ask({ ...LOGS, kinds: ["service"] });
    await ask({ command: "status" });
    const records = (await logged()).filter(({ msg }) => msg === "diagnosis_read");
    expect(records).toEqual([
      expect.objectContaining({ session_id: MINE, command: "logs", kinds: ["service"], since: "2020-01-01T00:00:00.000Z", until: expect.any(String), time: expect.any(String) }),
      expect.objectContaining({ session_id: MINE, command: "status" }),
    ]);
    expect(JSON.stringify(records)).not.toContain("run_started");
    // 共有の場所を読む（スクリプト・置き場）か、自分の依頼の結果を書く（スクリプト・パス・中身）だけ
    const written = execs.filter((args) => args.some((arg) => arg.endsWith(".result")));
    expect(written).toHaveLength(2);
    for (const args of written) expect(args.find((arg) => arg.endsWith(".result"))).toMatch(new RegExp(`^/nd-relay/${MINE}/diagnosis/`));
    for (const args of execs.filter((one) => !written.includes(one))) expect(["/nd-relay/" + MINE, "/nd-relay/" + OTHER]).toContain(args.at(-1));
  });

  it("使ったことをログに書けなければ、中身を返さない", async () => {
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    await start({ remembered: true, logger: { ...silent, failed: () => true } });
    h!.server.featureFlags = [{ name: "self_diagnosis", on: true }];
    expect(await ask(LOGS)).toEqual({ result: "log_unwritable" });
    expect(await ask({ command: "status" })).toEqual({ result: "log_unwritable" });
  });

  it("送信の一時停止の間も答え、ほかの依頼は受けない", async () => {
    await start({ remembered: true });
    h!.server.featureFlags = [{ name: "self_diagnosis", on: true }];
    await h!.runUntil(() => heartbeats() >= 1);
    await pauseCommand(h!.dir, h!.io.io, { nowMs: h!.clock.now });
    await h!.runFor(10_000);
    await mkdir(join(relayRoot, MINE, "feature-usage"), { recursive: true });
    await writeFile(join(relayRoot, MINE, "feature-usage", `${REQUEST_ID}.request`), JSON.stringify({ request_id: REQUEST_ID }));
    const outcome = await ask({ command: "status" });
    expect(outcome).toMatchObject({ result: "status", status: { paused_at: expect.stringMatching(/Z$/) } });
    expect(h!.server.paths.some((path) => path.endsWith("feature_usage/get"))).toBe(false);
  });
});
