import { idOf } from "@nd-factory/contracts/ids";
import { defineOperation, okItem } from "@nd-factory/contracts/operation";
import { itemFingerprintOf } from "@nd-factory/contracts/request-body";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AuthSetup, Principal } from "../src/auth/authenticate.ts";
import { createClock } from "../src/clock.ts";
import { putIfAbsent, type TransactItem } from "../src/conditional-write.ts";
import {
  dispatch,
  type DispatchDeps,
  type DispatchResult,
  type Handler,
  type OperationCall,
} from "../src/dispatch/dispatch.ts";
import {
  claimIdempotency,
  IDEMPOTENCY_LEASE_MS,
  settleIdempotency,
  type ItemResult,
} from "../src/idempotency.ts";
import { createLogger } from "../src/log.ts";
import { DISPATCH_OPERATIONS, noteHandlers } from "./fixtures/dispatch.ts";
import { fakeScope, seedWorld } from "./fakes/scope.ts";
import { fakeTable } from "./fakes/table.ts";

// 振り分けの要素ごとの段のうち、冪等の鍵の段（鍵の検査・指紋・照会か借りるかの分岐・保存済みの結果の返し・借りの記録）の今の振る舞いを固定する。
// dispatch.test.ts が押さえていない分岐（照会でない要求の in_progress と reused の順・鍵の欠け・表に届かないとき・全部か無かでの借りの扱い・主体の鍵）を照らす

const NOW = Date.parse("2026-11-21T03:04:05.000Z");

const id = <K extends string>(kind: K, n: number) =>
  `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const OWNER = id("usr", 1);
const TEAM_A = id("team", 10);
const TEAM_B = id("team", 11);
const P_A = id("prj", 20);
const P_B = id("prj", 21);
const DELEGATION = id("dlg", 30);
const IDEM_1 = "0193a1b2-0000-7000-8000-000000000001";
const IDEM_2 = "0193a1b2-0000-7000-8000-000000000002";
const OTHER_SUB = "acme-sub-2";

const human: Principal = {
  kind: "human",
  userId: OWNER,
  cognitoSub: "acme-sub-1",
  sessionId: "acme-jti-1",
  boundAuthTime: "2026-11-21T03:00:00.000Z",
  authTime: Date.parse("2026-11-21T03:00:00.000Z") / 1000,
};
const delegateRun: Principal = {
  kind: "delegation",
  userId: OWNER,
  delegationId: DELEGATION,
  scope: { projectIds: [P_A], operations: "run" },
  clientName: "acme-agent",
};

// 冪等の鍵を持つが、要素の形が鍵を欠くことと空の値を許す作り物の操作（dispatch の鍵の検査だけが拒む）
const notesLoose = defineOperation({
  name: "notes.loose",
  features: ["F3"],
  access: "write",
  delegationKind: "run",
  idempotencyKey: true,
  auditKeys: ["project_id"],
  item: z.strictObject({
    project_id: idOf("prj"),
    title: z.string().min(1),
    idempotency_key: z.string().optional(),
  }),
  sameTarget: "item",
  result: okItem(z.strictObject({ title: z.string() })),
  owner: "#2",
});

// 全部か無かで冪等の鍵と結果の照会の項目を持つ作り物の操作（照会が保存済みの結果を返した要素を、全部か無かがどう扱うかを照らす）
const notesGather = defineOperation({
  name: "notes.gather",
  features: ["F3"],
  access: "write",
  delegationKind: "run",
  allOrNothing: { maxItems: 3 },
  idempotencyKey: true,
  resultOnlyField: "result_only",
  auditKeys: ["project_id"],
  item: z.strictObject({
    project_id: idOf("prj"),
    title: z.string().min(1),
    idempotency_key: z.string().min(1),
    result_only: z.literal(true).optional(),
  }),
  sameTarget: "item",
  result: okItem(z.strictObject({ title: z.string() })),
  reasons: [{ code: "result_unknown", status: 409, when: "always", ground: "irreversible" }],
  owner: "#2",
});

const IN_PROGRESS = { ok: false, status: 409, reason: "in_progress" };
const REUSED = { ok: false, status: 422, reason: "idempotency_key_reused" };
const NOT_APPLIED = { ok: false, status: 409, reason: "not_applied" };

const putNote: Handler = async (item) => {
  const note = item as { project_id: string; title: string };
  return {
    result: { ok: true, item: { title: note.title } },
    writes: [
      putIfAbsent({
        table: "notices",
        item: {
          pk: `PROJECT#${note.project_id}`,
          sk: `NOTE#${note.title}`,
          schema_version: 1,
          version: 1,
          title: note.title,
        },
        onConflict: "state_mismatch",
      }),
    ],
  };
};

