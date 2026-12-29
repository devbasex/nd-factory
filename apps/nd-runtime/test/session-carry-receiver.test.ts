import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { CarryPart } from "@nd-factory/contracts/session-carry";
import { Encrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { RECEIVING_KEY_FILE } from "../src/receiving-keys.ts";
import { createCarryAsks, deferred } from "../src/session-carry-asks.ts";
import { createCarryOmittedStore } from "../src/session-carry-omitted.ts";
import { createCarryReceiver } from "../src/session-carry-receiver.ts";
import { sessionNames } from "../src/session-containers.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { createOwned } from "./fixtures/session-manager.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 別の PC から移ってきたセッションを、再開用のコピーから始める流れ（docs/nd-factory/session-move.md の「移した先での戻し方」「2 台で動かさない守り」）。
// 本物の暗号文を、偽の Docker と偽のサービスで受け取る。コンテナの中で戻す処理は session-carry-restore.test.ts が受け持つ

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TEAM = "team_01890a5d-ac96-774b-bcce-0000000000b1";
const OTHER = "mch_01890a5d-ac96-774b-bcce-0000000000c1";
const CREATED = "2026-12-10T00:00:00.000Z";
const RUN_TIMEOUT_MS = 30_000;
const URLS: Record<CarryPart, string> = { first: "https://carry-store.example/first?signed=1", rest: "https://carry-store.example/rest?signed=2" };
const PLAIN: Record<CarryPart, string> = { first: "最初の分の中身", rest: "後の分の中身" };
/** 引き継がなかったものの名前。API への要求にもログにも出てはならない */
const OMITTED: Record<CarryPart, { path: string; bytes: number; reason: string }[]> = { first: [{ path: "web/.env.secret-plan", bytes: 3, reason: "ignored" }], rest: [{ path: "draft/secret-movie.mp4", bytes: 9, reason: "file_limit" }] };
const NAMES = sessionNames(SES, MACHINE_ID);

let h: Harness;
let sealed: Record<CarryPart, Uint8Array>;
/** コンテナの中の戻す処理が受けた分と中身 */
let restored: { readonly part: CarryPart; readonly body: string }[];
/** コンテナの中の戻す処理の答え */
let answers: Record<CarryPart, object>;
/** session.sh の手順（打った順） */
let scripts: string[];
let running: boolean;
/** 会話を起こす前の準備（コピーを戻した後の、AI の CLI の更新）を待たせる */
let preparing: () => Promise<void>;

const startOf = (over: Partial<SessionInstruction> = {}): SessionInstruction => ({ session_id: SES, generation: 4, kind: "start", repository: "acme/web", branch: "feature/gone", confirmed: null, team_id: TEAM, carry: true, ...over }) as SessionInstruction;
const turn = (on: boolean): void => {
  h.server.featureFlags = [{ name: "session_move", on }];
};
const ready = (part: CarryPart): object => ({ result: "ready", url: URLS[part], bytes: sealed[part].length, machine_id: OTHER, generation: 3, created_at: CREATED, expires_at: "2026-12-10T01:10:00.000Z" });

let owned = createOwned();
/** 始める手順がどれも成功し、始まると動いているコンテナが 1 つある docker */
const docker: CommandRunner = async (args) => {
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const at = args.indexOf("/opt/nd-session/session.sh");
  if (at !== -1) {
    scripts.push(args.slice(at + 1).join(" "));
    if (args[at + 1] === "clone") return ok("docker: no\n");
    return ok(args[at + 1] === "project-dockerfile" ? JSON.stringify({ commit: "a".repeat(40), dockerfile: null }) : "");
  }
  if (args.includes("/opt/nd-session/clis.sh") && args.includes("bash")) await preparing();
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "start") running = true;
  if (args[0] === "ps") return ok(running ? `${SES} running` : "");
  // 決めた操作が、戻す相手を確かめる
  if (args[0] === "container" && args.at(-1) === NAMES.container && running && args.includes("--format")) return ok(`${NAMES.container} ${MACHINE_ID} session`);
  if (args[0] === "container" && args.at(-1) === NAMES.container && running) return ok(JSON.stringify([{ Config: { Labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": SES } }, State: { Running: true }, Image: "sha256:made", HostConfig: {} }]));
  return owned.answer(args) ?? ok("sha256:made");
};

beforeEach(async () => {
  h = await createStridedHarness({ server: { interval: 2 } });
  [restored, scripts, running, preparing] = [[], [], false, async () => undefined];
  owned = createOwned();
  answers = { first: { runs: "continue", interrupted: [], kept: 0, omitted: OMITTED.first }, rest: { runs: "none", interrupted: [], kept: 0, omitted: OMITTED.rest } };
  const identity = await generateHybridIdentity();
  await writeFile(join(h.dir, RECEIVING_KEY_FILE), `${identity}\n`);
  const seal = async (text: string): Promise<Uint8Array> => {
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(identity));
    return await encrypter.encrypt(text);
  };
  sealed = { first: await seal(PLAIN.first), rest: await seal(PLAIN.rest) };
  h.server.carryAnswer = ready;
  h.server.enabledTeams = [TEAM];
  turn(true);
});
afterEach(async () => {
  await h.cleanup();
});

const run = (): void =>
  h.start({
    sessionDocker: docker,
    editorExec: async (args) => {
      const [stdin, stdout] = [new PassThrough(), new PassThrough()];
      if (args.includes("session-carry-restore")) {
        const { part } = JSON.parse(String(args.at(-1))) as { part: CarryPart };
        void buffer(stdin).then((body) => {
          restored.push({ part, body: body.toString("utf8") });
          stdout.end(`${JSON.stringify(answers[part])}\n`);
        });
      }
      return { stream: Duplex.from({ readable: stdout, writable: stdin }), kill: () => undefined };
    },
    fetch: async (url, init) => {
      const part = (["first", "rest"] as const).find((one) => URLS[one] === String(url));
      return part === undefined ? await fetch(url, init) : new Response(new Uint8Array(sealed[part]));
    },
  });
const ended = (): boolean => h.server.sessionReports.some(({ kind }) => kind === "running" || kind === "failed");
const problemOf = (): unknown => h.server.sessionReports.flatMap((report) => (report.kind === "failed" ? [{ step: report.step, ...report.problem }] : []))[0];
const started = (): boolean => scripts.some((line) => line.startsWith("start "));
const beats = async (count: number): Promise<void> => {
  const from = h.server.heartbeats.length;
  await h.runUntil(() => h.server.heartbeats.length >= from + count);
};
/** API への要求と、ログに出たものの全体 */
const seen = (): string => [...h.io.err, ...h.io.out, ...h.server.http.requests.map(({ body }) => body.toString("utf8"))].join("\n");

describe("runCommand: 別の PC から移ってきたセッション", { timeout: RUN_TIMEOUT_MS }, () => {
  it("最初の分を戻し、起こしてよいと確かめてから会話を起こし、動いた後に後の分を戻して受け取り終えたと知らせる", async () => {
    h.server.carryAnswer = (part) => (part === "rest" && h.server.carryAsked.filter((one) => one === "rest").length < 2 ? { result: "waiting" } : ready(part));
    h.server.sessionInstructions = [startOf()];
    run();
    await h.runUntil(() => h.server.settles.length > 0, 2_000);

    expect(h.server.sessionReports.map((report) => (report.kind === "step" ? report.step : report.kind))).toContain("running");
    expect(restored).toEqual([{ part: "first", body: PLAIN.first }, { part: "rest", body: PLAIN.rest }]);
    // 元の PC のブランチは GitHub に無いことがあるので、既定のブランチを取る
    expect(scripts).toContain("clone acme/web ");
    // 確かめは 1 回で、後の分はその後。元の PC がまだ置いていなければ、尋ね直す
    const routes = h.server.paths.flatMap((path) => /session_carries\/(\w+)$/.exec(path)?.[1] ?? []);
    expect(routes).toEqual(["get", "claim", "get", "get", "settle"]);
    expect([h.server.claims, h.server.settles]).toEqual([[{ session_id: SES, generation: 4 }], [{ session_id: SES, generation: 4 }]]);
    // 一覧は状態ディレクトリにだけ置く
    expect(await createCarryOmittedStore(h.dir, "received").read(SES)).toEqual({ ok: true, omitted: [...OMITTED.first, ...OMITTED.rest] });
    const all = seen();
    for (const hidden of ["secret-plan", "secret-movie", ...Object.values(URLS), ...Object.values(PLAIN)]) expect(all).not.toContain(hidden);
    expect(all).toContain("session_carry_received");
    // 暗号文も、待つ記録も残さない
    await h.settle();
    expect(await readdir(join(h.dir, "session-carry-arriving"))).toEqual([]);
  });

  it("起こしてよいと確かめるまでは、コンテナが動いていても後の分を受け取らず、断られたら、会話を起こさず、受け取り終えたと知らせない", async () => {
    h.server.claimResult = "closed";
    const held = deferred<void>();
    let isPreparing = false;
    preparing = async () => {
      isPreparing = true;
      await held.promise;
    };
    h.server.sessionInstructions = [startOf()];
    run();
    await h.runUntil(() => isPreparing, 2_000);
    const from = h.server.heartbeats.length;
    await beats(3);
    // 準備の間に、動いているコンテナを知らせるハートビートが届いている
    expect(h.server.heartbeats.slice(from).some(({ containers }) => containers?.sessions?.some(({ state }) => state === "running"))).toBe(true);
    expect([h.server.claims, h.server.carryAsked]).toEqual([[], ["first"]]);
    held.resolve();
    await h.runUntil(ended, 2_000);
    await beats(3);
    expect(problemOf()).toEqual({ step: "claude", code: "claim_failed", text: "" });
    expect([started(), restored.map(({ part }) => part), h.server.carryAsked, h.server.settles]).toEqual([false, ["first"], ["first"], []]);
  });

  it("確かめの答えが届かずに失敗しても、次の始める指示で確かめが通れば、後の分を続きから受け取る", async () => {
    h.server.claimResult = "closed";
    h.server.sessionInstructions = [startOf()];
    run();
    await h.runUntil(ended, 2_000);
    // API は元の行をもう移動済みにしているので、次の始める指示に印を付けない。フィーチャートグルが Off になっていても確かめる
    h.server.claimResult = "granted";
    turn(false);
    await beats(2);
    const { carry: _carry, ...again } = startOf({ generation: 5 });
    h.server.sessionInstructions = [again];
    await h.runUntil(() => h.server.settles.length > 0, 2_000);
    expect(h.server.settles).toEqual([{ session_id: SES, generation: 5 }]);
    expect(restored.map(({ part }) => part)).toEqual(["first", "rest"]);
  });

  it.each<[string, string, () => void]>([
    ["改ざんした暗号文", "carry_invalid", () => void (sealed.first = sealed.first.with(-1, sealed.first.at(-1)! ^ 1))],
    ["/work の外を指すファイル", "carry_invalid", () => void (answers.first = { refused: "invalid" })],
    ["もう受け取れないコピー", "carry_failed", () => void (h.server.carryAnswer = () => ({ result: "closed" }))],
  ])("%sなら、確かめにも進まず、会話を起こさず、失敗として知らせる", async (_name, code, arrange) => {
    arrange();
    h.server.sessionInstructions = [startOf()];
    run();
    await h.runUntil(ended, 2_000);
    expect(problemOf()).toEqual({ step: "carry", code, text: "" });
    expect([started(), h.server.claims, h.server.settles]).toEqual([false, [], []]);
    expect(seen()).toContain("session_carry_not_received");
  });

  it("後の分が壊れていたら、置かずに記録に残してあきらめ、会話は続ける", async () => {
    sealed.rest = sealed.rest.with(-1, sealed.rest.at(-1)! ^ 1);
    h.server.sessionInstructions = [startOf()];
    run();
    await h.runUntil(() => seen().includes("session_carry_not_received"), 2_000);
    await beats(3);
    expect([restored.map(({ part }) => part), h.server.settles, h.server.carryAsked]).toEqual([["first"], [], ["first", "rest"]]);
    expect(h.server.sessionReports.at(-1)).toMatchObject({ kind: "running" });
  });

  /** 後の分を待つ記録のある状態ディレクトリで、コンテナの動いている nd ランタイムを起動し直す */
  const restart = async (claimed: boolean): Promise<void> => {
    await h.cleanup();
    h = await createStridedHarness({ server: { interval: 2 }, state: { session_generations: [{ session_id: SES, generation: 6 }] } });
    const identity = await generateHybridIdentity();
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(identity));
    sealed.rest = await encrypter.encrypt(PLAIN.rest);
    await writeFile(join(h.dir, RECEIVING_KEY_FILE), identity);
    await mkdir(join(h.dir, "session-carry-arriving"));
    await writeFile(join(h.dir, "session-carry-arriving", `${SES}.json`), JSON.stringify({ created_at: CREATED, omitted: OMITTED.first, claimed }));
    await writeFile(join(h.dir, "session-carry-arriving", `${SES}.rest.age`), "途中");
    h.server.carryAnswer = ready;
    running = true;
    run();
  };

  it("後の分を受け取る前に起動し直しても、待っていた記録から続ける", async () => {
    await restart(true);
    await h.runUntil(() => h.server.settles.length > 0, 2_000);
    expect(h.server.settles).toEqual([{ session_id: SES, generation: 6 }]);
    expect(await createCarryOmittedStore(h.dir, "received").read(SES)).toEqual({ ok: true, omitted: [...OMITTED.first, ...OMITTED.rest] });
  });

  it("起こしてよいと確かめる前に起動し直したら、コンテナが動いていても後の分を受け取らない", async () => {
    await restart(false);
    await beats(4);
    expect([h.server.carryAsked, h.server.settles]).toEqual([[], []]);
    expect(await readdir(join(h.dir, "session-carry-arriving"))).toEqual([`${SES}.json`]);
  });
});

describe("runCommand: 移していないセッション", { timeout: RUN_TIMEOUT_MS }, () => {
  const plain = (): SessionInstruction => {
    const { carry: _carry, ...rest } = startOf();
    return rest;
  };

  it("元の PC の始める指示も、起こす直前に確かめ、断られたら起こさない", async () => {
    h.server.claimResult = "closed";
    h.server.sessionInstructions = [plain()];
    run();
    await h.runUntil(ended, 2_000);
    expect(problemOf()).toMatchObject({ code: "claim_failed" });
    expect([started(), h.server.claims, h.server.carryAsked]).toEqual([false, [{ session_id: SES, generation: 4 }], []]);
  });

  it("フィーチャートグル session_move が Off の間は、尋ねずに今までどおり始める", async () => {
    turn(false);
    h.server.claimResult = "closed";
    h.server.sessionInstructions = [plain()];
    run();
    await h.runUntil(ended, 2_000);
    await beats(2);
    expect(h.server.sessionReports.at(-1)).toMatchObject({ kind: "running" });
    expect(h.server.paths.filter((path) => path.includes("session_carries"))).toEqual([]);
    expect(scripts.some((line) => line.startsWith("fresh-work"))).toBe(false);
    expect(existsSync(join(h.dir, "session-carry-arriving"))).toBe(false);
    expect(await readFile(join(h.dir, "state.json"), "utf8")).not.toContain("carry");
  });
});

describe("起こす直前の確かめ", () => {
  it("上限の間に答えが届かなければ、起こしてよいとしない", async () => {
    const waited: number[] = [];
    const never = async (): Promise<never> => await Promise.reject(new Error("呼ばれない"));
    const receiver = createCarryReceiver({
      dir: h.dir,
      docker,
      work: { open: never },
      containerOf: () => NAMES.container,
      // 列の先頭を送らないので、答えは届かない
      asks: createCarryAsks(() => undefined),
      generationOf: () => 4,
      omitted: createCarryOmittedStore(h.dir, "received"),
      enabled: () => true,
      now: () => 0,
      sleep: async () => undefined,
      timeout: (ms) => {
        waited.push(ms);
        return AbortSignal.abort(new Error("時間切れ"));
      },
      fetch: never,
      onReceived: () => undefined,
      onProblem: () => undefined,
    });
    expect(await receiver.claim(startOf())).toBe(false);
    expect(waited).toEqual([60_000]);
  });
});

/** 受け取りの途中の、今の振る舞いの固定（現状固定テスト。期待値の根拠は、分ける前の実装の出力） */
describe("最初の分の受け取り", () => {
  const IDENT = { session_id: SES, generation: 4 } as const;
  /** 尋ねると受け取り先を返し、fetch は `reply` で答える受け手 */
  const receiving = (reply: (tries: number, signal: AbortSignal) => Promise<Response>) => {
    const [slept, problems]: [number[], object[]] = [[], []];
    let tries = 0;
    const receiver = createCarryReceiver({
      dir: h.dir,
      docker,
      work: { open: async () => ({ runs: "none", interrupted: [], kept: 0, omitted: [] }) },
      containerOf: () => NAMES.container,
      asks: { ...createCarryAsks(() => undefined), ask: async (_id, _route, _body, shape) => shape.parse({ ...ready("first"), request_interval_seconds: 2 }) },
      generationOf: () => 4,
      omitted: createCarryOmittedStore(h.dir, "received"),
      enabled: () => true,
      now: () => 0,
      sleep: async (ms) => void slept.push(ms),
      timeout: () => new AbortController().signal,
      fetch: async (_url, init) => await reply((tries += 1), init!.signal!),
      onReceived: () => undefined,
      onProblem: (kind, fields) => void problems.push({ kind, ...fields }),
    });
    return { receiver, slept, problems, tried: () => tries };
  };
  const arriving = async (): Promise<string[]> => await readdir(join(h.dir, "session-carry-arriving"));

  it("受け取れなければ間を空けて試し直し、受け取れたら戻して、後の分を待つ記録を残す", async () => {
    const { receiver, slept, problems } = receiving(async (tries) => (tries < 3 ? new Response(null, { status: 503 }) : new Response(new Uint8Array(sealed.first))));
    receiver.receive(IDENT);
    expect(receiver.busy()).toBe(true);
    await receiver.restore(IDENT);
    expect([receiver.busy(), slept, problems, await arriving()]).toEqual([false, [3_000, 3_000], [], [`${SES}.json`]]);
    await receiver.forget(SES);
    expect(await arriving()).toEqual([]);
  });

  it("3 回とも受け取れなければあきらめる。知らされた大きさを超えるものは試し直さない", async () => {
    const lost = receiving(async () => new Response(null, { status: 503 }));
    lost.receiver.receive(IDENT);
    await expect(lost.receiver.restore(IDENT)).rejects.toMatchObject({ code: "failed" });
    expect([lost.tried(), lost.problems]).toEqual([3, [{ kind: "session_carry_not_received", session_id: SES, part: "first", reason: "failed" }]]);
    const large = receiving(async () => new Response(new Uint8Array([...sealed.first, 0])));
    large.receiver.receive(IDENT);
    await expect(large.receiver.restore(IDENT)).rejects.toMatchObject({ code: "invalid" });
    expect([large.tried(), large.slept]).toEqual([1, []]);
  });

  it("受け取っている途中に手放すと、打ち切って終わりを待ち、失敗として残さない", async () => {
    const { receiver, problems, tried } = receiving(async (_tries, signal) => await new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error))));
    receiver.receive(IDENT);
    const restoring = receiver.restore(IDENT).catch((error: unknown) => (error as Error).name);
    await expect.poll(tried).toBe(1);
    await receiver.release(SES);
    expect([await restoring, receiver.busy(), problems]).toEqual(["AbortError", false, []]);
  });
});
