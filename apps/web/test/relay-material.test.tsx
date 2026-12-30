// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, describe, expect, it } from "vitest";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { RelayMaterial } from "../src/screens/shared/relay-material.tsx";
import { render, unmountAll } from "./support/render.tsx";

afterEach(unmountAll);

const ASK = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item).find((a) => a.gate === "ask" && a.relay === null)!;
const noteOf = (triage_reason: Approval["triage_reason"]) => render(<RelayMaterial approval={{ ...ASK, triage_reason }}>{null}</RelayMaterial>).host.querySelector("[data-triage]");

describe("捌かれずに人へ出た理由", () => {
  it("PC の接続が長く切れていて出た依頼には、接続が切れていて AI が捌けていないことを書く（#3606）", () => {
    expect(noteOf("disconnected")?.textContent).toMatch(/PC の接続.*AI が捌けていない/);
  });

  it("期限を過ぎて出た依頼には期限のことを書き、捌く者が人へ出した依頼と、初めから人へ出した依頼には書かない", () => {
    expect(noteOf("timed_out")?.textContent).toContain("期限までに");
    expect([noteOf("escalated"), noteOf("no_organizer"), noteOf(null)]).toEqual([null, null, null]);
  });
});
