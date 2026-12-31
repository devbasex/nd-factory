import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import type { RunDeps } from "../src/run/deps.ts";
import { readRuntimeStatus } from "../src/status.ts";
import { A, fakeDocker, WEB } from "./fixtures/detach-docker.ts";
import { CONTAINER_ID, createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine, writeSessionFile } from "./fixtures/sessions.ts";

// 種類ごとの 1 回のやり取りで、応答を読めないときと拒まれたときに、いつ送り直すか。
// 現状固定。期待値は、送る手順をまとめる前の実装の出力から取った（#1067）

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const WAITING = { name: "#12", result: "waiting", step: "approve_merge", reason: null, pr: 80, usd: 0, updated_at: "2026-12-13T14:00:00+00:00", approval: { what: "本番へのマージ" } };
const LOGIN = { login_id: "aul_01890a5d-ac96-774b-bcce-0000000000a1", kind: "claude", name: null, state: "requested", sealed: null };
const INPUT: MachineInput = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: "c1", session_id: "w-gone", question_id: null, answers: ["文"], state: "pending" };
const ANSWER = { kind: "approval", answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", container_id: SES, repository: "acme/web", issue: 12, digest: "0".repeat(64), word: "approved", reason: null } as const;
const SETTINGS: Readonly<Record<string, readonly object[]>> = {
  list: [{ kind: "setting", key: "sample.limit", value: 5, scope: "pc", unused: [] }],
  schema: [{ kind: "setting-definition", key: "sample.limit", type: "integer", description: "見本", scopes: ["user", "pc", "container", "repo"], class: "normal", settable: true, pending: false }],
};

/** NDF の動くセッションのコンテナが 1 つあり、その実行が承認を待っている */
const docker: CommandRunner = async (args) => {
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "ps") return ok(`${SES} running`);
  if (args[0] === "image") return ok("sha256:作り物\n");
  if (args.includes("settings")) return ok(JSON.stringify({ items: SETTINGS[args.at(-1) ?? ""] ?? [], metrics: { format: 1, ndf_version: "12.3.20" } }));
  if (args[0] !== "exec") return { code: 1, stdout: "", stderr: "No such volume" };
  if (args.includes("git")) return ok("https://github.com/acme/web.git\n");
  if (args.includes("--version")) return ok("ndf 12.2.10\n");
  if (args.includes("--status")) return ok(JSON.stringify({ items: args.includes("supervisor") ? [] : [WAITING], metrics: { status_version: 1 } }));
  if (args.includes("ask")) return ok(JSON.stringify({ items: [], metrics: { ask_version: 1 } }));
  return ok("web");
};

type Server = Harness["server"];
const knownLogins = (server: Server) => {
  server.fixed.set("heartbeats/create", { status: 200, body: { request_interval_seconds: 60, has_auth_logins: true } });
  server.fixed.set("auth_logins/list", { status: 200, body: { logins: [LOGIN], request_interval_seconds: 60 } });
};
const giveInput = (server: Server) => void server.inputs.push(INPUT);
const giveTalk = async (_server: Server, fake: Harness["fake"]) => {
  const path = join(fake.projects, "-work-app", "talk.jsonl");
  await writeFile(path, jsonlLine(1));
  await writeSessionFile(fake.relay, { id: "w-talk", containerId: CONTAINER_ID, role: "organizer", transcriptPath: path });
};
const giveAnswer = (server: Server) => void server.answers.push(ANSWER);

/**
 * 経路・送信の種類・送るものを置く手・200 秒の間に送った数（応答を読めない・拒まれた）。
 * 7 は間隔を延ばしながらの送り直し、4 は 60 秒ごとのハートビートで知らされるたびの送り直し、2 は読み取り 2 つを 1 回ずつ。
 * 拒まれた承認の依頼は、資料が変わるまで送り直さない（1。後ろの依頼を止めない。#1205）。
 * ほかの種類も同じ手順（run/context.ts の exchange）で送るので、送り直し方の違うものと、フロントからの文・承認・認証だけを確かめる
 */
const ROUTES: readonly [string, string, (server: Server) => void, number, number][] = [
  ["local_inputs/list", "inputs", giveInput, 7, 4],
  ["local_input_results/create", "results", giveInput, 7, 4],
  ["approvals/create", "approval", () => undefined, 7, 1],
  ["approval_answers/list", "answers", giveAnswer, 4, 4],
  ["approval_answer_results/create", "answer_results", giveAnswer, 7, 4],
  ["auth_logins/list", "auth_logins", knownLogins, 4, 4],
  ["auth_reports/create", "auth_reports", knownLogins, 7, 4],
  ["ndf_setting_reports/create", "settings", () => undefined, 7, 2],
];

