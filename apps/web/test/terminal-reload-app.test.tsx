import usersGet from "@nd-factory/contracts/generated/dummy/users.get.json";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { humanLine, listOf, machineRow, newWorld, pushLines, sessionRow } from "../e2e/support/local-server.ts";
import { TERMINAL_RECORD_KEY } from "../src/screens/local/terminal-record.ts";
import { Relay } from "./support/terminal-relay.ts";

// 1 つずつ出す幅（640 px 未満）で、ターミナルを見ているページを読み込み直した後の URL と中身を、フロントの全体を描いて確かめる
// （docs/nd-factory/terminal-panel-reload.md の「狭い幅」）。番号・ID・記録の分かれ道は terminal-reload.test.tsx が見る

const id = (prefix: string, n: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${n}`;
const MACHINE = String(machineRow()["machine_id"]);
const [SES, OTHER, TEAM, PROJECT] = [id("ses", "e410"), id("ses", "e411"), id("team", "a001"), id("prj", "a101")];
const TERMINALS = [id("trm", "f001"), id("trm", "f002")];
const AT = "2026-01-02T23:00:00.000Z";
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;

/** 読み込み直す前の、セッション container_id の 2 つのターミナル。1 が前に出ていた */
const recordOf = (container_id: string) =>
  JSON.stringify({
    version: 1,
    owner: usersGet.normal[0]!.item.user_id,
    mark: crypto.randomUUID(),
    tabs: TERMINALS.map((terminal_id, i) => ({ number: i + 1, pane: null, isFront: i === 0, machine_id: MACHINE, container_id, session_id: "claude-1", terminal_id })),
  });

function worldOf() {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", last_chunk_at: new Date().toISOString() }) });
  const container = {
    machine_id: MACHINE, session_id: SES, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null,
    continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: AT, updated_at: AT,
  };
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "repositories.list": listOf([]),
    "feature_flags.get": { ok: true, item: { flags: [{ name: "terminal_panel", on: true }] } },
    "session_queues.list": listOf([]),
    "local_inputs.list": listOf([]),
    "session_containers.list": listOf([container]),
    "session_editors.open": { ok: true, item: { editor_id: id("edt", "ed82"), session_id: SES, relay_url: "wss://relay.example.com/x", ticket: "EXAMPLE", ticket_expires_at: AT } },
    "session_terminals.open": (item: Record<string, unknown>) => ({ ok: true, item: { terminal_id: item["terminal_id"], session_id: SES, link: null } }),
  };
  pushLines(world, [humanLine(1)]);
  return world;
}

/** モジュールを読み直してから開き、ページの読み込み直しにする */
async function reload(record: string) {
  vi.resetModules();
  const app = await import("./support/whole-app.tsx");
  window.sessionStorage.setItem(TERMINAL_RECORD_KEY, record);
  const world = worldOf();
  const host = await app.openWorld(`${TALK}?panel=terminal`, world, { samples: false });
  return { app, host, world };
}
let close: () => Promise<void> = async () => {};

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  Relay.made = [];
  vi.stubGlobal("WebSocket", Relay);
  vi.stubGlobal("visualViewport", null);
  vi.doMock("../src/screens/local/terminal-display.tsx", () => ({ TerminalDisplay: () => null }));
});
afterEach(async () => {
  await close();
  vi.doUnmock("../src/screens/local/terminal-display.tsx");
  vi.unstubAllGlobals();
});

it("会話へ戻らず、前に出ていたターミナルをそのまま出し、裏のものも同じ ID で開く", async () => {
  const { app, host, world } = await reload(recordOf(SES));
  close = app.closeApp;
  await app.settle(() => expect(host.querySelector('.nd-terminal-switch [aria-current="true"]')?.textContent).toBe("ターミナル 1"));
  await app.settle(() => expect(Relay.made).toHaveLength(1));
  act(() => Relay.made[0]!.link());
  const asked = () => world.calls.filter(({ name }) => name === "session_terminals.open").map(({ item }) => item["terminal_id"]);
  await app.settle(() => expect(asked()).toEqual(TERMINALS));
  expect(window.location.search).toBe("?panel=terminal");
});

it("戻すものが無ければ、会話に置き換える", async () => {
  const { app, host } = await reload(recordOf(OTHER));
  close = app.closeApp;
  await app.settle(() => expect(window.location.search).toBe(""));
  expect(host.querySelector(".nd-terminal-switch")).toBeNull();
});
