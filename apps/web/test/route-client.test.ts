import { createDummyTransport, createOperationClient, type DummyDoc } from "@nd-factory/contracts/client";
import waitingCounts from "@nd-factory/contracts/generated/dummy/waiting_counts.get.json";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { createClock } from "@nd-factory/core/clock";
import { describe, expect, it, vi } from "vitest";
import { createReaders } from "../src/app/device.ts";
import { createScreenIo, frameClientOf, type ListRow, MAX_PAGES, readAllPages, roleFor, routeClientOf } from "../src/app/operations.ts";
import { ROUTE_OPERATIONS } from "../src/routes/route-operations.generated.ts";
import type { ApiSender } from "../src/offline/api-transport.ts";

const OWNER = { userId: "example-user-sub", fingerprint: "fp" };

// 生成したサンプルを返す送信の口。送信の照合は送信の口のテストが見るので、ここでは結果の受け渡しだけを見る
function dummySender(): ApiSender {
  const pick = { scenario: "normal", role: "owner", failure: null, offline: false, after: () => [], afterAll: () => [], attempt: () => 1, replay: () => null } as const;
  const client = createOperationClient(createDummyTransport({ "waiting_counts.get": waitingCounts as DummyDoc }, () => pick));
  return async (call) => {
    const result = await client.call(call.name as never, call.items as never);
    return { kind: "response", status: 200, result, retryAfter: null, date: null, owner: OWNER };
  };
}

