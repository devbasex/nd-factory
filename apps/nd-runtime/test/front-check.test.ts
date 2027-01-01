import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FRONT_DIGEST_VERSION, statusDigest } from "@nd-factory/contracts/front-states";
import type { LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { FRONT_UNSETTLED_MAX, type HeartbeatResponse, type MachineInput, RUNTIME_FEATURES } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { readShownLines } from "../src/diagnosis-reading.ts";
import { openLog } from "../src/logs.ts";
import { createArea } from "../src/run/areas/front-check.ts";
import { type ApprovalsDeps, createApprovals } from "../src/run/approvals.ts";
import type { RunBase } from "../src/run/base.ts";
import { createInputs, type InputsDeps } from "../src/run/inputs.ts";
import { createResends } from "../src/run/resends.ts";
import { addContainerSession, makeContainer } from "./fixtures/collector.ts";
import { CONTAINER_ID, createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine, sampleStatus, writeSessionFile, writeStatusFile } from "./fixtures/sessions.ts";

// 食い違いの照らしの、nd ランタイムの側（docs/nd-factory/detail/decisions.md の「nd ランタイムの側」）。API は偽物で、応答に頼みと記録を載せる

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const OTHER = "ses_01890a5d-ac96-774b-bcce-0000000000b2" as const;
const INPUT_ID = "inp_0190a0b0-0000-7000-8000-000000000001" as const;
const ANSWER_ID = "01890a5d-ac96-774b-bcce-0000000000a1" as const;
const QUESTION = `${"0123456789abcdef".repeat(2)}-1`;
const INPUT: MachineInput = { input_id: INPUT_ID, container_id: CONTAINER_ID, session_id: "w-org", question_id: QUESTION, answers: ["はい"], state: "pending" };
const WAITING = { name: "#12", result: "waiting", step: "approve_merge", reason: null, pr: 80, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", approval: { what: "本番へのマージ" } };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
type FrontRecord = NonNullable<HeartbeatResponse["front_records"]>[number];
const recordOf = (n: number, over: Partial<FrontRecord> = {}): FrontRecord =>
  ({ record_id: `01890a5d-ac96-774b-8cce-00000000000${n}`, session_id: SES, target: "request", reason: "request_missing", found: 1, fixed: 0, asked: 0, noticed: 0, lasted_ms: 300_000, ...over }) as FrontRecord;

/** 承認を待つセッションのコンテナが 1 つある。答えを渡した回数と、`--status` を読んだ回数を数える */
function fakeSession() {
  const state = { items: [WAITING] as object[], given: 0, reads: 0 };
  const docker: CommandRunner = async (args) => {
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(`${SES} running`);
    if (args[0] !== "exec") return { code: 1, stdout: "", stderr: "No such volume" };
    if (args.includes("git")) return ok("https://github.com/acme/web.git\n");
    if (args.includes("--version")) return ok("ndf 12.2.10\n");
    if (args.includes("--status")) {
      state.reads += 1;
      return ok(JSON.stringify({ items: args.includes("supervisor") ? [] : state.items, metrics: { status_version: 1 } }));
    }
    if (args.includes("ask") && args.includes("answer")) {
      state.given += 1;
      return ok("{}");
    }
    if (args.includes("ask")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
    return ok("web");
  };
  return { state, docker };
}

const count = (route: string): number => h!.server.paths.filter((path) => path.endsWith(route)).length;
const unsettled = () => h!.server.heartbeats.at(-1)?.front_unsettled;
const beats = (): number => h!.server.heartbeats.length;
/** 応答に頼みを載せ、その応答を受けるまで進める */
async function ask(...fixes: NonNullable<HeartbeatResponse["front_fixes_wanted"]>): Promise<void> {
  h!.server.frontFixes = fixes;
  await h!.runUntil(() => h!.server.frontFixes.length === 0);
}

async function startSession() {
  const { state, docker } = fakeSession();
  h = await createHarness({ server: { interval: 60 } });
  h.start({ collector: createCollectorContext(docker, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker: docker });
  const waiting = () => h!.server.heartbeats.at(-1)?.approvals_waiting?.[0]?.digests ?? [];
  await h.runUntil(() => waiting().length === 1);
  return { state, waiting, digest: waiting()[0]! };
}

/** 問いを待つ会話が 1 つある */
async function startTalk() {
  h = await createHarness({ server: { interval: 60 } });
  const { relay, projects } = h.fake;
  const path = join(projects, "-work-app", "w-org.jsonl");
  await writeFile(path, jsonlLine(1));
  await writeSessionFile(relay, { id: "w-org", containerId: CONTAINER_ID, role: "organizer", transcriptPath: path });
  const fileOf = (kind: string): string => join(relay, "questions", `w-org.${QUESTION}.${kind}`);
  const open = async (): Promise<void> => {
    await mkdir(join(relay, "questions"), { recursive: true });
    await writeFile(fileOf("open"), "");
  };
  await open();
  const isPlaced = (): boolean => existsSync(fileOf("answer"));
  /** 待っている hook の代わりに、置いた答えを受け取る */
  const consume = async (): Promise<void> => {
    await writeFile(fileOf("result"), JSON.stringify({ input_id: INPUT_ID, delivered: true }));
    for (const kind of ["answer", "open"]) await rm(fileOf(kind));
  };
  return { isPlaced, consume, open };
}

describe("照らしの材料", { timeout: 30_000 }, () => {
  it("使える機能の一覧に front_check を入れる", () => {
    expect(RUNTIME_FEATURES).toContain("front_check");
  });

  it("結果を返していない文の ID を毎回のハートビートに載せ、返し終えたら次から載せない", async () => {
    const { isPlaced, consume } = await startTalk();
    h!.server.inputs = [INPUT];
    h!.start();
    await h!.runUntil(isPlaced);
    const before = beats();
    await h!.runUntil(() => beats() >= before + 3);
    expect(h!.server.heartbeats.slice(before).map((beat) => beat.front_unsettled)).toEqual(Array.from({ length: beats() - before }, () => ({ inputs: [INPUT_ID], answers: [] })));
    await consume();
    await h!.runUntil(() => h!.server.inputs.length === 0);
    const settled = beats();
    await h!.runUntil(() => beats() > settled);
    expect(unsettled()).toEqual({ inputs: [], answers: [] });
  });

  it("渡せた回答の ID は、依頼が待っている一覧から消えるまで載せる", async () => {
    const { state, digest } = await startSession();
    h!.server.answers.push({ kind: "ask", answer_id: ANSWER_ID, container_id: SES, repository: "acme/web", issue: 12, digest, question_id: "0123456789abcdef".repeat(2), option: "進める", note: null, by: "acme-dev" });
    await h!.runUntil(() => unsettled()?.answers.length === 1);
    expect(unsettled()?.answers).toEqual([ANSWER_ID]);
    h!.server.answers = [];
    state.items = [];
    const gone = () => h!.server.heartbeats.findIndex((beat, i) => i > 0 && beat.approvals_waiting?.[0]?.digests.length === 0);
    await h!.runUntil(() => gone() > 0 && beats() > gone() + 1);
    expect(h!.server.heartbeats.slice(gone() + 1).every((beat) => beat.front_unsettled?.answers.length === 0)).toBe(true);
    expect(state.given).toBe(1);
  });

  it("文と回答の ID は、それぞれ上限の件数まで載せる", async () => {
    const uuidOf = (i: number): string => `01890a5d-ac96-774b-8cce-${String(i).padStart(12, "0")}`;
    const all = Array.from({ length: FRONT_UNSETTLED_MAX + 1 }, (_, i) => i);
    const link = (data: object) => ({ exchange: async () => ({ data, failed: null }), finish: async () => ({}) });
    const base = { dir: "", log: () => undefined, now: () => 0, waker: { wake: () => undefined }, status: { paused: false } } as unknown as RunBase;
    const inputs = createInputs(base, { link: link({ inputs: all.map((i) => ({ ...INPUT, input_id: `inp_${uuidOf(i)}` })) }), jobs: {}, onTouched: () => undefined } as unknown as InputsDeps);
    await inputs.area.steps?.inputs?.();
    expect(inputs.unsettled()).toEqual(all.slice(0, -1).map((i) => `inp_${uuidOf(i)}`));
    // どれも渡している途中
    const sessions = { jobs: {}, places: () => new Promise(() => undefined), manager: {} };
    const approvals = createApprovals(base, { link: link({ answers: all.map((i) => ({ answer_id: uuidOf(i), container_id: SES, digest: "0".repeat(64), kind: "ask" })) }), sessions, onTouched: () => undefined } as unknown as ApprovalsDeps);
    await approvals.area.steps?.answers?.();
    expect(approvals.unsettled()).toEqual(all.slice(0, -1).map(uuidOf));
  });

  it("控えと頼みは上限まで持ち、古いものから忘れる", () => {
    const resends = createResends<number>();
    for (let i = 0; i <= 200; i += 1) resends.keep(String(i), i);
    expect([resends.ask("0"), resends.ask("1"), resends.ask("200")]).toEqual([false, true, true]);
    expect(resends.due()).toEqual([1, 200]);
  });
});

/** 会話の状態を持つセッションが 1 つ動いている。計画の側は run-queues.test.ts が確かめる */
async function startStatus() {
  h = await createHarness({ server: { interval: 60 } });
  const container = await makeContainer(h.docker.root, SES);
  await addContainerSession(container, "w-ses", { content: "{}\n" });
  await writeStatusFile(container.dir, "w-ses", sampleStatus());
  h.start({ sessionDocker: fakeSession().docker });
  const sent = () => h!.server.heartbeats.flatMap(({ statuses = [] }) => statuses.map(({ container_id, status }) => [container_id, status]));
  await h.runUntil(() => sent().length === 1);
  return { container, sent };
}

describe("会話の状態の要約値", { timeout: 30_000 }, () => {
  it("値を送らない回も、最後に読んだ値の要約値を毎回載せる。値は変わるまで送り直さない", async () => {
    const { sent } = await startStatus();
    const before = beats();
    await h!.runUntil(() => beats() >= before + 3);
    expect(sent()).toHaveLength(1);
    const digests = { version: FRONT_DIGEST_VERSION, statuses: [{ container_id: SES, session_id: "w-ses", digest: statusDigest(sampleStatus() as LocalSessionStatus) }], queues: [] };
    expect(h!.server.heartbeats.slice(before).map((beat) => beat.front_digests)).toEqual(Array.from({ length: beats() - before }, () => digests));
  });

  it("送り直しを頼まれたら、変わっていなくても次のハートビートで 1 回だけ送る", async () => {
    const { sent } = await startStatus();
    await ask({ kind: "state", session_id: SES });
    const asked = beats();
    await h!.runUntil(() => beats() >= asked + 3);
    expect(sent()).toEqual([[SES, sampleStatus()], [SES, sampleStatus()]]);
  });
});

describe("直しの頼み", { timeout: 30_000 }, () => {
  it("返し終えた文は、結果だけを次の要求で送り直し、会話へ渡し直さない", async () => {
    const { isPlaced, consume, open } = await startTalk();
    h!.server.inputs = [INPUT];
    h!.start();
    await h!.runUntil(isPlaced);
    await consume();
    await h!.runUntil(() => h!.server.inputs.length === 0);
    // サーバーに結果が残らず、渡している途中のままになった。同じ問いがまた開いても、答えを置かない
    await open();
    h!.server.inputResults = [];
    h!.server.inputs = [{ ...INPUT, state: "claimed" }];
    await ask({ kind: "result", session_id: SES, of: "input", id: INPUT_ID });
    await h!.runUntil(() => h!.server.inputResults.length > 0);
    await h!.runFor(130_000);
    expect(h!.server.inputResults).toEqual([{ input_id: INPUT_ID, state: "delivered" }]);
    expect(isPlaced()).toBe(false);
  });

  it("結果の残っていない文も、会話へ渡し直さない", async () => {
    const { isPlaced } = await startTalk();
    h!.server.inputs = [{ ...INPUT, state: "claimed" }];
    h!.server.frontFixes = [{ kind: "result", session_id: SES, of: "input", id: INPUT_ID }];
    h!.start();
    await h!.runUntil(() => count("local_inputs/list") > 1);
    expect([isPlaced(), h!.server.inputResults, unsettled()?.inputs]).toEqual([false, [], []]);
  });

  it("渡せなかった回答は、結果だけを送り直す", async () => {
    const { state } = await startSession();
    const answer = { kind: "approval", answer_id: ANSWER_ID, container_id: SES, repository: "acme/web", issue: 12, digest: "0".repeat(64), word: "approved", reason: null } as const;
    h!.server.answers.push(answer);
    await h!.runUntil(() => h!.server.answerResults.length === 1);
    h!.server.answers.push(answer);
    await ask({ kind: "result", session_id: SES, of: "answer", id: ANSWER_ID });
    await h!.runUntil(() => h!.server.answerResults.length === 2);
    await h!.runFor(70_000);
    expect(h!.server.answerResults).toEqual([h!.server.answerResults[0], h!.server.answerResults[0]]);
    expect(state.given).toBe(0);
  });

  it.each([
    ["一覧の読み直し", { kind: "waiting", session_id: SES }],
    ["控えの無い回答の結果", { kind: "result", session_id: SES, of: "answer", id: ANSWER_ID }],
  ] as const)("%sを頼まれると、待っている一覧を読み直して、次の間隔を待たずに送る", async (_name, fix) => {
    const { state, waiting, digest } = await startSession();
    const { reads } = state;
    await ask(fix);
    const [at, sent] = [h!.clock.now(), beats()];
    await h!.runUntil(() => beats() > sent);
    expect(h!.clock.now() - at).toBeLessThan(30_000);
    expect(state.reads).toBeGreaterThan(reads);
    expect(waiting()).toEqual([digest]);
    expect(state.given).toBe(0);
  });

  it("待っている依頼の資料を、中身を変えずに送り直す。拒まれた後も、頼まれたら送る", async () => {
    const { state, digest } = await startSession();
    h!.server.wantedApprovals = [{ container_id: SES, digest: digest as never }];
    await h!.runUntil(() => h!.server.approvals.length === 1);
    await ask({ kind: "material", session_id: SES, digest: digest as never });
    await h!.runUntil(() => h!.server.approvals.length === 2);
    expect(h!.server.approvals[1]).toEqual(h!.server.approvals[0]);

    h!.server.fixed.set("approvals/create", { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } });
    await ask({ kind: "material", session_id: SES, digest: digest as never });
    await h!.runUntil(() => count("approvals/create") === 3);
    h!.server.fixed.delete("approvals/create");
    await ask({ kind: "material", session_id: SES, digest: digest as never });
    await h!.runUntil(() => h!.server.approvals.length === 3);

    // 待たなくなった依頼の資料は送らない
    state.items = [];
    await h!.runUntil(() => h!.server.heartbeats.at(-1)?.approvals_waiting?.[0]?.digests.length === 0);
    await ask({ kind: "material", session_id: SES, digest: digest as never });
    await h!.runFor(70_000);
    expect(h!.server.approvals).toHaveLength(3);
    // 承認・回答・取り下げは、代わりに行わない
    expect([state.given, count("approval_triages/create"), count("approval_answer_results/create")]).toEqual([0, 0, 0]);
  });
});

describe("記録", { timeout: 30_000 }, () => {
  const lines = () => h!.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "front_checked");

  it("1 件を 1 行で残して受け取ったと返し、起き直した後に同じ記録が届いても増やさない", async () => {
    await startSession();
    // 同じセッションと理由の記録が並んでも、どちらも残す
    const records = [recordOf(1), recordOf(2, { target: "settled_request" })];
    h!.server.frontRecords = records;
    await h!.runUntil(() => h!.server.frontRecords.length === 0);
    expect(h!.server.heartbeats.at(-1)?.front_records_taken).toEqual(records.map(({ record_id }) => record_id));
    expect(lines().map(({ target }) => target)).toEqual(["request", "settled_request"]);
    const sent = beats();
    await h!.runUntil(() => beats() > sent);
    expect(h!.server.heartbeats.at(-1)).not.toHaveProperty("front_records_taken");

    await h!.stop();
    h!.server.frontRecords = records;
    h!.start();
    await h!.runUntil(() => h!.server.frontRecords.length === 0);
    expect(lines()).toHaveLength(2);
  });

  it("頼みも記録も無いときは、結果・資料・一覧を送り直さず、行も増やさない。記録だけが届いても、要求は増えない", async () => {
    const sentIn = async (records: FrontRecord[]): Promise<string[]> => {
      await startSession();
      const before = h!.server.paths.length;
      h!.server.frontRecords = records;
      await h!.runFor(600_000);
      return h!.server.paths.slice(before).map((path) => path.split("/v1/machine/").at(-1)!);
    };
    const quiet = await sentIn([]);
    expect(lines()).toEqual([]);
    expect(quiet.filter((path) => /local_input_results|approval/.test(path))).toEqual([]);
    expect(quiet.filter((path) => path === "heartbeats/create").length).toBeLessThanOrEqual(11);
    await h!.cleanup();
    expect(await sentIn([recordOf(1)])).toEqual(quiet);
  });

  it("残した記録の ID のファイルが壊れていれば、読めないことをログに残して続ける。ファイルが無いだけなら残さない", async () => {
    h = await createHarness();
    const { dir } = h;
    const warned: string[] = [];
    const logger = { info: () => undefined, warn: (msg: string) => warned.push(msg), failed: () => false };
    const quiet = { unsettled: () => [] } as never;
    const start = async () => await createArea({ base: { dir, logger, status: { paused: true } } as never, approvals: quiet, inputs: quiet, readings: quiet, notices: quiet, queues: quiet });
    await start();
    expect(warned).toEqual([]);
    await writeFile(join(dir, "front-records.json"), "{");
    const area = await start();
    expect(warned).toEqual(["front_records_unreadable"]);
    area.heard?.({ request_interval_seconds: 60, front_records: [recordOf(1)] } as HeartbeatResponse, []);
    expect(area.heartbeat?.().front_records_taken).toEqual([recordOf(1).record_id]);
  });

  it("nd-diagnose が読む行には、自分のセッションの数と理由だけが載る。ログに書けなければ、受け取ったと返さない", async () => {
    h = await createHarness();
    const { dir } = h;
    const real = openLog(dir, h.clock.now);
    let isFull = true;
    const logger = { ...real, failed: () => isFull };
    const quiet = { unsettled: () => [] } as never;
    const area = await createArea({ base: { dir, logger, status: { paused: true } } as never, approvals: quiet, inputs: quiet, readings: quiet, notices: quiet, queues: quiet });
    const hear = (...front_records: FrontRecord[]): void => area.heard?.({ request_interval_seconds: 60, front_records } as HeartbeatResponse, []);
    hear(recordOf(1, { session_id: OTHER as never, found: 4242 }));
    expect(area.heartbeat?.()).not.toHaveProperty("front_records_taken");
    isFull = false;
    hear(recordOf(2, { found: 2, fixed: 1 }));
    expect(area.heartbeat?.().front_records_taken).toEqual([recordOf(2).record_id]);
    const shown = await readShownLines(dir, { since: "", until: "\uffff", kinds: ["front"] }, { containerId: SES, hidden: [] });
    const { record_id: _id, ...fields } = recordOf(2, { found: 2, fixed: 1 });
    expect(shown.lines.map((line) => line.fields)).toEqual([fields]);
    expect(JSON.stringify(shown)).not.toContain("4242");
    expect(await readFile(join(dir, "front-records.json"), "utf8").catch(() => "")).not.toContain(SES);
  });
});
