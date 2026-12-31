// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it } from "vitest";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { RelayMaterial } from "../src/screens/shared/relay-material.tsx";
import { render, unmountAll } from "./support/render.tsx";

afterEach(unmountAll);

const ASK = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item).find((a) => a.gate === "ask" && a.relay === null)!;
const noteOf = (triage_reason: Approval["triage_reason"]) => render(<RelayMaterial approval={{ ...ASK, triage_reason }}>{null}</RelayMaterial>).host.querySelector("[data-triage]");

it("前提・課題・決めたいこと・承認の対象を足した取り次ぎの資料でも、描く中身は足す前と同じで、要点と資料が出る（#3880）", () => {
  const relayed = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item).find((a) => a.gate === "ask" && a.relay !== null)!;
  const relay = relayed.relay!;
  const textOf = (over: object) => render(<RelayMaterial approval={{ ...relayed, relay: { ...relay, ...over } }}>{null}</RelayMaterial>).host.textContent;
  const shown = textOf({ premise: "検証環境の話", problem: "場所が足りない", to_decide: "足すか", target: { title: "検証環境の設計" } });
  expect(shown).toBe(textOf({}));
  for (const part of [relay.decide!, relay.recommendation.option, ...relay.options.map((o) => o.label), "Issue #34"]) expect(shown).toContain(part);
});

describe("捌かれずに人へ出た理由", () => {
  it("PC の接続が長く切れていて出た依頼には、接続が切れていて AI が捌けていないことを書く（#3606）", () => {
    expect(noteOf("disconnected")?.textContent).toMatch(/PC の接続.*AI が捌けていない/);
  });

  it("期限を過ぎて出た依頼には期限のことを書き、捌く者が人へ出した依頼と、初めから人へ出した依頼には書かない", () => {
    expect(noteOf("timed_out")?.textContent).toContain("期限までに");
    expect([noteOf("escalated"), noteOf("no_organizer"), noteOf(null)]).toEqual([null, null, null]);
  });
});
