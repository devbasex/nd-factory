import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HeartbeatRequest, heartbeatResponse, RUNTIME_FEATURES, WAITING_APPROVALS_MAX } from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalIntake, PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TriageOutcome } from "../src/approval-triages.ts";
import { INTAKE_REASONS } from "../src/approvals-status.ts";
import { approvalLines } from "../src/approvals-preview.ts";
import type { OnRejected, Rejected } from "../src/client.ts";
import { createRefusalNotices, type RefusalNotice } from "../src/refusal-notices.ts";
import { type ApprovalsDeps, createApprovals } from "../src/run/approvals.ts";
import type { RunBase } from "../src/run/base.ts";
import { waitingPlaces } from "../src/session-approvals.ts";

// サーバーが断った・待たせている承認を、会話と `nd-approvals` に出す（#3493・#3614）。サーバーの応答とコンテナは偽物で、承認の領域（run/approvals.ts）と知らせる部品は本物

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as PlaceApprovals["container_id"];
const DIGEST = "a".repeat(64);
const OTHER = "b".repeat(64);
const REQUEST_ID = "01890a5d-ac96-774b-8cce-0000000000b1";
const HELD = { result: "held", reason: "repository_unregistered", next: "register" };
const REFUSED = { result: "refused", reason: "not_found", next: "none" };
const REJECTED = { kind: "rejected", status: 400, reason: "body_invalid" };
const heldOf = (digest: string) => ({ container_id: SES, digest, reason: "repository_unregistered", next: "register" });
const UNKNOWN = "受付は確かめられません";

