import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { OnRejected } from "../src/client.ts";
import { deleteRegistration } from "../src/detach.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { type ApprovalsDeps, createApprovals } from "../src/run/approvals.ts";
import type { RunArea } from "../src/run/area.ts";
import { createArea as cloudTokens } from "../src/run/areas/cloud-tokens.ts";
import { createArea as connectorProofs } from "../src/run/areas/connector-proofs.ts";
import { createArea as missionTokens } from "../src/run/areas/mission-tokens.ts";
import { createArea as receivingKey } from "../src/run/areas/receiving-key.ts";
import { createArea as sessionCarry } from "../src/run/areas/session-carry.ts";
import { createArea as sessionHandoffs } from "../src/run/areas/session-handoffs.ts";
import { createArea as sessionSecrets } from "../src/run/areas/session-secrets.ts";
import type { RunBase } from "../src/run/base.ts";
import type { RunContext } from "../src/run/context.ts";
import { createLink, type Link } from "../src/run/link.ts";
import { type RuntimeState, writeState } from "../src/state.ts";
import { TOKEN } from "./support.ts";

// API が断った要求（4xx）の後の動き（止まる・待つ・送り直す）が、断られたときの処理を渡しても変わらないこと。
// 現状固定。期待値は、処理を渡す前の実装の出力から取った（#3700）。通しで動かして見る種類は run-exchange.test.ts にある

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const REJECTED = { kind: "rejected", status: 400, reason: "body_invalid" };

let dir: string;
let state: RuntimeState;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-refusal-handling-"));
  state = { api: "https://api.example.com", token: TOKEN, machine_state: "online", key_storage: "file", key_jwk: (await createDeviceKey("file", dir)) as Record<string, unknown> };
  await writeState(dir, state);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** どの要求にも `status` を返す API につながる、要求の列 */
function setup(status = 400) {
  const sent: string[] = [];
  const logs: unknown[] = [];
  const fetchStub = async (url: string | URL | Request) => {
    sent.push(String(url).replace("https://api.example.com/v1/machine/", ""));
    return new Response(JSON.stringify({ type: "about:blank", status, reason: "body_invalid" }), { status });
  };
  const ctx = { dir, version: "0.1.0", signer: loadSigner("file", dir), fetch: fetchStub as typeof fetch, sleep: async () => undefined };
  const base = { dir, ctx, initial: state, machineId: "mch_01890a5d-ac96-774b-bcce-0000000000c1", now: () => 1_000, log: (...line: unknown[]) => logs.push(line), io: { err: () => undefined }, persist: async () => undefined } as unknown as RunBase;
  const refused: unknown[] = [];
  const link = createLink(base, [], () => undefined, ({ failed }) => refused.push(failed));
  return { sent, logs, refused, ctx, base, link };
}

/** 1 回断られた種類だけが、4 秒待つ。常駐は止まらない */
const waited = (kind: string) => [[kind, { untilMs: 5_000, delayMs: 4_000 }]];

describe("要求の列に渡した、断られたときの処理", () => {
  type Given = (link: Link, onRejected?: OnRejected) => ReturnType<Link["request"]>;
  const ENTRANCES: readonly [string, Given][] = [
    ["request", async (link, onRejected) => (link.mark("chunk", [SES]), await link.request("local_messages/create", {}, z.unknown(), undefined, onRejected))],
    ["exchange", async (link, onRejected) => await link.exchange("chunk", "local_messages/create", {}, z.unknown(), [SES], onRejected)],
  ];

  it.each(ENTRANCES)("%s は、断られると 1 回呼び、渡さないときと同じ結果・知らせ・待ち・ログにする", async (_name, send) => {
    const rejected: unknown[] = [];
    const run = async (onRejected?: OnRejected) => {
      const { link, sent, logs, refused } = setup();
      const answer = await send(link, onRejected);
      const step = await link.finish(answer.failed);
      return { answer, step, sent, logs, refused, backoffs: [...link.backoffs] };
    };
    const given = await run((failed) => rejected.push(failed));
    expect(rejected).toEqual([expect.objectContaining(REJECTED)]);
    expect(given).toEqual(await run());
    expect(given).toMatchObject({ answer: { data: null, failed: REJECTED }, step: {}, refused: [REJECTED], backoffs: waited("chunk") });
  });

  it.each(ENTRANCES.flatMap(([name, send]) => [200, 503].map((status) => [name, status, send] as const)))("%s は、%i の応答では呼ばない", async (_name, status, send) => {
    const rejected: unknown[] = [];
    await send(setup(status).link, (failed) => rejected.push(failed));
    expect(rejected).toEqual([]);
  });
});

