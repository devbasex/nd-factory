import type { OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS, operationByName } from "@nd-factory/contracts/operations";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/authenticate.ts";
import { authorize, type ScopeReader } from "../src/authorize.ts";
import type { StepUpPorts } from "../src/step-up.ts";
import { fakeScope } from "./fakes/scope.ts";
import { fakeTable } from "./fakes/table.ts";

// 追加認証の判定（docs/nd-factory/mfa.md の「API」「AI からは通せない」）

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;
const USER = id("usr", 1);
const NOW = Date.parse("2026-12-30T00:00:00.000Z");
const ME = { kind: "human", userId: USER, cognitoSub: "sub-1", sessionId: "session-1", boundAuthTime: "2026-12-01T00:00:00.000Z", authTime: 1 } as const satisfies Principal;
const CONNECTION = { connectionId: id("bcn", 1), sessionId: id("ses", 1) } as const;

const ALL: readonly OperationDef[] = OPERATIONS;
const MARKED = ALL.filter(({ stepUp }) => stepUp);
const MFA = ALL.filter(({ name }) => name.startsWith("mfa_"));
const DELETE = operationByName("mfa_methods.delete")!;
const ALLOWED = { items: [{ decision: "allow", projectId: null, role: null }] };

type State = { isOn?: boolean; isConnected?: boolean; confirmedMsAgo?: number | null; hasMethod?: boolean; canExtend?: boolean; failing?: string };

/** 既定は、トグルが On で、今確かめたばかりの人 */
function ports({ isOn = true, isConnected = false, confirmedMsAgo = 0, hasMethod = true, canExtend = true, failing }: State = {}) {
  const calls: string[] = [];
  const answer = async <T>(name: string, value: T): Promise<T> => {
    calls.push(name);
    if (name === failing) throw new Error("表に届かない");
    return value;
  };
  const stepUp: StepUpPorts = {
    clock: { epochMs: () => NOW },
    isOn: () => answer("isOn", isOn),
    isBrowserConnected: () => answer("isBrowserConnected", isConnected),
    confirmationOf: () => answer("confirmationOf", confirmedMsAgo === null ? null : { lastCriticalAtMs: NOW - confirmedMsAgo, extend: () => answer("extend", canExtend) }),
    hasMethod: () => answer("hasMethod", hasMethod),
  };
  return { stepUp, calls };
}

const scope = (): ScopeReader => ({ ...fakeScope(fakeTable()), projectOfTarget: async () => ({ kind: "none" }) });
const judge = (principal: Principal, op: OperationDef, stepUp?: StepUpPorts, on: ScopeReader = scope()) => authorize(principal, op, [{}], on, undefined, "human", stepUp);

describe("追加認証の要らない操作", () => {
  it("サインインと日常の操作を含む、印の無い利用者向けの操作は、確認済みの行もトグルも読まない", async () => {
    const plain = ALL.filter((op) => op.endpoint === "user" && !op.stepUp);
    expect(plain.map(({ name }) => name)).toEqual(expect.arrayContaining(["sessions.create", "local_inputs.create", "approvals.answer", "session_containers.list"]));
    const { stepUp, calls } = ports();
    for (const op of plain) await judge(ME, op, stepUp);
    expect(calls).toEqual([]);
  });
});