function setup(opts: { handlers?: Record<string, Handler> } = {}) {
  const table = fakeTable();
  seedWorld(table, {
    seats: [{ teamId: TEAM_A, userId: OWNER, role: "owner" }],
    projects: [
      { projectId: P_A, teamId: TEAM_A },
      { projectId: P_B, teamId: TEAM_B },
    ],
  });
  table.seed("users", {
    pk: "COGNITO#acme-sub-1",
    sk: "COGNITO",
    schema_version: 1,
    version: 1,
    cognito_sub: "acme-sub-1",
    user_id: OWNER,
    bound_auth_time: "2026-11-21T03:00:00.000Z",
  });
  table.seed("users", {
    pk: `COGNITO#${OTHER_SUB}`,
    sk: "COGNITO",
    schema_version: 1,
    version: 1,
    cognito_sub: OTHER_SUB,
    user_id: OWNER,
    bound_auth_time: "2026-11-21T03:00:00.000Z",
  });
  const lines: string[] = [];
  const calls: { op: string; item: unknown }[] = [];
  const time = { now: NOW };
  const clock = createClock(() => time.now);
  const base = {
    ...noteHandlers,
    "notes.loose": putNote,
    "notes.gather": putNote,
    ...opts.handlers,
  };
  const handlers: Record<string, Handler> = Object.fromEntries(
    Object.entries(base).map(([name, handler]) => [
      name,
      (async (item, ctx) => {
        calls.push({ op: name, item });
        return handler(item, ctx);
      }) satisfies Handler,
    ]),
  );
  const deps: DispatchDeps = {
    operations: [...DISPATCH_OPERATIONS, notesLoose, notesGather],
    handlers,
    scope: fakeScope(table),
    // 主体は呼び出しが渡すため、認証は打たない
    auth: {} as AuthSetup,
    db: table.db,
    clock,
    log: createLogger(
      { request_id: "req-1", fn: "test", endpoint: "user" },
      (line) => lines.push(line),
    ),
  };
  return { table, deps, lines, calls, time, clock };
}

const call = (
  operation: string,
  items: readonly unknown[],
  over: Partial<OperationCall> = {},
): OperationCall => ({
  endpoint: "user",
  channel: "screen",
  operation,
  token: null,
  principal: human,
  items,
  requestId: "req-1",
  remainingMs: () => 10_000,
  ...over,
});

const itemsOf = (result: DispatchResult) =>
  result.kind === "items" ? result.items : [];
const elementRows = (s: ReturnType<typeof setup>) =>
  s.table.rows("audit").filter((row) => row["item_index"] !== undefined);
const summaryRows = (s: ReturnType<typeof setup>) =>
  s.table.rows("audit").filter((row) => row["item_index"] === undefined);
const notesOf = (s: ReturnType<typeof setup>) =>
  s.table
    .rows("notices")
    .filter((row) => String(row["sk"]).startsWith("NOTE#"));
const errorLines = (s: ReturnType<typeof setup>) =>
  s.lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l["level"] === "error");

// 別の要求が同じ鍵を借りている形（借りの期限の前）。指紋は dispatch と同じ規則で、要素から結果の照会の項目を除いて組む
async function leasedByOther(
  s: ReturnType<typeof setup>,
  operation: string,
  item: Record<string, unknown>,
  principalKey: string = OWNER,
) {
  const { result_only: _omit, ...content } = item;
  const claimed = await claimIdempotency(
    s.table.db,
    {
      principalKey,
      operation,
      key: String(item["idempotency_key"]),
      fingerprint: await itemFingerprintOf(content),
      requestId: "req-other",
      // 行の無い鍵を借りるため、取り直しの可否は結果を変えない
      retakeOnChange: true,
    },
    s.clock,
  );
  expect(claimed.kind).toBe("fresh");
}