describe("link.request を直に使う領域が断られた後", () => {
  const request = { session_id: SES, generation: 1, public_key: "鍵" };
  /** 1 つ頼み、返った答えを覚える、受け取りの部品 */
  const keeperOf = (answers: unknown[], ...args: unknown[]) => ({ exchange: async (send: (...given: unknown[]) => Promise<unknown>) => void answers.push(await send(...(args.length === 0 ? [request] : args))) });
  const isOn = { isOn: () => true };
  type Case = readonly [string, (context: RunContext) => RunArea, string, (answers: unknown[]) => object, unknown];
  const CASES: readonly Case[] = [
    ["connector_proofs", connectorProofs, "connector_proofs/create", (answers) => ({ connectorProofKeeper: keeperOf(answers) }), null],
    ["cloud_tokens", cloudTokens, "cloud_tokens/list", (answers) => ({ cloudTokenKeeper: keeperOf(answers), cloudTokensChanged: () => false }), null],
    ["mission_tokens", missionTokens, "mission_tokens/create", (answers) => ({ missionTokenKeeper: keeperOf(answers) }), null],
    ["session_secrets", sessionSecrets, "session_secrets/list", (answers) => ({ secretReceiver: keeperOf(answers) }), null],
    // もう送らないと、頼んだ側へ伝える
    ["session_carry", sessionCarry, "session_carries/get", (answers) => ({ carryAsks: keeperOf(answers, SES, "session_carries/get", {}, {}) }), { data: null, settled: true }],
    ["session_handoff", sessionHandoffs, "session_handoffs/get", (answers) => ({ handoffReceiver: keeperOf(answers) }), { handoff: null }],
  ];

  it.each(CASES)("%s は、1 回だけ送り、頼んだ側へ答えを返し、その種類だけを待たせる", async (kind, createArea, route, sessionsOf, answer) => {
    const { sent, base, link } = setup();
    const answers: unknown[] = [];
    const area = createArea({ base, link, sessions: sessionsOf(answers), featureFlags: isOn } as unknown as RunContext);
    expect(await area.steps?.[kind as never as keyof NonNullable<RunArea["steps"]>]?.()).toEqual({});
    expect(sent).toEqual([route]);
    expect(answers).toEqual([answer]);
    expect([...link.backoffs]).toEqual(waited(kind));
  });

  it("受け取りキーの登録は、同じ鍵をもう送らない", async () => {
    const { sent, base, link } = setup();
    const area = receivingKey({ base, link, featureFlags: isOn } as unknown as RunContext);
    expect(area.due?.()).toEqual({ receivingKeyDue: true });
    expect(await area.steps?.receiving_key?.()).toEqual({});
    expect(sent).toEqual(["receiving_keys/create"]);
    expect(area.due?.()).toEqual({ receivingKeyDue: false });
    expect([...link.backoffs]).toEqual(waited("receiving_key"));
  });
});

it("オーガナイザーの返しは、断られた結果をコマンドへ書き戻し、もう送らない", async () => {
  const { sent, base, link } = setup();
  let written: (outcome: unknown) => void;
  const outcome = new Promise((resolve) => (written = resolve));
  const sessions = {
    places: async () => [{ container_id: SES }],
    manager: {},
    jobs: { write_triage_outcome: async (args: unknown) => (written(args), true) },
  };
  const { area } = createApprovals(base, { link, sessions, askersOf: () => [], readSoon: () => undefined, onTouched: () => undefined, tellRefusal: async () => "told" } as unknown as ApprovalsDeps);
  const request_id = "01890a5d-ac96-774b-bcce-0000000000d1";
  const requests = new Map([["triages", new Map([[request_id, JSON.stringify({ request_id, digest: "0".repeat(64), action: "answer", word: "approved" })]])]]);
  await area.readRequests?.({ container_id: SES, requests, mark: null } as never, undefined as never);
  expect(area.due?.()).toMatchObject({ triagesDue: true });
  expect(await area.steps?.triages?.()).toEqual({});
  expect(sent).toEqual(["approval_triages/create"]);
  expect(area.due?.()).toMatchObject({ triagesDue: false });
  expect(await outcome).toMatchObject({ session_id: SES, request_id, outcome: { status: 400, reason: "body_invalid" } });
  expect([...link.backoffs]).toEqual(waited("triages"));
});

it("登録の解除は、決めた回数だけ送り直してから、解除できなかったと返す", async () => {
  const { sent, ctx } = setup();
  const waits: number[] = [];
  expect(await deleteRegistration(ctx, async (ms) => void waits.push(ms))).toBe(false);
  expect(sent).toEqual(["registrations/delete", "registrations/delete", "registrations/delete"]);
  expect(waits).toHaveLength(2);
});