/** `route` が `response` を返し続ける間に、最初の 1 回から 200 秒で送った数と、ログに残した理由 */
async function sentWhile(route: string, kind: string, arrange: (server: Server, fake: Harness["fake"]) => void | Promise<void>, response: { status: number; body: unknown }, deps?: Partial<RunDeps>): Promise<{ sent: number; reasons: string[] }> {
  h = await createHarness({ server: { interval: 60 } });
  const { server, io, dir } = h;
  await arrange(server, h.fake);
  server.fixed.set(route, response);
  // 開発コンテナの会話への入力を、持ち主が許していない。置かずに断った結果を返す
  await writeFile(join(dir, "dev-containers.json"), JSON.stringify({ added: [], rechecked_at: 0, input: false }));
  const count = () => server.paths.filter((path) => path.endsWith(route)).length;
  h.start(deps ?? { collector: createCollectorContext(docker, {}, join(dir, "nd-runtime.mjs")), sessionDocker: docker });
  if (route === "approvals/create") {
    // 求める資料は、待っている承認の要約値で指す
    const waiting = () => server.heartbeats.at(-1)?.approvals_waiting?.[0];
    await h.runUntil(() => waiting() !== undefined);
    server.wantedApprovals = [{ container_id: SES, digest: waiting()!.digests[0]! }];
  }
  await h.runUntil(() => count() > 0);
  await h.runFor(200_000);
  const failures = io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "send_failed");
  expect(new Set(failures.map((line) => line["kind"]))).toEqual(new Set([kind]));
  return { sent: count(), reasons: [...new Set(failures.map((line) => String(line["reason"])))] };
}

// 200 秒の間のやり取りを通すので、混んだ PC では既定の 5 秒に収まらない
describe("runCommand: 読めない応答と拒まれた要求（現状固定）", { timeout: 30_000 }, () => {
  it.each(ROUTES)("%s の応答を読めない", async (route, kind, arrange, unread) => {
    expect(await sentWhile(route, kind, arrange, { status: 200, body: { broken: true } })).toEqual({ sent: unread, reasons: ["response_invalid"] });
  });
  it.each(ROUTES)("%s を拒まれた", async (route, kind, arrange, _unread, refused) => {
    expect(await sentWhile(route, kind, arrange, { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } })).toEqual({ sent: refused, reasons: ["400"] });
  });
  // 送るものか docker を、上の表と別に用意する種類。期待値は、断られたときの処理を渡す前の実装の出力から取った（#3700）
  it.each<[string, string, Parameters<typeof sentWhile>[2], Partial<RunDeps>, number]>([
    ["heartbeats/create", "heartbeat", () => undefined, {}, 7],
    ["local_messages/create", "chunk", giveTalk, {}, 7],
    ["runtime_updates/create", "runtime_update", (server) => void server.fixed.set("heartbeats/create", { status: 200, body: { request_interval_seconds: 60, has_runtime_update: true } }), {}, 4],
    ["detach_changes/update", "detach_changes", (server) => void (server.detachWanted = { detach_id: "0193a1b2-0000-7000-8000-000000000001", answers: null }), { sessionDocker: fakeDocker({ [A]: [WEB] }).runner }, 6],
  ])("%s を拒まれても、止まらずに待ってから送り直す", async (route, kind, arrange, deps, refused) => {
    expect(await sentWhile(route, kind, arrange, { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } }, deps)).toEqual({ sent: refused, reasons: ["400"] });
  });
  it("拒まれた承認の依頼は、工程と理由をログに残す", async () => {
    await sentWhile("approvals/create", "approval", () => undefined, { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } });
    const logged = h!.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "approval_rejected");
    expect(logged).toEqual([expect.objectContaining({ step: "approve_merge", status: 400, reason: "invalid" })]);
  });
});

describe("runCommand: 束の 1 件だけが断られた入力の結果（#3829）", { timeout: 30_000 }, () => {
  it("断られた件を運んだセッションの ID だけを、ログに残す", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const { server, io, dir } = h;
    server.inputs.push(INPUT, { ...INPUT, input_id: "inp_0190a0b0-0000-7000-8000-000000000002", container_id: "c2" });
    server.fixed.set("local_input_results/create", { status: 200, body: { results: ["recorded", { result: "refused", reason: "item_invalid", next: "none" }], request_interval_seconds: 60 } });
    // どちらの入力も、置かずに断った結果を 1 つの要求で返す
    await writeFile(join(dir, "dev-containers.json"), JSON.stringify({ added: [], rechecked_at: 0, input: false }));
    h.start({ collector: createCollectorContext(docker, {}, join(dir, "nd-runtime.mjs")), sessionDocker: docker });
    const refused = () => io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "item_refused");
    await h.runUntil(() => refused().length > 0);
    expect(refused()[0]).toMatchObject({ session_id: "c2", operation: "local_input_results/create", reason: "item_invalid" });
  });
});

describe("runCommand: 応答の返らない送信", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("上限の後に、つながらないときの間隔の延ばし方で送り直す", async () => {
    // 上限の長さは client.test.ts が確かめる。ここでは待たずに、時間切れにする
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("timeout", "TimeoutError")));
    h = await createHarness();
    const { clock, io } = h;
    const sentAt: number[] = [];
    const silent: typeof fetch = async (_url, init) => {
      sentAt.push(clock.now());
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted === true) reject(signal.reason as Error);
      });
    };
    h.start({ fetch: silent });
    await h.runUntil(() => sentAt.length >= 6);
    expect(sentAt.slice(1, 6).map((at, i) => at - sentAt[i]!)).toEqual([4_000, 8_000, 16_000, 32_000, 60_000]);
    const failures = io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "send_failed");
    expect(new Set(failures.map((line) => line["reason"]))).toEqual(new Set(["network"]));
    expect((await readRuntimeStatus(h.dir))?.last_failure).toMatchObject({ reason: "network", network: "timeout" });
  });
});