describe("frameClientOf", () => {
  it("枠の 4 つの操作は送信の口へ渡す", async () => {
    const send = vi.fn<ApiSender>(async () => ({ kind: "aborted", reason: "session" }));
    const client = frameClientOf(send);
    for (const name of ["waiting_counts.get", "organizers.list", "teams.list", "projects.list"] as const) {
      // 形の未定の操作の要素は型が never なので、ここでは名前の受け渡しだけを見る
      await client.call(name, [{} as never]);
    }
    expect(send.mock.calls.map(([call]) => call.name)).toEqual(["waiting_counts.get", "organizers.list", "teams.list", "projects.list"]);
  });

  it("waiting_counts.get を送信の口へ渡し、生成したサンプルの件数を型つきで返す", async () => {
    const reply = await frameClientOf(dummySender()).call("waiting_counts.get", [{}]);
    expect(reply.kind).toBe("response");
    if (reply.kind !== "response" || !reply.result.ok) throw new Error("サンプルを受けていない");
    const [first] = reply.result.results;
    if (!first?.ok) throw new Error("要素が成功でない");
    expect(first.item).toEqual(((waitingCounts as DummyDoc).normal[0] as { item: unknown }).item);
    expect(first.item.waiting).toBeGreaterThan(0);
  });

  it("枠の操作でない名前は型が拒み、実行の時も送らずに投げる", async () => {
    const send = vi.fn<ApiSender>();
    const client = frameClientOf(send);
    // @ts-expect-error 枠の操作でない
    await expect(client.call("approvals.answer", [{}])).rejects.toThrow(TypeError);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("routeClientOf", () => {
  it("そのルートの表の操作は送信の口へ渡す", async () => {
    const send = vi.fn<ApiSender>(async () => ({ kind: "aborted", reason: "session" }));
    const client = routeClientOf("R6", send);
    for (const name of ROUTE_OPERATIONS.R6) await client.call(name, [{} as never]);
    expect(send.mock.calls.map(([call]) => call.name)).toEqual([...ROUTE_OPERATIONS.R6]);
  });

  it("送り直しの時刻の読み出しを始めた時点（timed）を、送信の口へそのまま渡す。渡さない呼び出しには付けない", async () => {
    const send = vi.fn<ApiSender>(async () => ({ kind: "aborted", reason: "session" }));
    const client = routeClientOf("R6", send);
    const [name] = ROUTE_OPERATIONS.R6;
    await client.call(name, [{} as never], { timed: { since: { perf: 5, wall: 1_700_000_000_000 } } });
    await client.call(name, [{} as never]);
    expect(send.mock.calls.map(([call]) => call)).toEqual([
      { name, items: [{}], timed: { since: { perf: 5, wall: 1_700_000_000_000 } } },
      { name, items: [{}] },
    ]);
  });

  it("ほかのルートの操作の名前は型が拒み、実行の時も送らずに投げる", async () => {
    const send = vi.fn<ApiSender>();
    const client = routeClientOf("R6", send);
    // @ts-expect-error R6 の表に無い（R7 の操作）
    await expect(client.call("questions.answer", [{}])).rejects.toThrow(TypeError);
    // @ts-expect-error スキーマの正本に無い名前
    await expect(client.call("nowhere.get", [{}])).rejects.toThrow(TypeError);
    expect(send).not.toHaveBeenCalled();
  });

  it("どのルートのクライアントも、そのルートの表の名前だけを受ける", async () => {
    for (const id of Object.keys(ROUTE_OPERATIONS) as (keyof typeof ROUTE_OPERATIONS)[]) {
      const send = vi.fn<ApiSender>(async () => ({ kind: "aborted", reason: "session" }));
      const client = routeClientOf(id, send) as { call(name: string, items: readonly unknown[]): Promise<unknown> };
      const outside = OPERATIONS.map((op) => op.name).filter((name) => !(ROUTE_OPERATIONS[id] as readonly string[]).includes(name));
      for (const name of outside) await expect(client.call(name, [{}]), `${id} ${name}`).rejects.toThrow(TypeError);
      for (const name of ROUTE_OPERATIONS[id]) await client.call(name, [{}]);
      expect(send).toHaveBeenCalledTimes(ROUTE_OPERATIONS[id].length);
    }
  });
});

// 全体の設計の機能一覧のうち、画面が受け持つ機能（web-routes.md の画面一覧。F27 は R17 の手元の会話）
const SCREEN_FEATURES = [...Array.from({ length: 20 }, (_, i) => `F${i + 1}`), "F24", "F25", "F27"];

// ルートの操作の表のどの操作の機能（スキーマの正本の features）にも現れない機能
function uncoveredFeatures(table: Readonly<Record<string, readonly string[]>>, features: readonly string[]): string[] {
  const byName = new Map<string, readonly string[]>(OPERATIONS.map((op) => [op.name, op.features]));
  const covered = new Set(Object.values(table).flatMap((names) => names.flatMap((n) => byName.get(n) ?? [])));
  return features.filter((f) => !covered.has(f));
}

describe("受け入れ条件 26: 画面の機能と、ルートの操作の対応", () => {
  it("F1〜F20・F24・F25・F27 のそれぞれが、1 つ以上のルートの操作に対応する", () => {
    expect(uncoveredFeatures(ROUTE_OPERATIONS, SCREEN_FEATURES)).toEqual([]);
  });

  it("ある機能の操作を表から消すと、その機能が対応の無い機能に出る", () => {
    // F12（承認と差し戻し）を持つ操作をすべての行から消す
    const f12 = new Set(OPERATIONS.filter((op) => op.features.includes("F12")).map((op) => op.name));
    const without = Object.fromEntries(Object.entries(ROUTE_OPERATIONS).map(([id, names]) => [id, names.filter((n) => !f12.has(n))]));
    expect(uncoveredFeatures(without, SCREEN_FEATURES)).toEqual(["F12"]);
  });
});

const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000000a";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000000b";

describe("roleFor", () => {
  const teams = [
    { team_id: TEAM_A, my_role: "owner" },
    { team_id: TEAM_B, my_role: "member" },
  ] as const;

  it("R8 は、プロジェクトの割り当て先のチームの役割を返す", () => {
    expect(roleFor("R8", { projectId: "prj_x" }, teams, { team_id: TEAM_B })).toBe("member");
    expect(roleFor("R8", { projectId: "prj_x" }, teams, { team_id: TEAM_A })).toBe("owner");
  });

  it("R9〜R13 は、ルートの teamId のチームの役割を返す", () => {
    for (const route of ["R9", "R10", "R11", "R12", "R13"] as const) {
      expect(roleFor(route, { teamId: TEAM_A }, teams, null), route).toBe("owner");
      expect(roleFor(route, { teamId: TEAM_B }, teams, null), route).toBe("member");
    }
  });

  it("前に開いたチームの役割でなく、対象のチームの役割を返す", () => {
    // 持ち主のチーム（TEAM_A）のプロジェクトを開いた後でも、R9 の対象が TEAM_B なら member
    expect(roleFor("R8", { projectId: "prj_x" }, teams, { team_id: TEAM_A })).toBe("owner");
    expect(roleFor("R9", { teamId: TEAM_B }, teams, { team_id: TEAM_A })).toBe("member");
  });

  it("対象の行を読む前・読めないとき・行が無いときは unknown", () => {
    expect(roleFor("R9", { teamId: TEAM_A }, null, null)).toBe("unknown");
    expect(roleFor("R9", { teamId: "team_01935b4e-7c2a-7d10-8f3e-0000000000ff" }, teams, null)).toBe("unknown");
    expect(roleFor("R9", {}, teams, null)).toBe("unknown");
    expect(roleFor("R8", { projectId: "prj_x" }, teams, null)).toBe("unknown");
    expect(roleFor("R8", { projectId: "prj_x" }, null, { team_id: TEAM_A })).toBe("unknown");
  });

  it("知らない役割の値は unknown にする", () => {
    expect(roleFor("R9", { teamId: TEAM_A }, [{ team_id: TEAM_A, my_role: "admin" }], null)).toBe("unknown");
  });

  it("ほかのルートは役割で出し分けず unknown", () => {
    for (const route of ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R14", "R15", "R16"] as const) {
      expect(roleFor(route, { teamId: TEAM_A }, teams, { team_id: TEAM_A }), route).toBe("unknown");
    }
  });
});

// 一覧の 1 ページの応答
function page(items: unknown[], next: string | null, date: string | null = null) {
  return {
    kind: "response" as const,
    status: 200,
    result: { ok: true as const, results: [{ ok: true, items, next_cursor: next }] as never },
    retryAfter: null,
    date,
    owner: OWNER,
  };
}

const failed = (status: number, itemStatus?: number) => ({
  kind: "response" as const,
  status,
  result:
    itemStatus === undefined
      ? { ok: false as const, status, reason: status === 401 ? "unauthenticated" : "unavailable" }
      : { ok: true as const, results: [{ ok: false, status: itemStatus, reason: "not_found" }] as never },
  retryAfter: null,
  date: null,
  owner: OWNER,
});

const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-0000000000a1";
const PROJECT_B = "prj_01935b4e-7c2a-7d10-8f3e-0000000000b1";

describe("readAllPages", () => {
  it("next_cursor が null になるまで、前のページの next_cursor を cursor に入れて読み、行をつなぐ", async () => {
    const send = vi
      .fn<ApiSender>()
      .mockResolvedValueOnce(page([{ team_id: TEAM_A, name: "acme", my_role: "owner" }], "c-1"))
      .mockResolvedValueOnce(page([{ team_id: TEAM_B, name: "acme-lab", my_role: "member" }], null, "Fri, 02 Jan 2026 03:04:05 GMT"));
    const read = await readAllPages(frameClientOf(send), "teams.list");
    expect(read).toEqual({
      kind: "ok",
      items: [
        { team_id: TEAM_A, name: "acme", my_role: "owner" },
        { team_id: TEAM_B, name: "acme-lab", my_role: "member" },
      ],
      date: "Fri, 02 Jan 2026 03:04:05 GMT",
    });
    expect(send.mock.calls.map(([call]) => call.items)).toEqual([[{}], [{ cursor: "c-1" }]]);
    // 行の型は操作の結果の形から導く
    if (read.kind === "ok") {
      const role: ListRow<"teams.list">["my_role"] = read.items[0]!.my_role;
      expect(role).toBe("owner");
    }
  });

  it("途中のページで失敗したら、読めたページも捨てて temporary を返す", async () => {
    const send = vi
      .fn<ApiSender>()
      .mockResolvedValueOnce(page([{ team_id: TEAM_A, name: "acme", my_role: "owner" }], "c-1"))
      .mockResolvedValueOnce(failed(503));
    expect(await readAllPages(frameClientOf(send), "teams.list")).toEqual({ kind: "temporary" });
  });

  it("401 は auth、アイテムの 403・404 は denied、通信の失敗と送らなかったものは temporary", async () => {
    const one = async (reply: Awaited<ReturnType<ApiSender>>) => readAllPages(frameClientOf(async () => reply), "projects.list");
    expect(await one(failed(401))).toEqual({ kind: "auth" });
    expect(await one(failed(200, 404))).toEqual({ kind: "denied" });
    expect(await one(failed(200, 403))).toEqual({ kind: "denied" });
    expect(await one(failed(200, 500))).toEqual({ kind: "temporary" });
    expect(await one({ kind: "network", owner: OWNER })).toEqual({ kind: "temporary" });
    expect(await one({ kind: "aborted", reason: "session" })).toEqual({ kind: "temporary" });
  });

  it("カーソルが続き続けても、上限のページで止めて temporary を返す", async () => {
    const send = vi.fn<ApiSender>(async () => page([], "again"));
    expect(await readAllPages(frameClientOf(send), "projects.list")).toEqual({ kind: "temporary" });
    expect(send).toHaveBeenCalledTimes(MAX_PAGES);
  });
});

describe("createReaders", () => {
  const owner = { userId: OWNER.userId, sessionId: "s" } as never;

  it("段 1 のプロジェクトとチームを、projects.list と teams.list の全ページから読む", async () => {
    const send = vi.fn<ApiSender>(async (call) =>
      call.name === "projects.list"
        ? (call.items[0] as { cursor?: string }).cursor === undefined
          ? page([{ project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web" }], "c-1")
          : page([{ project_id: PROJECT_B, team_id: TEAM_B, name: "acme-api" }], null, "Fri, 02 Jan 2026 03:04:05 GMT")
        : page([{ team_id: TEAM_A, name: "acme", my_role: "owner" }], null),
    );
    const readers = createReaders(send);
    expect(await readers.projects(owner)).toEqual({
      kind: "ok",
      items: [
        { id: PROJECT_A, teamId: TEAM_A, name: "acme-web" },
        { id: PROJECT_B, teamId: TEAM_B, name: "acme-api" },
      ],
      date: "Fri, 02 Jan 2026 03:04:05 GMT",
    });
    expect(await readers.teams(owner)).toEqual({ kind: "ok", items: [{ id: TEAM_A }], date: null });
  });

  it("読めなければ一時の失敗のまま返し、形の未定の読み出しは一時の失敗にする", async () => {
    const readers = createReaders(async () => ({ kind: "network", owner: OWNER }));
    expect(await readers.projects(owner)).toEqual({ kind: "temporary" });
    expect(await readers.teams(owner)).toEqual({ kind: "temporary" });
    expect(await readers.transfers(owner, TEAM_A)).toEqual({ kind: "temporary" });
    expect(await readers.screen(owner)).toEqual({ kind: "temporary" });
    expect(await readers.lists(owner)).toEqual({ kind: "temporary" });
    expect(await readers.target(owner, {} as never)).toBe("temporary");
  });

  it("会話の項目の件の対象は会話の先頭のページを読み直し、404 は値を null にする", async () => {
    const item = { operation: "organizer_messages.withdraw", targetId: "msg-1", item: { organizer_id: "org-1" } } as never;
    const send = vi.fn<ApiSender>(async () => page([{ message_id: "msg-1" }], null));
    const target = { kind: "organizer-messages", targetId: "org-1" };
    expect(await createReaders(send).target(owner, item)).toEqual({ ...target, value: [{ message_id: "msg-1" }] });
    expect(send).toHaveBeenCalledWith({ name: "organizer_messages.list", items: [{ organizer_id: "org-1" }] });
    const gone = createReaders(async () => ({ ...page([], null), result: { ok: true as const, results: [{ ok: false, status: 404 }] as never } }));
    expect(await gone.target(owner, item)).toEqual({ ...target, value: null });
  });
});

describe("createScreenIo", () => {
  const clock = createClock(() => Date.parse("2026-11-17T03:04:05Z"));
  const auth = {
    current: () => OWNER,
    isCurrent: async () => true,
    refresh: async () => true,
    signin: async () => undefined,
    sessionEnded: async () => undefined,
  };

  it("時刻の読み出しは、送信の口で projects.list の最初のページを読み、応答の Date を返す", async () => {
    const send = vi.fn<ApiSender>(async () => ({
      kind: "response",
      status: 200,
      result: { ok: true, results: [] },
      retryAfter: null,
      date: "Tue, 17 Nov 2026 03:04:00 GMT",
      owner: OWNER,
    }));
    const io = createScreenIo({ send, online: () => true, device: null, auth, clock, perfNow: () => 10 });
    const read = await io.readTime();
    expect(send.mock.calls.map(([call]) => call.name)).toEqual(["projects.list"]);
    expect(read?.apiNow).toBe(Date.parse("2026-11-17T03:04:00Z"));
    expect(read?.since).toEqual({ perf: 10, wall: clock.epochMs() });
  });

  it("つながっていないときは時刻を読まずに null を返す", async () => {
    const send = vi.fn<ApiSender>();
    const io = createScreenIo({ send, online: () => false, device: null, auth, clock, perfNow: () => 0 });
    expect(await io.readTime()).toBeNull();
    expect(io.online()).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("画面に送信の口を渡さず、端末のデータ・認証・時計はそのまま渡す", () => {
    const device = { begin: vi.fn(), apply: vi.fn(), deny: vi.fn(), readSnapshot: vi.fn(), press: vi.fn() };
    const io = createScreenIo({ send: vi.fn<ApiSender>(), online: () => true, device: device as never, auth, clock, perfNow: () => 0 });
    expect(io.device).toBe(device);
    expect(io.auth).toBe(auth);
    expect(io.clock).toBe(clock);
    expect(Object.keys(io).sort()).toEqual(["auth", "clock", "device", "online", "readTime"]);
    expect(createScreenIo({ send: vi.fn<ApiSender>(), online: () => true, device: null, auth, clock, perfNow: () => 0 }).device).toBeNull();
  });
});