let dir: string;
/** 頼んだ知らせのうち、終わりを待っていないもの */
let tells: Promise<unknown>[];
beforeEach(async () => {
  tells = [];
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-intakes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const approvalOf = (digest: string, issue: number) => ({ repository: "acme/lost", issue, pr: null, step: "approve_design", what: "設計の承認", digest, material: {}, source: "run" }) as unknown as PlaceApprovals["approvals"][number];

/** 会話に出た文・コンテナに置いた受付の結果と、その PC の nd ランタイム。make を呼び直すと、起き直した後になる */
function setup() {
  const state = {
    waiting: [approvalOf(DIGEST, 41)],
    /** 承認を送った応答。4xx は kind を持つ */
    answer: { result: "recorded" } as Record<string, unknown>,
    triage: { result: "recorded", question_id: null } as Record<string, unknown>,
    isOrganizerOpen: true,
    file: null as readonly ApprovalIntake[] | null,
    outcomes: [] as TriageOutcome[],
    told: [] as string[],
    tried: 0,
    sent: 0,
  };
  const make = () => {
    const exchange = async (kind: string, _route: string, _body: unknown, _shape: unknown, _sessions?: unknown, onRejected?: OnRejected) => {
      if (kind === "approval") state.sent += 1;
      const answer = kind === "approval" ? state.answer : "kind" in state.triage ? state.triage : { results: [state.triage] };
      if (!("kind" in answer)) return { data: answer, failed: null };
      onRejected?.(answer as Rejected);
      return { data: null, failed: answer };
    };
    const jobs = {
      read_approvals: async () => [{ container_id: SES, repository: "acme/web", approvals: state.waiting, unread: [] }],
      write_approvals_status: async ({ approvals }: { approvals: readonly ApprovalIntake[] }) => {
        state.file = approvals;
        return true;
      },
      write_triage_outcome: async ({ outcome }: { outcome: TriageOutcome }) => state.outcomes.push(outcome) > 0,
    };
    const notices = createRefusalNotices({
      dir,
      reasons: INTAKE_REASONS,
      sendToOrganizer: async (_id, text) => {
        state.tried += 1;
        if (state.isOrganizerOpen) state.told.push(text);
        return state.isOrganizerOpen;
      },
      now: () => 1_000,
      logger: { warn: () => undefined },
    });
    const base = { dir, log: () => undefined, now: () => 1_000, signal: undefined };
    const deps = {
      link: { exchange, finish: async () => ({}), handleFailure: () => ({}) },
      sessions: { jobs, places: async () => [{ container_id: SES }], pausedIds: async () => new Set(), manager: {} },
      askersOf: () => new Map(),
      readSoon: () => undefined,
      onTouched: () => undefined,
      tellRefusal: (notice: RefusalNotice) => {
        const done = notices.tell(notice);
        tells.push(done);
        return done;
      },
    };
    const approvals = createApprovals(base as unknown as RunBase, deps as unknown as ApprovalsDeps);
    /** ハートビート 1 回。response は応答に足す欄 */
    const heartbeat = async (response: object = {}): Promise<void> => {
      approvals.area.heard?.(heartbeatResponse.parse({ request_interval_seconds: 60, ...response }), []);
      approvals.area.reported?.({ approvals_waiting: waitingPlaces(approvals.waiting() ?? []) } as HeartbeatRequest);
      await settle();
    };
    const send = async (): Promise<void> => {
      await approvals.area.steps?.approval?.();
      await settle();
    };
    /** 承認を読み、サーバーが資料を求め、送る */
    const submit = async (response: object = {}): Promise<void> => {
      await approvals.read(1_000);
      await heartbeat({ approvals_wanted: state.waiting.map(({ digest }) => ({ container_id: SES, digest })), ...response });
      await send();
    };
    const triage = async (): Promise<TriageOutcome | undefined> => {
      const item = { request_id: REQUEST_ID, digest: DIGEST, action: "answer", word: "approved" };
      await approvals.area.readRequests?.({ container_id: SES, requests: new Map([["triages", new Map([[REQUEST_ID, JSON.stringify(item)]])]]), mark: null }, {} as never);
      await approvals.area.steps?.triages?.();
      await vi.waitFor(() => expect(state.outcomes).toHaveLength(1));
      return state.outcomes[0];
    };
    return { approvals, heartbeat, send, submit, triage };
  };
  return { state, make };
}
/** 裏で続く書き込みと知らせを終わらせる。知らせは、印を一時ディレクトリへ書き終えるまで待つ */
const settle = async (): Promise<void> => {
  const flush = async (): Promise<void> => await new Promise((resolve) => setImmediate(resolve));
  await flush();
  while (tells.length > 0) {
    await Promise.all(tells.splice(0));
    await flush();
  }
};
/** コンテナの中の `nd-approvals` が、置かれたファイルから出す「受付」の欄 */
const intakeOf = ({ waiting, file }: { waiting: PlaceApprovals["approvals"]; file: readonly ApprovalIntake[] | null }, digest = DIGEST): string | undefined =>
  approvalLines([{ container_id: SES, repository: "acme/web", approvals: waiting, unread: [] }], new Map(), new Map(), new Map((file ?? []).map((one) => [one.digest, one])))
    .map((line) => line.split("\t"))
    .find((fields) => fields[5] === digest)
    ?.at(-1);

describe("サーバーへ知らせる機能", () => {
  it("承認の、理由の付いた結果を読めると知らせる", () => {
    expect(RUNTIME_FEATURES).toContain("approval_refusals");
  });
});

describe("nd-approvals の行の受付", () => {
  it.each([
    ["受けた", { result: "recorded" }, "受付済み"],
    ["待たせている", HELD, "待たせています: リポジトリが未登録です。持ち主が登録すると続きます"],
    ["断った", REFUSED, "断られました: サーバーに、このセッションの記録がありません。次にすること: できることはありません"],
    ["4xx", REJECTED, "断られました: 承認の資料の形が違います。次にすること: 内容を直して、出し直してください"],
    ["知らないコードで断った", { ...REFUSED, reason: "new_reason", next: "wait" }, "断られました: new_reason。次にすること: 待てば続くので、出し直さないでください"],
    ["理由の無い closed", { result: "closed" }, UNKNOWN],
  ])("%s", async (_name, answer, expected) => {
    const { state, make } = setup();
    state.answer = answer;
    const runtime = make();
    await runtime.submit();
    expect(intakeOf(state)).toBe(expected);
    // サーバーが同じ資料をまた求める間も変わらない（依頼の行が無いときだけ求める）
    if (expected !== "受付済み" && answer !== HELD) {
      await runtime.heartbeat({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
      expect(intakeOf(state)).toBe(expected);
    }
  });

  it("まだ送っていない承認は、送る前と出す", async () => {
    const { state, make } = setup();
    const runtime = make();
    await runtime.submit();
    state.waiting = [...state.waiting, approvalOf(OTHER, 42)];
    await runtime.approvals.read(2_000);
    await settle();
    expect([intakeOf(state), intakeOf(state, OTHER)]).toEqual(["受付済み", "送る前"]);
  });

  it("登録されて approvals_held から消えると、受付済みに変わる", async () => {
    const { state, make } = setup();
    state.answer = HELD;
    const runtime = make();
    await runtime.submit();
    await runtime.heartbeat({ approvals_held: [heldOf(DIGEST)] });
    expect(intakeOf(state)).toContain("待たせています");
    await runtime.heartbeat({ approvals_held: [] });
    expect(intakeOf(state)).toBe("受付済み");
  });

  it.each([
    ["一覧が上限で切られた", { approvals_held: [heldOf(OTHER)], approvals_held_remaining: 3 }],
    ["一覧が応答に無い（前の版か、サーバーが読めなかった回）", {}],
  ])("%s ときは、一覧に無くても受付済みに変えない", async (_name, response) => {
    const { state, make } = setup();
    state.answer = HELD;
    const runtime = make();
    await runtime.submit();
    await runtime.heartbeat(response);
    expect(intakeOf(state)).toContain("待たせています");
  });

  it("起き直した後は、サーバーの一覧から組み直す。確かめられない間は受付済みと出さず、前に置いた結果を残す", async () => {
    const { state, make } = setup();
    state.waiting = [approvalOf(DIGEST, 41), approvalOf(OTHER, 42)];
    await make().submit({ approvals_held: [heldOf(DIGEST)] });
    const before = state.file;
    const again = make();
    await again.approvals.read(2_000);
    await settle();
    expect(state.file).toBe(before);
    await again.heartbeat({ approvals_held: [heldOf(DIGEST)] });
    expect([intakeOf(state), intakeOf(state, OTHER)]).toEqual([expect.stringContaining("待たせています"), "受付済み"]);
  });

  it("求める一覧が上限まで埋まっていれば、載っていない承認を受付済みとみなさない", async () => {
    const { state, make } = setup();
    const runtime = make();
    await runtime.approvals.read(1_000);
    const wanted = Array.from({ length: WAITING_APPROVALS_MAX }, (_, i) => ({ container_id: SES, digest: String(i).padStart(64, "0") }));
    await runtime.heartbeat({ approvals_wanted: wanted, approvals_held: [] });
    expect(intakeOf(state)).toBe(UNKNOWN);
  });
});

describe("出した側の会話への知らせ", () => {
  it.each([
    ["待たせている", HELD, ["repository_unregistered", "登録"]],
    ["断られた", REFUSED, ["not_found", "できることはありません"]],
    ["4xx", REJECTED, ["body_invalid", "内容を直して"]],
  ])("%s 承認は、理由と次にすることを 1 回だけ出す。送り直しと起き直しの後も増えない", async (_name, answer, words) => {
    const { state, make } = setup();
    state.answer = answer;
    const runtime = make();
    await runtime.submit();
    await runtime.submit();
    await make().submit();
    expect(state.sent).toBeGreaterThan(1);
    expect(state.told).toHaveLength(1);
    for (const word of ["#41", ...words]) expect(state.told[0]).toContain(word);
  });

  it("受けられた承認と、理由の無い closed は知らせない", async () => {
    for (const result of ["recorded", "closed"]) {
      const { state, make } = setup();
      state.answer = { result };
      await make().submit();
      expect(state.tried).toBe(0);
    }
  });

  it("会話へ置けなかったら、次のハートビートでもう一度試し、置けたら 1 回だけ出る", async () => {
    const { state, make } = setup();
    state.answer = HELD;
    state.isOrganizerOpen = false;
    const runtime = make();
    await runtime.submit();
    expect([state.tried > 0, state.told]).toEqual([true, []]);
    state.isOrganizerOpen = true;
    await runtime.heartbeat({ approvals_held: [heldOf(DIGEST)] });
    await runtime.heartbeat({ approvals_held: [heldOf(DIGEST)] });
    expect(state.told).toHaveLength(1);
  });
});

describe("オーガナイザーの返しの結果", () => {
  it("前に断られて依頼の行が無ければ、not_found でなく、断られたときの理由を返す", async () => {
    const { state, make } = setup();
    state.answer = REJECTED;
    state.triage = { result: "refused", status: 404, reason: "not_found" };
    const runtime = make();
    await runtime.submit();
    expect(await runtime.triage()).toEqual({ result: "refused", status: 404, reason: "body_invalid", text: expect.stringContaining("承認の資料の形が違います") as string });
  });

  it("要求ごと断られたら、サーバーの理由と次にすることを返す", async () => {
    const { state, make } = setup();
    state.triage = REJECTED;
    const runtime = make();
    await runtime.submit();
    expect(await runtime.triage()).toEqual({ result: "refused", status: 400, reason: "body_invalid", text: expect.stringContaining("内容を直して") as string });
  });

  it("断られていない依頼の not_found は、そのまま返す", async () => {
    const { state, make } = setup();
    state.triage = { result: "refused", status: 404, reason: "not_found" };
    const runtime = make();
    await runtime.submit();
    expect(await runtime.triage()).toEqual(state.triage);
  });
});