describe("dispatch の冪等の鍵の段: 鍵の検査", () => {
  it("鍵を欠く・空の要素は 400 item_invalid で鍵の場所を指し、ハンドラーを呼ばず借りも書かない", async () => {
    const s = setup();
    const result = await dispatch(
      call("notes.loose", [
        { project_id: P_A, title: "a" },
        { project_id: P_A, title: "b", idempotency_key: "" },
        { project_id: P_A, title: "c", idempotency_key: IDEM_1 },
      ]),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([
      {
        ok: false,
        status: 400,
        reason: "item_invalid",
        fields: ["/0/idempotency_key"],
      },
      {
        ok: false,
        status: 400,
        reason: "item_invalid",
        fields: ["/1/idempotency_key"],
      },
      { ok: true, item: { title: "c" } },
    ]);
    expect(s.calls.map((c) => c.item)).toEqual([
      { project_id: P_A, title: "c", idempotency_key: IDEM_1 },
    ]);
    expect(s.table.rows("idempotency")).toHaveLength(1);
    expect(elementRows(s).map((r) => r["item_index"])).toEqual([2]);
    expect(summaryRows(s)[0]).toMatchObject({
      result: { outcome: "partial", status: 200, reasons: ["item_invalid"] },
    });
  });

  it("形の誤りと見えない要素は、鍵の検査より先にその理由で返す", async () => {
    const s = setup();
    const result = await dispatch(
      call("notes.loose", [
        { project_id: P_A, title: "" },
        { project_id: P_B, title: "b" },
      ]),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: false, status: 400, reason: "item_invalid", fields: ["/0/title"] },
      { ok: false, status: 404, reason: "not_found" },
    ]);
    expect(s.calls).toEqual([]);
    expect(s.table.rows("idempotency")).toEqual([]);
  });
});

