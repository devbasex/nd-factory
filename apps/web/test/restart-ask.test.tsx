// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { RESTART_ASK_SOURCE } from "@nd-factory/contracts/ndf-run";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { ApprovalBody, type OpenApproval } from "../src/screens/shared/approval-answer.tsx";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { useRestartAsk } from "../src/screens/shared/restart-ask.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 会話から頼まれた再起動の答え方（#1494。docs/nd-factory/detail/session-restarts.md の「会話から頼む」）。判断資料のパネルから答える流れは e2e（restart-ask.spec.ts）で確かめる

const SAMPLES = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal;
const ASK = SAMPLES.map(({ item }) => item).find(({ gate }) => gate === "ask")!;
const PLACE = { ...ASK.place!, container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000a001" };
const RESTART = { machine_id: PLACE.machine_id, session_id: PLACE.container_id };
const restartAsk = (place: Approval["place"] = PLACE): Approval => ({ ...ASK, place, material: { ...ASK.material!, ask: { ...ASK.material!.ask!, source: RESTART_ASK_SOURCE } } });
const FRAME: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [], role: () => "unknown" };

function show(approval: Approval, restarted: unknown = { ok: true, item: { session_id: PLACE.container_id, state: "stopping" } }) {
  const { client, calls } = clientOf({ "session_containers.restart": () => restarted });
  // 送った順を見るため、質問への回答も同じ記録に足す
  const order: unknown[] = [];
  const decision = { submit: (values: unknown) => order.push(["回答", calls.length, values]), locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
  const open = { read: { kind: "rows", failedAt: null }, approval, decision } as unknown as OpenApproval;
  function Panel() {
    const restart = useRestartAsk(client as unknown as RouteClient<"R17">, io, "/");
    return <ApprovalBody open={open} io={io} frame={FRAME} restart={restart} />;
  }
  const { host } = render(<Panel />);
  return { answers: () => host.querySelector<HTMLElement>("[data-restart-ask]"), host, order, restarts: () => calls.map(({ item }) => item) };
}

beforeEach(() => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
afterEach(unmountAll);

describe("会話から頼まれた再起動", () => {
  it("「再起動」を押すまで何も送らず、押すと再起動を送れてから回答する", async () => {
    const shown = show(restartAsk());
    await settle();
    expect([shown.restarts(), shown.order]).toEqual([[], []]);
    click(shown.answers()!.querySelector('[data-control="restart"]'));
    await settle();
    expect(shown.restarts()).toEqual([RESTART]);
    expect(shown.order).toEqual([["回答", 1, { answer: "reply", reason: "再起動を始めました" }]]);
  });

  it("「再起動しない」を押すと、再起動を送らずに回答する", async () => {
    const shown = show(restartAsk());
    click(buttonNamed(shown.answers()!, "再起動しない"));
    await settle();
    expect([shown.restarts(), shown.order]).toEqual([[], [["回答", 0, { answer: "reply", reason: "再起動しません" }]]]);
  });

  it("再起動を断られたら、理由を出し、回答しないで押し直せるまま残す", async () => {
    const shown = show(restartAsk(), { ok: false, status: 409, reason: "containers_unavailable", message: "" });
    click(shown.answers()!.querySelector('[data-control="restart"]'));
    await settle();
    expect(shown.answers()!.querySelector('[role="alert"]')!.textContent).toContain("Docker");
    expect(shown.order).toEqual([]);
    expect(shown.answers()!.querySelector<HTMLButtonElement>('[data-control="restart"]')!.disabled).toBe(false);
  });

  it.each([
    ["再起動の区分でない質問", { ...ASK, place: PLACE }],
    ["再起動できない開発コンテナからの質問", restartAsk(ASK.place)],
  ])("%s は、選択肢で答える", (_name, approval) => {
    const shown = show(approval);
    expect(shown.answers()).toBeNull();
    expect(buttonNamed(shown.host, "回答する")).toBeDefined();
  });
});
