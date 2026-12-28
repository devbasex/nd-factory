import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { extensionOf, giveAnswer, WATCH, watchExtension } from "../src/context-extensions.ts";
import { PAUSED_FILE } from "../src/status.ts";
import { addContainerSession, makeContainer } from "./fixtures/collector.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { sampleStatus, writeStatusFile } from "./fixtures/sessions.ts";

// 会話の量の上限の延長（docs/nd-factory/context-extension.md）。コンテナの中の NDF は偽物で、`ndf relay context extension` と同じ形で答える

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const ANSWER_ID = "01890a5d-ac96-774b-bcce-0000000000b1";
const ORGANIZER = "w-organizer";
const WAIT_MS = 180_000;
/** 設計書の「時間の割り当て」の、nd ランタイムの分の合計 */
const RUNTIME_BUDGET_MS = 4_500;

type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };
const python = (ms: number): string => new Date(ms).toISOString().replace("Z", "123+00:00");

/** NDF の代わり。待ちの始まりと期限を自分で決め、期限までの答えだけを受ける。`old` は延長の口の無い版、`offered` が偽なら延長を出さない中継 */
function fakeNdf(clock: Clock, { old = false, offered = true } = {}) {
  let noteChange = (): void => undefined;
  const ndf = {
    state: offered ? "ready" : "none",
    since: null as number | null,
    changes: 0,
    watches: 0,
    answers: [] as string[],
    begin: () => {
      ndf.since = clock.now();
      ndf.set("waiting");
    },
    set: (state: string) => {
      ndf.state = state;
      ndf.changes += 1;
      noteChange();
    },
    /** 期限の時刻 */
    until: () => ndf.since! + WAIT_MS,
    ask: (answer?: string): CommandResult => {
      if (old) return { code: 2, stdout: "", stderr: "invalid choice: 'extension'" };
      if (answer !== undefined) ndf.answers.push(answer);
      const isLate = ndf.state === "waiting" && clock.now() >= ndf.until();
      const isRefused = answer !== undefined && (isLate || ndf.state !== "waiting");
      if (isLate) ndf.set("expired");
      else if (answer !== undefined && !isRefused) ndf.set(answer === "extend" ? "extended" : "declined");
      const times = ndf.since === null ? {} : { since: python(ndf.since), until: python(ndf.until()) };
      const item = offered ? { name: "session", state: ndf.state, reason: null, session_id: ORGANIZER, since: null, until: null, ...times } : { name: "session", state: "none", reason: "出していない" };
      return { code: isRefused ? 1 : 0, stdout: `${JSON.stringify({ tool: "relay", items: [item], metrics: {} })}\n`, stderr: "" };
    },
    /** 状態のファイルを 1 秒ごとに見る `WATCH`。`ndf` の起動にも 1 秒かかるとする */
    watch: async (stamp: string): Promise<CommandResult> => {
      ndf.watches += 1;
      const current = (): string => (old || !offered ? "none" : `${ndf.changes}`);
      if (current() === stamp) {
        const left = ndf.state === "waiting" ? Math.min(60_000, ndf.until() - clock.now()) : 60_000;
        await Promise.race([clock.sleep(left), new Promise<void>((resolve) => (noteChange = resolve))]);
        if (ndf.state === "waiting" && clock.now() >= ndf.until()) ndf.set("expired");
        // 変化に気づくまでに、いちばん長くかかったとする
        await clock.sleep(1_000);
      }
      const seen = current();
      await clock.sleep(1_000);
      return { code: 0, stderr: "", stdout: `${seen}\n${ndf.ask().stdout}` };
    },
  };
  return ndf;
}