describe("dispatch の冪等の鍵の段: 借りの照合の訳し方（アイテムごとの操作）", () => {
  it("別の要求が借りている鍵は、同じ中身なら 409 in_progress、中身が違えば借りの期限の前でも 422 idempotency_key_reused", async () => {
    const s = setup();
    const item = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    await leasedByOther(s, "notes.create", item);
    const before = s.table.rows("idempotency");
    const result = await dispatch(
      call("notes.create", [item, { ...item, title: "other" }]),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([IN_PROGRESS, REUSED]);
    expect(s.calls).toEqual([]);
    expect(notesOf(s)).toEqual([]);
    expect(elementRows(s)).toEqual([]);
    // 借りの行はほかの要求のまま
    expect(s.table.rows("idempotency")).toEqual(before);
    expect(summaryRows(s)[0]).toMatchObject({
      result: {
        outcome: "partial",
        status: 200,
        reasons: ["in_progress", "idempotency_key_reused"],
      },
    });
  });

  it("借りの期限の後は取り直してハンドラーを呼ぶ", async () => {
    const s = setup();
    const item = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    await leasedByOther(s, "notes.create", item);
    s.time.now = NOW + IDEMPOTENCY_LEASE_MS;
    const result = await dispatch(call("notes.create", [item]), s.deps);
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "one" } }]);
    expect(s.calls).toHaveLength(1);
    expect(s.table.rows("idempotency")).toEqual([
      expect.objectContaining({ state: "settled", owner_request_id: "req-1" }),
    ]);
  });

  it("結果の照会も借りの期限の前は中身の違いを先に照らし、422 idempotency_key_reused。同じ中身なら 409 in_progress", async () => {
    const s = setup();
    const item = { cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 };
    await leasedByOther(s, "logins.delete", item);
    const before = s.table.rows("idempotency");
    const result = await dispatch(
      call("logins.delete", [
        { ...item, cognito_sub: "acme-sub-1", result_only: true },
      ]),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([REUSED]);
    expect(
      itemsOf(
        await dispatch(
          call("logins.delete", [{ ...item, result_only: true }]),
          s.deps,
        ),
      ),
    ).toEqual([IN_PROGRESS]);
    // 照会と同じ中身の照会でない要求も、借りの期限の前は 409 in_progress
    expect(
      itemsOf(await dispatch(call("logins.delete", [item]), s.deps)),
    ).toEqual([IN_PROGRESS]);
    expect(s.calls).toEqual([]);
    expect(s.table.rows("idempotency")).toEqual(before);
  });

  it("照会でない要求と照会は、保存済みの成功を同じ形で返し、要素の記録の行も状態も書かない", async () => {
    const s = setup();
    const item = { cognito_sub: OTHER_SUB, idempotency_key: IDEM_1 };
    const first = itemsOf(
      await dispatch(call("logins.delete", [item]), s.deps),
    );
    expect(first).toEqual([{ ok: true, item: { cognito_sub: OTHER_SUB } }]);
    const elements = elementRows(s).length;
    const rows = s.table.rows("idempotency");
    const nonAudit = (from: number) =>
      s.table.transactions
        .slice(from)
        .flat()
        .filter((i: TransactItem) => i.table !== "audit");

    // 照会でない送り直しは借りを試み（条件の外れで書かない）、保存済みの成功を返す
    const beforeRetry = s.table.transactions.length;
    expect(
      itemsOf(await dispatch(call("logins.delete", [item]), s.deps)),
    ).toEqual(first);
    expect(nonAudit(beforeRetry).map((i) => `${i.table}:${i.op}`)).toEqual([
      "idempotency:put",
    ]);

    // 照会は借りを試みず、行を読むだけ
    const beforeLookup = s.table.transactions.length;
    expect(
      itemsOf(
        await dispatch(
          call("logins.delete", [{ ...item, result_only: true }]),
          s.deps,
        ),
      ),
    ).toEqual(first);
    expect(nonAudit(beforeLookup)).toEqual([]);

    expect(s.calls).toHaveLength(1);
    expect(elementRows(s)).toHaveLength(elements);
    expect(s.table.rows("idempotency")).toEqual(rows);
  });

  it("同じ要求の中で、保存済みの結果を返す要素と新しく借りる要素を並べられる", async () => {
    const s = setup();
    const done = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    await dispatch(call("notes.create", [done]), s.deps);
    const result = await dispatch(
      call(
        "notes.create",
        [done, { project_id: P_A, title: "two", idempotency_key: IDEM_2 }],
        { requestId: "req-2" },
      ),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "two" } },
    ]);
    expect(s.calls.map((c) => (c.item as { title: string }).title)).toEqual([
      "one",
      "two",
    ]);
    expect(notesOf(s)).toHaveLength(2);
    // 要素の記録の行は、ハンドラーを呼んで確定した要素だけ（1 回目の 0 番と、2 回目の 1 番）
    expect(elementRows(s).map((r) => r["item_index"])).toEqual([0, 1]);
  });

  it("人と委任は、同じ利用者の主体の鍵を分け合う（委任の送り直しへ人の 1 回目の結果を返し、中身が違えば 422）", async () => {
    const s = setup();
    const item = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    const first = itemsOf(await dispatch(call("notes.create", [item]), s.deps));
    expect(first).toEqual([{ ok: true, item: { title: "one" } }]);
    expect(
      itemsOf(
        await dispatch(
          call("notes.create", [item], {
            principal: delegateRun,
            channel: "api",
          }),
          s.deps,
        ),
      ),
    ).toEqual(first);
    expect(
      itemsOf(
        await dispatch(
          call("notes.create", [{ ...item, title: "two" }], {
            principal: delegateRun,
            channel: "api",
          }),
          s.deps,
        ),
      ),
    ).toEqual([REUSED]);
    expect(s.calls).toHaveLength(1);
    expect(s.table.rows("idempotency")).toEqual([
      expect.objectContaining({
        pk: `${OWNER}#notes.create#${IDEM_1}`,
        state: "settled",
      }),
    ]);
  });

  it("鍵は操作ごとに分かれ、同じ鍵の値でもほかの操作の結果を返さない", async () => {
    const s = setup();
    await dispatch(
      call("notes.create", [
        { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
      ]),
      s.deps,
    );
    const result = await dispatch(
      call("notes.loose", [
        { project_id: P_A, title: "two", idempotency_key: IDEM_1 },
      ]),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([{ ok: true, item: { title: "two" } }]);
    expect(s.calls).toHaveLength(2);
    expect(
      s.table
        .rows("idempotency")
        .map((r) => r["pk"])
        .sort(),
    ).toEqual([
      `${OWNER}#notes.create#${IDEM_1}`,
      `${OWNER}#notes.loose#${IDEM_1}`,
    ]);
  });
});