describe("本人のほかの主体", () => {
  const OTHERS: [string, Principal][] = [
    ["委任", { kind: "delegation", userId: USER, delegationId: id("dlg", 1), scope: { projectIds: [id("prj", 1)], operations: "manage" }, clientName: "acme-agent" }],
    ["ミッションの証明", { kind: "mission", userId: USER, sessionId: id("ses", 1) }],
    ["つないだタブ", { kind: "mission", userId: USER, sessionId: id("ses", 1), isTab: true }],
    ["開発者モードのつないだタブ", { ...ME, developer: { kind: "agent", ...CONNECTION } }],
    ["マシンの登録", { kind: "machine", userId: USER, machineId: id("mch", 1) }],
  ];

  it.each(OTHERS.flatMap(([who, principal]) => MFA.map((op) => [who, op.name, principal, op] as const)))("%s からは %s を呼べず、追加認証の行も読まない", async (_who, _name, principal, op) => {
    const { stepUp, calls } = ports();
    const decision = await judge(principal, op, stepUp);
    // 委任には、一覧が在ることも見せない
    if (principal.kind === "delegation" && op.name === "mfa_methods.list") expect(decision).toEqual({ items: [{ decision: "deny", status: 404, reason: "not_found" }] });
    else expect(decision).toEqual({ reject: principal.kind === "machine" ? "scope_insufficient" : "human_only" });
    expect(calls).toEqual([]);
  });
});

describe("追加認証の要る操作", () => {
  it.each(MARKED.map((op) => [op.name, op] as const))("%s は、確認済みなら通し、2 時間を数え直す", async (_name, op) => {
    const { stepUp, calls } = ports();
    expect(await judge(ME, op, stepUp)).toEqual(ALLOWED);
    expect(calls.filter((name) => name === "extend")).toHaveLength(1);
  });

  it("最後の重要な操作から 2 時間の直前までは通し、2 時間で断る", async () => {
    expect(await judge(ME, DELETE, ports({ confirmedMsAgo: STEP_UP_LIFETIME_MS - 1 }).stepUp)).toEqual(ALLOWED);
    expect(await judge(ME, DELETE, ports({ confirmedMsAgo: STEP_UP_LIFETIME_MS }).stepUp)).toEqual({ reject: "step_up_required" });
    expect(STEP_UP_LIFETIME_MS).toBe(2 * 60 * 60 * 1000);
  });

  it("確かめていなければ step_up_required、手段が無ければ mfa_not_registered で断る", async () => {
    expect(await judge(ME, DELETE, ports({ confirmedMsAgo: null }).stepUp)).toEqual({ reject: "step_up_required" });
    expect(await judge(ME, DELETE, ports({ confirmedMsAgo: null, hasMethod: false }).stepUp)).toEqual({ reject: "mfa_not_registered" });
  });

  it("AI が同じサインインの Chrome を使っている間は、確認済みでも browser_connected で断り、確認済みの行を読まない", async () => {
    const { stepUp, calls } = ports({ isConnected: true });
    expect(await judge(ME, DELETE, stepUp)).toEqual({ reject: "browser_connected" });
    expect(calls).not.toContain("confirmationOf");
  });

  it("断るときは要素を見ない", async () => {
    const seen: unknown[] = [];
    const on: ScopeReader = { ...scope(), projectOfTarget: async (_op, item) => (seen.push(item), null) };
    await judge(ME, DELETE, ports({ confirmedMsAgo: null }).stepUp, on);
    expect(seen).toEqual([]);
  });

  it("通す要素が無ければ、2 時間を数え直さない", async () => {
    const { stepUp, calls } = ports();
    await judge(ME, DELETE, stepUp, { ...scope(), projectOfTarget: async () => null });
    expect(calls).not.toContain("extend");
  });

  it("判定した後に確認済みの行が消えていれば、通さない", async () => {
    expect(await judge(ME, DELETE, ports({ canExtend: false }).stepUp)).toEqual({ reject: "step_up_required" });
  });

  it.each(["isOn", "isBrowserConnected", "confirmationOf", "extend"] as const)("%s を読めなければ投げ、通さない", async (failing) => {
    await expect(judge(ME, DELETE, ports({ failing }).stepUp)).rejects.toThrow();
  });

  it.each(MARKED.map((op) => [op.name, op] as const))("トグルが Off か、読み手の無い関数では、確認済みでも %s を断る", async (_name, op) => {
    const off = { items: [{ decision: "deny", status: 404, reason: "feature_disabled" }] };
    expect(await judge(ME, op, ports({ isOn: false }).stepUp)).toEqual(off);
    expect(await judge(ME, op)).toEqual(off);
  });
});