describe("runCommand: 上限の延長", { timeout: 30_000 }, () => {
  let h: Harness;
  let ndf: ReturnType<typeof fakeNdf>;
  let state: "running" | "paused";
  beforeEach(async () => {
    h = await createHarness({ server: { interval: 60 } });
    h.server.featureFlags = [{ name: "context_extension", on: true }];
    state = "running";
  });
  afterEach(async () => await h.cleanup());

  /** 会話の量が `tokens` のセッションが 1 つ動いている（判断開始の値は 40 万） */
  const start = async ({ tokens = 380_000, role = "organizer" as "organizer" | "butler", ...over }: { tokens?: number; role?: "organizer" | "butler"; old?: boolean; offered?: boolean } = {}): Promise<void> => {
    const container = await makeContainer(h.docker.root, SES);
    await addContainerSession(container, ORGANIZER, { role, content: "{}\n" });
    await writeStatusFile(container.dir, ORGANIZER, sampleStatus({ context: { used_tokens: tokens, decide_from: 400_000, limit: 450_000 } }));
    ndf = fakeNdf(h.clock, over);
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${SES} ${state}`, stderr: "" };
      if (args.includes(WATCH)) return await ndf.watch(args.at(-1)!);
      if (args.includes("extension")) return ndf.ask(args.includes("--answer") ? args.at(-1) : undefined);
      return { code: 1, stdout: "", stderr: "" };
    };
    h.start({ sessionDocker });
    await h.runFor(20_000);
  };
  const waits = () => h.server.heartbeats.flatMap((beat) => beat.context_extensions ?? []);
  const results = () => h.server.heartbeats.flatMap((beat) => beat.context_extension_results ?? []);
  const answer = (value: "extend" | "decline"): void => {
    h.server.extensionAnswers = [{ session_id: SES, wait_id: waits()[0]!.wait!.wait_id, answer_id: ANSWER_ID, answer: value }];
  };
  const begin = async (): Promise<void> => {
    ndf.begin();
    await h.runUntil(() => waits().length > 0);
  };

  it("待ちができてから 4.5 秒以内に、次の定期の送信を待たずに送り終える。期限は NDF の時刻のまま送る", async () => {
    await start();
    const began = h.clock.now();
    await begin();
    expect(h.clock.now() - began).toBeLessThanOrEqual(RUNTIME_BUDGET_MS);
    expect(waits()).toEqual([{ session_id: SES, wait: { wait_id: expect.stringMatching(/^[0-9a-f]{64}$/), until: new Date(began + WAIT_MS).toISOString() } }]);
  });

  it.each([
    ["extend", "extended"],
    ["decline", "declined"],
  ] as const)("答え %s を NDF へ渡し、結果 %s を 1 回だけ送る。待ちが終わったことも送り、同じ会話はもう見ない", async (given, result) => {
    await start();
    await begin();
    answer(given);
    await h.runUntil(() => results().length > 0);
    await h.runFor(10_000);
    expect(ndf.state).toBe(result);
    expect(ndf.answers).toEqual([given]);
    expect(results()).toEqual([{ session_id: SES, wait_id: waits()[0]!.wait!.wait_id, answer_id: ANSWER_ID, result }]);
    expect(waits().at(-1)).toEqual({ session_id: SES, wait: null });
    const { watches } = ndf;
    await h.runFor(130_000);
    expect(ndf.watches).toBe(watches);
  });

  it("期限の後に届いた答えは NDF へ渡さず、延ばせなかった（late）と送る", async () => {
    await start();
    await begin();
    await h.runFor(ndf.until() - h.clock.now() + 1);
    answer("extend");
    await h.runUntil(() => results().length > 0);
    expect(results()).toEqual([expect.objectContaining({ answer_id: ANSWER_ID, result: "late" })]);
    expect([ndf.state, ndf.answers]).toEqual(["expired", []]);
    expect(waits().at(-1)).toEqual({ session_id: SES, wait: null });
  });

  it.each([
    ["バトラーの会話だけが上限に近い（セッションの中継は延長を出していない）", { role: "butler", offered: false }],
    ["セッションの中継が延長を出していない", { offered: false }],
    ["延長の口が無い前の版の NDF", { old: true }],
  ] as const)("%sなら、待ちを送らない", async (_name, over) => {
    await start(over);
    ndf.begin();
    await h.runFor(130_000);
    expect(ndf.watches).toBeGreaterThan(0);
    expect(waits()).toEqual([]);
  });

  it("上限から遠い会話は、コンテナの中を見ない", async () => {
    await start({ tokens: 349_999 });
    // 会話の量が分かる前に始めた分が終わるのを待つ
    await h.runFor(70_000);
    const { watches } = ndf;
    await h.runFor(130_000);
    expect(ndf.watches).toBe(watches);
  });

  it("フィーチャートグルがオフの間は、見ず、送らず、答えも渡さない", async () => {
    h.server.featureFlags = [];
    await start();
    ndf.begin();
    h.server.extensionAnswers = [{ session_id: SES, wait_id: "ab".repeat(32), answer_id: ANSWER_ID, answer: "extend" }];
    await h.runFor(70_000);
    expect([ndf.watches, ndf.answers, waits(), results()]).toEqual([0, [], [], []]);
  });

  it("セッションの一時停止の間は、コンテナの中を見ず、最後に読めた待ちを残す（#3006）", async () => {
    await start();
    await begin();
    state = "paused";
    await h.runUntil(() => h.server.heartbeats.at(-1)?.containers?.sessions?.[0]?.state === "paused");
    await h.runFor(5_000);
    const { watches } = ndf;
    await h.runFor(60_000);
    expect(ndf.watches).toBe(watches);
    expect(waits().at(-1)).toEqual(waits()[0]);
  });

  it("送信の一時停止の間は待ちを載せず、再開すると続きの待ちを載せる", async () => {
    await start();
    await begin();
    await writeFile(join(h.dir, PAUSED_FILE), "");
    await h.runUntil(() => h.server.heartbeats.at(-1)?.paused === true);
    expect(h.server.heartbeats.at(-1)?.context_extensions).toBeUndefined();
    expect(h.server.invalid).toBe(0);
    await rm(join(h.dir, PAUSED_FILE));
    await h.runUntil(() => h.server.heartbeats.at(-1)?.paused === false && h.server.heartbeats.at(-1)?.context_extensions !== undefined);
    expect(waits().at(-1)).toEqual(waits()[0]);
  });
});

describe("giveAnswer", () => {
  const signal = new AbortController().signal;
  let at = 0;
  const clock: Clock = { now: () => at, sleep: async () => undefined };
  const setup = () => {
    at = Date.parse("2026-12-25T00:00:00Z");
    const ndf = fakeNdf(clock);
    ndf.begin();
    const run: CommandRunner = async (args) => ndf.ask(args.includes("--answer") ? args.at(-1) : undefined);
    const waitId = extensionOf(ndf.ask().stdout, SES)!.wait!.wait_id;
    return { ndf, run, answered: { session_id: SES, wait_id: waitId, answer_id: ANSWER_ID, answer: "extend" } as const };
  };

  it("状態を読んだ後、答えを打つまでに期限が過ぎたら、NDF が断り late になる", async () => {
    const { ndf, run, answered } = setup();
    const slow: CommandRunner = async (args) => {
      if (args.includes("--answer")) at = ndf.until();
      return await run(args);
    };
    expect(await giveAnswer(slow, answered, clock.now, signal)).toBe("late");
    expect(ndf.state).toBe("expired");
  });

  it("切り替わった後の別の待ちには、古い答えを当てない", async () => {
    const { ndf, run, answered } = setup();
    at += 1_000;
    ndf.begin();
    expect(await giveAnswer(run, answered, clock.now, signal)).toBe("late");
    expect([ndf.state, ndf.answers]).toEqual(["waiting", []]);
  });

  it("渡した答えの結果を受け損ねたら、打ち直したときに状態から決め、二重に渡さない", async () => {
    const { ndf, run, answered } = setup();
    const broken: CommandRunner = async (args) => {
      const result = await run(args);
      if (args.includes("--answer")) throw new Error("docker につながらない");
      return result;
    };
    expect(await giveAnswer(broken, answered, clock.now, signal)).toBeNull();
    expect(await giveAnswer(run, answered, clock.now, signal)).toBe("extended");
    expect(ndf.answers).toEqual(["extend"]);
  });
});

describe("watchExtension: コンテナの中の sh", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "nd-extension-"));
    await mkdir(join(home, "bin"));
    await mkdir(join(home, ".local/state/ndf/relay/wrappers/session"), { recursive: true });
  });
  afterEach(async () => await rm(home, { recursive: true, force: true }));

  const sh: CommandRunner = (args, { signal } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn("sh", [...args], { env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` }, signal });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr: "" }));
    });
  /** NDF と同じく、別の名前で書いてから置き換える */
  const place = async (text: string): Promise<void> => {
    const file = join(home, ".local/state/ndf/relay/wrappers/session/extension.json");
    await writeFile(`${file}.new`, text);
    await rename(`${file}.new`, file);
  };
  const install = async (body: string): Promise<void> => await writeFile(join(home, "bin", "ndf"), `#!/bin/sh\necho "$*" >> "$HOME/calls"\n${body}\n`, { mode: 0o755 });
  const signal = new AbortController().signal;

  it("初めはすぐ読み、次は状態のファイルが変わったら 60 秒を待たずに読む", async () => {
    await install(`echo '{"items":[{"state":"ready"}]}'`);
    await place("1");
    const first = await watchExtension(sh, SES, "", signal);
    expect(first?.extension?.state).toBe("ready");
    let done = false;
    const second = watchExtension(sh, SES, first!.stamp, signal).finally(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(done).toBe(false);
    await place("2");
    expect((await second)?.stamp).not.toBe(first!.stamp);
  }, 20_000);

  it("前の版の NDF では、待ちが無いと読む。状態のファイルがあるのに読めなければ、読めなかったとする", async () => {
    await install("echo usage >&2; exit 2");
    expect(await watchExtension(sh, SES, "", signal)).toEqual({ stamp: "none", extension: null });
    await place("1");
    expect(await watchExtension(sh, SES, "", signal)).toBeNull();
  });
});
