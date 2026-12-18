import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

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
const CHANGE = { change_id: "nsc_01890a5d-ac96-774b-bcce-0000000000a1", key: "sample.limit", value: "8", expected: null } as const;
const STOP = { session_id: "ses_01890a5d-ac96-774b-bcce-0000000000a2", generation: 1, kind: "stop", repository: "acme/web", branch: null, confirmed: null } as const;
const SETTINGS: Readonly<Record<string, readonly object[]>> = {
  list: [{ kind: "setting", key: "sample.limit", value: 5, scope: "pc", unused: [] }],
  schema: [{ kind: "setting-definition", key: "sample.limit", type: "integer", description: "見本", scopes: ["user", "pc", "container", "repo"], class: "normal", settable: true, pending: false }],
};

/** NDF の動くセッションのコンテナが 1 つあり、その実行が承認を待っている */
const docker: CommandRunner = async (args) => {
  if (args[0] === "version") return ok("29.0.0");
  if (args[0] === "ps") return ok(`${SES} running`);
  if (args[0] === "image") return ok("");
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
const giveAnswer = (server: Server) => void server.answers.push(ANSWER);
const giveInstruction = (server: Server) => void server.sessionInstructions.push(STOP);
const giveChange = (server: Server) => void (server.settingChanges = { user: null, changes: [CHANGE] });

/**
 * 経路・送信の種類・送るものを置く手・200 秒の間に送った数（応答を読めない・拒まれた）。
 * 7 は間隔を延ばしながらの送り直し、4 は 60 秒ごとのハートビートで知らされるたびの送り直し、2 は読み取り 2 つを 1 回ずつ。
 * 拒まれた承認の依頼は、資料が変わるまで送り直さない（1。後ろの依頼を止めない。#1205）
 */
const ROUTES: readonly [string, string, (server: Server) => void, number, number][] = [
  ["local_inputs/list", "inputs", giveInput, 7, 4],
  ["local_input_results/create", "results", giveInput, 7, 4],
  ["approvals/create", "approval", () => undefined, 7, 1],
  ["approval_answers/list", "answers", giveAnswer, 4, 4],
  ["approval_answer_results/create", "answer_results", giveAnswer, 7, 4],
  ["session_instructions/list", "session_instructions", giveInstruction, 4, 4],
  ["session_reports/create", "session_reports", giveInstruction, 7, 4],
  ["auth_logins/list", "auth_logins", knownLogins, 4, 4],
  ["auth_reports/create", "auth_reports", knownLogins, 7, 4],
  ["ndf_setting_reports/create", "settings", () => undefined, 7, 2],
  ["ndf_settings/list", "setting_changes", giveChange, 4, 4],
  ["ndf_setting_results/create", "setting_results", giveChange, 7, 4],
];

/** `route` が `response` を返し続ける間に、最初の 1 回から 200 秒で送った数と、ログに残した理由 */
async function sentWhile(route: string, kind: string, arrange: (server: Server) => void, response: { status: number; body: unknown }): Promise<{ sent: number; reasons: string[] }> {
  h = await createHarness({ server: { interval: 60 } });
  const { server, io, dir } = h;
  arrange(server);
  server.fixed.set(route, response);
  // 開発コンテナの会話への入力を、持ち主が許していない。置かずに断った結果を返す
  await writeFile(join(dir, "dev-containers.json"), JSON.stringify({ added: [], rechecked_at: 0, input: false }));
  const count = () => server.paths.filter((path) => path.endsWith(route)).length;
  h.start({ collector: createCollectorContext(docker, {}, join(dir, "nd-runtime.mjs")), sessionDocker: docker });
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

describe("runCommand: 読めない応答と拒まれた要求（現状固定）", () => {
  it.each(ROUTES)("%s の応答を読めない", async (route, kind, arrange, unread) => {
    expect(await sentWhile(route, kind, arrange, { status: 200, body: { broken: true } })).toEqual({ sent: unread, reasons: ["response_invalid"] });
  });
  it.each(ROUTES)("%s を拒まれた", async (route, kind, arrange, _unread, refused) => {
    expect(await sentWhile(route, kind, arrange, { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } })).toEqual({ sent: refused, reasons: ["400"] });
  });
  it("拒まれた承認の依頼は、工程と理由をログに残す", async () => {
    await sentWhile("approvals/create", "approval", () => undefined, { status: 400, body: { type: "about:blank", status: 400, reason: "invalid" } });
    const logged = h!.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "approval_rejected");
    expect(logged).toEqual([expect.objectContaining({ step: "approve_merge", status: 400, reason: "invalid" })]);
  });
});