describe("dispatch の冪等の鍵の段: 冪等の鍵の表の失敗", () => {
  it("借りるときに表に届かなければ要求全体の 503 unavailable で、ハンドラーを呼ばず、前の要素は確定のまま", async () => {
    const s = setup();
    const db: DispatchDeps["db"] = {
      ...s.table.db,
      transactWrite: async (items) => {
        if (
          items.some(
            (i) => i.table === "idempotency" && i.key.pk.endsWith(IDEM_2),
          )
        )
          throw Object.assign(new Error("Service unavailable"), {
            name: "InternalServerError",
          });
        return s.table.db.transactWrite(items);
      },
    };
    const result = await dispatch(
      call("notes.create", [
        { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
        { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
      ]),
      { ...s.deps, db },
    );
    expect(result).toEqual({
      kind: "problem",
      status: 503,
      reason: "unavailable",
    });
    expect(s.calls.map((c) => (c.item as { title: string }).title)).toEqual([
      "one",
    ]);
    expect(notesOf(s)).toHaveLength(1);
    expect(s.table.rows("idempotency")).toEqual([
      expect.objectContaining({ state: "settled", key: IDEM_1 }),
    ]);
    expect(errorLines(s)).toContainEqual(
      expect.objectContaining({ msg: "冪等の鍵の表に届かない" }),
    );
  });

  it("読めない冪等の鍵の行は要求全体の 503 unavailable で、ハンドラーを呼ばず行を書き換えない", async () => {
    const s = setup();
    const broken = {
      pk: `${OWNER}#notes.create#${IDEM_1}`,
      schema_version: 1,
      garbage: true,
    };
    s.table.seed("idempotency", broken);
    const result = await dispatch(
      call("notes.create", [
        { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
      ]),
      s.deps,
    );
    expect(result).toEqual({
      kind: "problem",
      status: 503,
      reason: "unavailable",
    });
    expect(s.calls).toEqual([]);
    expect(s.table.rows("idempotency")).toEqual([broken]);
    expect(errorLines(s)).toContainEqual(
      expect.objectContaining({
        msg: "冪等の鍵の表に届かない",
        error: "IdempotencyRowError",
      }),
    );
  });

  it("全部か無かで後の要素の借りが表に届かなければ 503 unavailable で、前の要素が借りた鍵を手放す", async () => {
    const s = setup();
    const db: DispatchDeps["db"] = {
      ...s.table.db,
      transactWrite: async (items) => {
        if (
          items.some(
            (i) =>
              i.table === "idempotency" &&
              i.op === "put" &&
              i.key.pk.endsWith(IDEM_2),
          )
        )
          throw Object.assign(new Error("Service unavailable"), {
            name: "InternalServerError",
          });
        return s.table.db.transactWrite(items);
      },
    };
    const result = await dispatch(
      call("notes.bulk", [
        { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
        { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
      ]),
      { ...s.deps, db },
    );
    expect(result).toEqual({
      kind: "problem",
      status: 503,
      reason: "unavailable",
    });
    expect(notesOf(s)).toEqual([]);
    expect(s.table.rows("idempotency")).toEqual([]);
  });
});

describe("dispatch の冪等の鍵の段: 全部か無かの借り", () => {
  it.each([
    ["同じ中身", "two", IN_PROGRESS],
    ["違う中身", "other", REUSED],
  ] as const)(
    "ほかの要求が借りている鍵の要素（%s）はその理由、ほかの要素は 409 not_applied で、この要求が借りた鍵だけを手放す",
    async (_, title, reason) => {
      const s = setup();
      const items = [
        { project_id: P_A, title: "one", idempotency_key: IDEM_1 },
        { project_id: P_A, title: "two", idempotency_key: IDEM_2 },
      ];
      await leasedByOther(s, "notes.bulk", items[1]!);
      const others = s.table.rows("idempotency");
      const result = await dispatch(
        call("notes.bulk", [items[0], { ...items[1], title }]),
        s.deps,
      );
      expect(itemsOf(result)).toEqual([NOT_APPLIED, reason]);
      // 要素ごとの段はすべての要素を先に通すため、借りられた要素のハンドラーは呼ぶ
      expect(s.calls.map((c) => (c.item as { title: string }).title)).toEqual([
        "one",
      ]);
      expect(notesOf(s)).toEqual([]);
      expect(elementRows(s)).toEqual([]);
      expect(s.table.rows("idempotency")).toEqual(others);
    },
  );

  it("全部か無かで保存済みの結果を返す要素と新しく借りる要素は 1 つのトランザクションで確定し、済みの行は新しい要素の分だけ書く", async () => {
    const s = setup();
    const done = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
    await dispatch(call("notes.bulk", [done]), s.deps);
    const transactions = s.table.transactions.length;
    const result = await dispatch(
      call(
        "notes.bulk",
        [done, { project_id: P_A, title: "two", idempotency_key: IDEM_2 }],
        { requestId: "req-2" },
      ),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "two" } },
    ]);
    expect(s.calls.map((c) => (c.item as { title: string }).title)).toEqual([
      "one",
      "two",
    ]);
    const committed = s.table.transactions
      .slice(transactions)
      .filter((t) => t.some((i) => i.table === "notices"));
    expect(committed).toHaveLength(1);
    expect(
      committed[0]!
        .filter((i) => i.table === "idempotency")
        .map((i) => i.key.pk),
    ).toEqual([`${OWNER}#notes.bulk#${IDEM_2}`]);
  });
});

// 前の要求で確定した結果を、冪等の鍵の行へ直に置く（全部か無かの操作は失敗を確定しないため、保存済みの失敗はこれで作る）
async function settledBefore(
  s: ReturnType<typeof setup>,
  operation: string,
  item: Record<string, unknown>,
  result: ItemResult,
) {
  const { result_only: _omit, ...content } = item;
  const claimed = await claimIdempotency(
    s.table.db,
    {
      principalKey: OWNER,
      operation,
      key: String(item["idempotency_key"]),
      fingerprint: await itemFingerprintOf(content),
      requestId: "req-before",
      // 行の無い鍵を借りるため、取り直しの可否は結果を変えない
      retakeOnChange: true,
    },
    s.clock,
  );
  if (claimed.kind !== "fresh") throw new Error("借りられない");
  await s.table.db.transactWrite([
    settleIdempotency(claimed.leased, result, { onceOnly: [] }, s.clock),
  ]);
}

describe("dispatch の冪等の鍵の段: 全部か無かでの保存済みの結果", () => {
  const ONE = { project_id: P_A, title: "one", idempotency_key: IDEM_1 };
  const TWO = { project_id: P_A, title: "two", idempotency_key: IDEM_2 };
  const IDEM_3 = "0193a1b2-0000-7000-8000-000000000003";
  const THREE = { project_id: P_A, title: "three", idempotency_key: IDEM_3 };
  const SAVED_FAILURE = { ok: false, status: 409, reason: "state_mismatch" };
  const RESULT_UNKNOWN = { ok: false, status: 409, reason: "result_unknown" };
  const titles = (s: ReturnType<typeof setup>) =>
    s.calls.map((c) => (c.item as { title: string }).title);

  it("照会が保存済みの成功を返した要素は、ほかの要素が失敗しても保存済みの結果のままで、今回の成功だけを 409 not_applied にする", async () => {
    const s = setup();
    await dispatch(call("notes.gather", [ONE]), s.deps);
    expect(titles(s)).toEqual(["one"]);
    s.table.seed("notices", {
      pk: `PROJECT#${P_A}`,
      sk: "NOTE#two",
      schema_version: 1,
      version: 1,
      title: "two",
    });
    const rows = s.table.rows("idempotency");
    const result = await dispatch(
      call("notes.gather", [{ ...ONE, result_only: true }, TWO, THREE], {
        requestId: "req-2",
      }),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: false, status: 409, reason: "state_mismatch" },
      NOT_APPLIED,
    ]);
    // 照会した要素のハンドラーは呼ばない
    expect(titles(s)).toEqual(["one", "two", "three"]);
    // 今回借りた鍵は手放し、保存済みの行は残る
    expect(s.table.rows("idempotency")).toEqual(rows);
  });

  it.each([
    ["送り直し", {}],
    ["照会", { result_only: true }],
  ] as const)(
    "%sが保存済みの失敗を返した要素は、ほかの要素を 409 not_applied にせず、新しい要素を確定する",
    async (_, extra) => {
      const s = setup();
      await settledBefore(s, "notes.gather", ONE, SAVED_FAILURE);
      const result = await dispatch(
        call("notes.gather", [{ ...ONE, ...extra }, TWO], {
          requestId: "req-2",
        }),
        s.deps,
      );
      expect(itemsOf(result)).toEqual([
        SAVED_FAILURE,
        { ok: true, item: { title: "two" } },
      ]);
      expect(titles(s)).toEqual(["two"]);
      expect(notesOf(s).map((r) => r["title"])).toEqual(["two"]);
      // 要素の記録の行は、ハンドラーを呼んで確定した要素だけ
      expect(elementRows(s).map((r) => r["item_index"])).toEqual([1]);
      expect(
        s.table
          .rows("idempotency")
          .map((r) => [r["key"], r["state"]])
          .sort(),
      ).toEqual([
        [IDEM_1, "settled"],
        [IDEM_2, "settled"],
      ]);
    },
  );

  it.each([
    ["ほかの要求の借りの中（同じ中身）", "one", IN_PROGRESS],
    ["ほかの要求の借りの中（違う中身）", "other", REUSED],
    ["行が無い", null, RESULT_UNKNOWN],
  ] as const)(
    "照会が保存済みの結果を返さない要素（%s）は失敗として数え、ほかの要素は 409 not_applied で、この要求が借りた鍵だけを手放す",
    async (_, leasedTitle, reason) => {
      const s = setup();
      if (leasedTitle !== null)
        await leasedByOther(s, "notes.gather", { ...ONE, title: leasedTitle });
      const rows = s.table.rows("idempotency");
      const result = await dispatch(
        call("notes.gather", [{ ...ONE, result_only: true }, TWO]),
        s.deps,
      );
      expect(itemsOf(result)).toEqual([reason, NOT_APPLIED]);
      expect(titles(s)).toEqual(["two"]);
      expect(notesOf(s)).toEqual([]);
      expect(elementRows(s)).toEqual([]);
      expect(s.table.rows("idempotency")).toEqual(rows);
    },
  );

  it("送り直しが保存済みの成功を返した要素と、照会が保存済みの成功を返した要素は、同じ要求の中でどちらも保存済みの結果のまま返す", async () => {
    const s = setup();
    await dispatch(call("notes.gather", [ONE, TWO]), s.deps);
    s.table.seed("notices", {
      pk: `PROJECT#${P_A}`,
      sk: "NOTE#three",
      schema_version: 1,
      version: 1,
      title: "three",
    });
    const result = await dispatch(
      call("notes.gather", [ONE, { ...TWO, result_only: true }, THREE], {
        requestId: "req-2",
      }),
      s.deps,
    );
    expect(itemsOf(result)).toEqual([
      { ok: true, item: { title: "one" } },
      { ok: true, item: { title: "two" } },
      { ok: false, status: 409, reason: "state_mismatch" },
    ]);
    expect(titles(s)).toEqual(["one", "two", "three"]);
  });
});
