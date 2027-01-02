import type { OperationDef } from "@nd-factory/contracts/operation";
import { describe, expect, it } from "vitest";
import { AUDIT_FOLDS_MAX, flushAudits, recordAudit } from "../src/audit-folds.ts";
import { AuditUnavailableError, type AuditEntry } from "../src/audit.ts";
import type { Principal } from "../src/auth/authenticate.ts";
import { createClock } from "../src/clock.ts";
import { newId } from "../src/ids.ts";
import { createLogger } from "../src/log.ts";
import { fakeTable } from "./fakes/table.ts";
import { projectsGet, projectsRename } from "./fixtures/operations.ts";

// DynamoDB は呼ばない。時計を手で進め、偽の表に残った行を照らす

const START = Date.parse("2026-11-21T03:04:05.000Z");
const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const USER = `usr_${uuid(1)}` as const;
const PROJECT = `prj_${uuid(2)}` as const;

const human = { kind: "human", userId: USER, cognitoSub: "sub-1", sessionId: "session-1", boundAuthTime: "2026-11-20T00:00:00.000Z", authTime: 1 } as const satisfies Principal;
const connected: Principal = { ...human, developer: { kind: "connected" } };
const developerTab = (connection: string): Principal => ({ ...human, developer: { kind: "agent", connectionId: `bcn_${connection}`, sessionId: `ses_${uuid(4)}` } });
const tab = (session: number): Principal => ({ kind: "mission", userId: USER, sessionId: `ses_${uuid(session)}`, isTab: true });

const machine = (n: number): Principal => ({ kind: "machine", userId: USER, machineId: `mch_${uuid(n)}` });

const OK = { outcome: "ok", status: 200, reasons: [] } as const;
const refused = (status: number, reason: string) => ({ outcome: "rejected", status, reasons: [reason] }) as const;

function setup() {
  const table = fakeTable();
  const now = { ms: START };
  const clock = createClock(() => now.ms);
  const lines: string[] = [];
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line));
  const send = (principal: Principal | null, over: Partial<AuditEntry> = {}, op: OperationDef = projectsGet) => {
    const entry: AuditEntry = { auditId: newId("aud", clock), requestId: "req-1", at: clock.iso(), actor: { principal, mcpClientName: null }, channel: "screen", operation: op.name, targetIds: { project_id: PROJECT }, projectId: null, result: OK, itemIndex: null, ...over };
    return recordAudit(table.db, entry, op, clock, entry.result.outcome === "rejected");
  };
  const flush = () => flushAudits(table.db, clock, log);
  // 行ごとの、まとめた件数（列の無い行は 1 件）
  const counts = () => table.rows("audit").map((row) => row["count"] ?? 1);
  const later = (seconds: number) => void (now.ms += seconds * 1000);
  return { table, send, flush, counts, later, lines };
}

