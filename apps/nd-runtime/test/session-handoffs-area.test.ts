import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTAKE_REASONS } from "../src/approvals-status.ts";
import { createRefusalNotices } from "../src/refusal-notices.ts";
import { createArea } from "../src/run/areas/session-handoffs.ts";
import type { RunContext } from "../src/run/context.ts";
import { sha256Hex } from "../src/tail.ts";

// 引継ぎ文書の領域が、全部ではない一覧に印を付けて送り、登録の無いリポジトリの文書の知らせを会話へ 1 回だけ置くこと（#3655）

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const doc = (repository: string, name: string, body = "本文\n") => ({ repository, name, purpose: null, written_at: null, body, sha256: sha256Hex(body) });
const KNOWN = doc("acme/web", "known");
const STRANGER = doc("acme/unknown", "stranger");
const REDUCED = { result: "reduced", reason: "repository_unregistered", next: "register", detail: { remaining: 1 }, unregistered: ["stranger"], request_interval_seconds: 60 };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-handoffs-area-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup() {
  const requests: unknown[] = [];
  const told: { sessionId: string; text: string }[] = [];
  const state = { note: { handoffs: [KNOWN, STRANGER], too_large: 0 } as object, answer: REDUCED as object, open: true };
  const { tell } = createRefusalNotices({
    dir,
    reasons: INTAKE_REASONS,
    sendToOrganizer: async (sessionId, text) => {
      if (state.open) told.push({ sessionId, text });
      return state.open;
    },
    now: () => 1_000,
    logger: { warn: () => undefined },
  });
  const context = {
    base: { log: () => undefined },
    link: { exchange: async (_kind: string, _route: string, body: unknown) => (requests.push(body), { data: state.answer, failed: null }), finish: async () => ({}) },
    sessions: { handoffReceiver: { due: () => false }, jobs: { read_handoffs: async () => state.note }, manager: { state: async () => ({ sessions: [{ session_id: SES, state: "running" }] }) } },
    tellRefusal: tell,
  } as unknown as RunContext;
  const area = createArea(context);
  /** 写しを読み、送るものがあれば送る */
  const round = async (note?: object): Promise<void> => {
    if (note !== undefined) state.note = note;
    await area.readSessions?.();
    if (area.due?.().sessionHandoffsDue === true) await area.steps?.session_handoffs?.();
  };
  return { requests, told, state, round };
}

describe("一覧を送る", () => {
  it("全部ではない一覧にだけ、印を付けて送る", async () => {
    const at = setup();
    await at.round({ handoffs: [KNOWN], too_large: 1, complete: false });
    await at.round({ handoffs: [KNOWN], too_large: 0 });
    expect(at.requests).toEqual([
      { session_id: SES, handoffs: [KNOWN], complete: false },
      { session_id: SES, handoffs: [KNOWN] },
    ]);
  });
});

describe("登録の無いリポジトリの文書の知らせ", () => {
  it("数・理由・登録の案内を、出した側の会話へ置く", async () => {
    const at = setup();
    await at.round();
    expect(at.told).toEqual([{ sessionId: SES, text: expect.stringMatching(/プロジェクトに登録していない.*repository_unregistered.*1 件.*リポジトリを登録/) }]);
  });

  it("同じ中身がもう一度送られても増えず、その文書の中身が変わればもう 1 回届く", async () => {
    const at = setup();
    await at.round();
    await at.round({ handoffs: [doc("acme/web", "known", "直した"), STRANGER], too_large: 0 });
    expect([at.requests.length, at.told.length]).toEqual([2, 1]);
    await at.round({ handoffs: [KNOWN, doc("acme/unknown", "stranger", "直した")], too_large: 0 });
    expect(at.told).toHaveLength(2);
  });

  it("会話へ置けなければ、次に読むときに置く", async () => {
    const at = setup();
    at.state.open = false;
    await at.round();
    expect(at.told).toEqual([]);
    at.state.open = true;
    await at.round();
    expect([at.requests.length, at.told.length]).toEqual([1, 1]);
  });

  it("受けた（recorded）と返されたら、会話へ何も置かない", async () => {
    const at = setup();
    at.state.answer = { result: "recorded", request_interval_seconds: 60 };
    await at.round();
    expect(at.told).toEqual([]);
  });
});