describe("件数にまとめる要求", () => {
  it.each([
    ["つないだタブの読み取り", tab(4), {}],
    ["開発者モードの接続中の本人の読み取り", connected, {}],
    ["断られ続ける本人の要求", human, { result: refused(404, "not_found") }],
    ["主体の決まらない 401", null, { result: refused(401, "unauthorized") }],
  ] as const)("%s は、初めの 1 件がすぐ残り、続く分は 1 分 1 行の件数で残る", async (_what, principal, over) => {
    const { table, send, flush, counts, later } = setup();
    await send(principal, over);
    expect(counts()).toEqual([1]);
    for (let i = 0; i < 3; i += 1) {
      later(10);
      await send(principal, over);
    }
    await flush();
    expect(counts()).toEqual([1]);
    later(40);
    await flush();
    expect(counts()).toEqual([1, 3]);
    // 行の時刻は、まとめた最初の要求の時刻
    expect(table.rows("audit").map((row) => row["at"])).toEqual(["2026-11-21T03:04:05.000Z", "2026-11-21T03:04:15.000Z"]);
  });

  it("1 分を過ぎた後の続きは、前の 1 分の行に足さない", async () => {
    const { send, flush, counts, later } = setup();
    await send(tab(4));
    for (let i = 0; i < 3; i += 1) {
      later(40);
      await send(tab(4));
    }
    later(60);
    await flush();
    expect(counts()).toEqual([1, 2, 1]);
  });

  it("1 分途切れた後の同じ要求は、初めの 1 件としてすぐ残り、途切れる前の件数も失わない", async () => {
    const { send, flush, counts, later } = setup();
    for (let i = 0; i < 3; i += 1) await send(tab(4));
    later(60);
    await send(tab(4));
    expect(counts()).toEqual([1, 1]);
    await flush();
    expect(counts().sort()).toEqual([1, 1, 2]);
  });

  it("主体・印・操作・対象・結果のどれかが違う要求は、1 行に混ざらない", async () => {
    const { send, flush, counts, later } = setup();
    const kinds: Parameters<typeof send>[] = [
      [tab(4)],
      [tab(5)],
      [connected],
      [developerTab(uuid(7))],
      [developerTab(uuid(8))],
      [tab(4), { targetIds: { project_id: `prj_${uuid(3)}` } }],
      [tab(4), { result: refused(404, "not_found") }],
      [tab(4), { result: refused(403, "role_required") }],
      [tab(4), { operation: "projects.list" }],
      [machine(9), { result: refused(429, "request_limit") }],
      [machine(10), { result: refused(429, "request_limit") }],
    ];
    for (let i = 0; i < 3; i += 1) for (const kind of kinds) await send(...kind);
    expect(counts()).toEqual(kinds.map(() => 1));
    later(60);
    await flush();
    expect(counts().filter((count) => count === 2)).toHaveLength(kinds.length);
    expect(counts()).toHaveLength(kinds.length * 2);
  });

  it("覚えておく種類の上限を超えた要求は、まとめずに 1 件ずつ残す", async () => {
    const { send, counts } = setup();
    for (let i = 0; i < AUDIT_FOLDS_MAX; i += 1) await send(tab(i));
    const other = tab(AUDIT_FOLDS_MAX);
    await send(other);
    await send(other);
    expect(counts()).toHaveLength(AUDIT_FOLDS_MAX + 2);
  });
});

describe("1 件ずつ残す記録", () => {
  it.each([
    ["つないだタブが変えた操作", tab(4), {}, projectsRename],
    ["接続中の本人が変えた操作", connected, {}, projectsRename],
    ["決まった事実を持つ読み取り", tab(4), { feature: "local_browser" }, projectsGet],
    ["シークレットの値の表示", connected, { secretView: { name: "NPM_TOKEN" } }, projectsGet],
    ["委任の成功した読み取り", { kind: "delegation", userId: USER, delegationId: `dlg_${uuid(6)}`, scope: { projectIds: [PROJECT], operations: "read" }, clientName: "acme-agent" }, {}, projectsGet],
    ["ミッションの証明の成功した読み取り", { kind: "mission", userId: USER, sessionId: `ses_${uuid(4)}` }, {}, projectsGet],
  ] as const)("%s", async (_what, principal, over, op) => {
    const { send, counts } = setup();
    for (let i = 0; i < 3; i += 1) await send(principal, over, op);
    expect(counts()).toEqual([1, 1, 1]);
  });
});

describe("記録を書けないとき", () => {
  it("初めの 1 件を書けなければ拒否し、書けるまで続く分とみなさない", async () => {
    const { table, send, counts } = setup();
    table.failNext("unavailable");
    await expect(send(tab(4))).rejects.toBeInstanceOf(AuditUnavailableError);
    await send(tab(4));
    expect(counts()).toEqual([1]);
  });

  it("続く分は拒否せず、書けなかった件数の行は 1 分後に書き直す", async () => {
    const { table, send, flush, counts, later, lines } = setup();
    for (let i = 0; i < 3; i += 1) await send(tab(4));
    later(60);
    table.failNext("unavailable");
    await flush();
    expect(lines.filter((line) => line.includes("件数にまとめた記録の行を書けない"))).toHaveLength(1);
    await flush();
    expect(counts()).toEqual([1]);
    later(60);
    await flush();
    expect(counts()).toEqual([1, 2]);
  });
});
