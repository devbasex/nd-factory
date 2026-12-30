import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildDummy, checkAfter } from "../scripts/artifacts.ts";
import {
  type AfterEntry,
  createDummyTransport,
  createOperationClient,
  type DummyDoc,
  type DummyPick,
  type DummyScenario,
  httpTransport,
  dummyReplayOf,
  pickDummy,
  type Transport,
} from "../src/client.ts";
import { z } from "zod";
import { AFTER_ROWS, defineOperation, isPending, type ItemOf, itemWith, MAX_ITEMS, okItem, okList, type OperationDef, resultSchemaOf } from "../src/operation.ts";
import { OPERATIONS } from "../src/operations/index.ts";
import { canonicalJson, itemFingerprintOf, replayFingerprintOf } from "../src/request-body.ts";
import { FIXTURE_CREATE, FIXTURE_LIST, FIXTURE_OPERATIONS } from "./fixtures/operations.ts";
import {
  CREATED_COMMENT_IDS,
  FIXTURE_BOARD_LIST,
  FIXTURE_COMMENT_CREATE,
  FIXTURE_COMMENT_LIST,
  FIXTURE_REVIEW_ANSWER,
  FIXTURE_REVIEW_GET,
  FIXTURE_TEAM_LIST,
  NORMAL_COMMENT_IDS,
  PROJECT_A,
  PROJECT_B,
  REVIEW_ID,
  SCREEN_FIXTURE_OPERATIONS,
  THREAD_ID,
} from "./fixtures/screen-operations.ts";

const UUID_V7 = "01935b4e-7c2a-7d10-8f3e-2b6f0c9a1d42";
const PROJECT_ID = `prj_${UUID_V7}`;
const NOTE_ID = `ntc_${UUID_V7}`;
const CREATED = { ok: true, item: { note_id: NOTE_ID, version: 1, created_at: "2026-11-17T03:04:05Z" } } as const;

const CREATE_ITEM: ItemOf<typeof FIXTURE_CREATE> = {
  project_id: PROJECT_ID,
  title: "見本",
  due_at: "2026-12-01T00:00:00Z",
  budget: { amount_minor: 1200, currency: "USD" },
  language: "ja-JP",
  time_zone: "Asia/Tokyo",
  repo: "acme/factory",
};
const LIST_ITEM: ItemOf<typeof FIXTURE_LIST> = { project_id: PROJECT_ID, cursor: null };

function replying(status: number, body: unknown): Transport {
  return async () => ({ status, body });
}

const DUMMIES: Record<string, DummyDoc | null> = Object.fromEntries(FIXTURE_OPERATIONS.map((op) => [op.name, buildDummy(op)]));

// 書いた後の記録の無い選び方。over で場面ごとの値を替える
function pickOf(over: Partial<DummyPick> = {}): DummyPick {
  return { scenario: "normal", role: "owner", failure: null, offline: false, after: () => [], afterAll: () => [], attempt: () => 1, replay: () => null, ...over };
}

function dummyClient(scenario: DummyScenario, dummies: Record<string, DummyDoc | null> = DUMMIES) {
  return createOperationClient(
    createDummyTransport(dummies, () => pickOf({ scenario })),
    FIXTURE_OPERATIONS,
  );
}

describe("createOperationClient", () => {
  it("送り手の応答を型つきの結果で返す", async () => {
    const client = createOperationClient(replying(200, [CREATED]), FIXTURE_OPERATIONS);
    const res = await client.call("fixture_notes.create", [CREATE_ITEM]);
    expect(res).toEqual({ ok: true, results: [CREATED] });
    if (res.ok && res.results[0]?.ok) expect(res.results[0].item.note_id).toBe(NOTE_ID);
  });

  it("要素 1 個と上限ちょうど（全部か無かの 2）で、要求と同じ件数の結果を受ける", async () => {
    const sent: number[] = [];
    const transport: Transport = async (_op, items) => {
      sent.push(items.length);
      return { status: 200, body: items.map(() => CREATED) };
    };
    const client = createOperationClient(transport, FIXTURE_OPERATIONS);
    expect((await client.call("fixture_notes.create", [CREATE_ITEM])).ok).toBe(true);
    expect((await client.call("fixture_notes.create", [CREATE_ITEM, CREATE_ITEM])).ok).toBe(true);
    expect(sent).toEqual([1, 2]);
  });

  it.each([
    ["結果の形に合わない", [{ ok: true, item: { note_id: "x" } }]],
    ["件数が要求と違う", [CREATED, CREATED]],
    ["配列でない", CREATED],
  ])("%s応答で response_invalid", async (_label, body) => {
    const client = createOperationClient(replying(200, body), FIXTURE_OPERATIONS);
    expect(await client.call("fixture_notes.create", [CREATE_ITEM])).toEqual({ ok: false, status: 0, reason: "response_invalid" });
  });

  // 見本の値のどのオブジェクトにも、後の版が足したような項目を足す
  const withExtra = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withExtra);
    if (value === null || typeof value !== "object") return value;
    return { ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withExtra(v)])), added_later: { any: 1 } };
  };

  // 操作の数に比例して時間が掛かるので、1 本で全部を回さず、操作ごとに分ける
  const shaped = (OPERATIONS as readonly OperationDef[]).filter((op) => !isPending(op.result) && !isPending(op.item));

  it("形のある操作がある", () => expect(shaped.length).toBeGreaterThan(0));

  it.each(shaped.map((op) => [op.name, op] as const))("知らない項目の付いた応答は、その項目を落として読む: %s", async (_name, op) => {
    const doc = buildDummy(op);
    const samples = [...(doc?.normal ?? []), ...(doc?.failures ?? [])];
    expect(samples.length).toBeGreaterThan(0);
    const strict = resultSchemaOf(op);
    for (const result of samples) {
      const body = [withExtra(result)];
      // API と生成物の検査が使う形は、余分な項目を今までどおり拒む
      expect(strict.safeParse(body[0]).success).toBe(false);
      const client = createOperationClient<readonly OperationDef[]>(replying(200, body), OPERATIONS);
      expect(await client.call(op.name as never, [{}] as never)).toEqual({ ok: true, results: [result] });
      // 受けた本文は書き換えない
      expect(body).toEqual([withExtra(result)]);
    }
  });

  it("知らない項目があっても、知っている項目の型が違えば response_invalid", async () => {
    const body = [{ ok: true, item: { ...CREATED.item, version: "1", added_later: 1 } }];
    const client = createOperationClient(replying(200, body), FIXTURE_OPERATIONS);
    expect(await client.call("fixture_notes.create", [CREATE_ITEM])).toEqual({ ok: false, status: 0, reason: "response_invalid" });
  });

  it("知らない項目の付いた problem の本文も、その項目を落として読む", async () => {
    const body = { type: "about:blank", status: 503, reason: "unavailable", added_later: "x" };
    const client = createOperationClient(replying(503, body), FIXTURE_OPERATIONS);
    expect(await client.call("fixture_notes.list", [LIST_ITEM])).toEqual({ ok: false, status: 503, reason: "unavailable" });
  });

  it("problem の本文で要求全体の誤りを返し、本文が読めなければ response_invalid", async () => {
    const problem = createOperationClient(replying(400, { type: "about:blank", status: 400, reason: "body_not_array" }), FIXTURE_OPERATIONS);
    expect(await problem.call("fixture_notes.list", [LIST_ITEM])).toEqual({ ok: false, status: 400, reason: "body_not_array" });
    const broken = createOperationClient(replying(500, "oops"), FIXTURE_OPERATIONS);
    expect(await broken.call("fixture_notes.list", [LIST_ITEM])).toEqual({ ok: false, status: 0, reason: "response_invalid" });
  });

  it.each([
    ["表に無い理由（502 の unexpected）", 502, { reason: "unexpected" }],
    ["problem の形でない（type が無い）", 400, { status: 400, reason: "body_not_array" }],
    ["本文の status が HTTP の状態と違う", 502, { type: "about:blank", status: 503, reason: "unavailable" }],
    ["status と reason が理由の表の組でない", 400, { type: "about:blank", status: 400, reason: "unavailable" }],
    ["正本に無い理由を持つ", 503, { type: "about:blank", status: 503, reason: "typo" }],
    ["理由と状態の組が正本と違う", 503, { type: "about:blank", status: 503, reason: "body_not_array" }],
    ["本文の status（400）が HTTP の状態（503）と違う", 503, { type: "about:blank", status: 400, reason: "body_not_array" }],
    ["type を持たない", 503, { status: 503, reason: "unavailable" }],
  ])("非 200 の%s本文は response_invalid", async (_label, status, body) => {
    const client = createOperationClient(replying(status, body), FIXTURE_OPERATIONS);
    expect(await client.call("fixture_notes.list", [LIST_ITEM])).toEqual({ ok: false, status: 0, reason: "response_invalid" });
  });

  it("既定の表は操作の表で、形の未定の操作の成功の応答は response_invalid", async () => {
    const client = createOperationClient(replying(200, [{ ok: true, item: {} }]));
    expect(await client.call("issue_requests.create", [{} as never])).toEqual({ ok: false, status: 0, reason: "response_invalid" });
  });
});

describe("httpTransport", () => {
  it("POST <baseUrl>/v1/<entity>/<verb> に Bearer と JSON の本文で送る", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify([CREATED]), { status: 200 });
    }) as unknown as typeof fetch;
    const transport = httpTransport({ baseUrl: "https://api.example.com", fetch: fakeFetch, token: async () => "tkn" });
    const res = await transport(FIXTURE_CREATE, [CREATE_ITEM]);
    expect(res).toEqual({ status: 200, body: [CREATED] });
    expect(calls[0]?.url).toBe("https://api.example.com/v1/fixture_notes/create");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.headers).toEqual({ "content-type": "application/json", authorization: "Bearer tkn" });
    expect(calls[0]?.init?.body).toBe(JSON.stringify([CREATE_ITEM]));
  });

  it("token が無ければ Authorization を付けず、JSON でない本文は null", async () => {
    const fakeFetch = (async () => new Response("<html>", { status: 502 })) as unknown as typeof fetch;
    const transport = httpTransport({ baseUrl: "https://api.example.com", fetch: fakeFetch, token: async () => null });
    expect(await transport(FIXTURE_LIST, [LIST_ITEM])).toEqual({ status: 502, body: null });
  });
});

describe("createDummyTransport", () => {
  const createDoc = DUMMIES["fixture_notes.create"];
  const listDoc = DUMMIES["fixture_notes.list"];

  it("場面ごとに要素ごとに 1 件ずつ返し、結果の zod に合う", async () => {
    for (const scenario of ["normal", "slow", "empty", "notFound"] as const) {
      const res = await dummyClient(scenario).call("fixture_notes.list", [LIST_ITEM]);
      expect(res.ok, scenario).toBe(true);
      if (!res.ok) continue;
      expect(res.results).toHaveLength(1);
      for (const r of res.results) expect(resultSchemaOf(FIXTURE_LIST).safeParse(r).success).toBe(true);
    }
  });

  it("要素 1 個の normal は 1 件、要素 5 個の normal は見本を順に回して 5 件", async () => {
    const one = await dummyClient("normal").call("fixture_notes.list", [LIST_ITEM]);
    expect(one).toEqual({ ok: true, results: [listDoc?.normal[0]] });
    // 同じアイテムを重ねると API と同じく要求全体の 400 duplicate_item になるため、続きの位置を要素ごとに変える
    const items = [0, 1, 2, 3, 4].map((i) => ({ ...LIST_ITEM, cursor: `c${i}` })) as [typeof LIST_ITEM, ...(typeof LIST_ITEM)[]];
    const five = await dummyClient("normal").call("fixture_notes.list", items);
    const normal = listDoc?.normal ?? [];
    expect(five).toEqual({ ok: true, results: [0, 1, 2, 3, 4].map((i) => normal[i % normal.length]) });
  });

  it("error は失敗の見本を選ばず要求全体の 503、notFound は 404、list の empty は空の一覧、create の empty は normal と同じ", async () => {
    expect(createDoc?.failures.length).toBeGreaterThan(0);
    expect(await dummyClient("error").call("fixture_notes.create", [CREATE_ITEM])).toEqual({ ok: false, status: 503, reason: "unavailable" });
    expect(await dummyClient("notFound").call("fixture_notes.create", [CREATE_ITEM])).toEqual({
      ok: true,
      results: [{ ok: false, status: 404, reason: "not_found" }],
    });
    const empty = { ok: true, items: [], next_cursor: null };
    // 同じアイテムを 2 件送ると API と同じく要求全体の 400 duplicate_item になるため、2 件目は続きの位置を指す
    expect(await dummyClient("empty").call("fixture_notes.list", [LIST_ITEM, { ...LIST_ITEM, cursor: "next" }])).toEqual({ ok: true, results: [empty, empty] });
    expect(await dummyClient("empty").call("fixture_notes.create", [CREATE_ITEM])).toEqual(await dummyClient("normal").call("fixture_notes.create", [CREATE_ITEM]));
  });

  it("examples.empty を書いた create の empty はその値を要素ごとに返す", async () => {
    const empty = { ok: true, item: { note_id: NOTE_ID, version: 2, created_at: "2026-11-17T03:04:05Z" } };
    const written = defineOperation({ ...FIXTURE_CREATE, examples: { empty }, owner: "#2" });
    const res = await dummyClient("empty", { ...DUMMIES, [written.name]: buildDummy(written) }).call("fixture_notes.create", [CREATE_ITEM, { ...CREATE_ITEM, title: "見本 2" }]);
    expect(res).toEqual({ ok: true, results: [empty, empty] });
  });

  it("上限ちょうどの要素で件数が要求と同じ", async () => {
    // 同じアイテムの重なりは要求全体の 400 のため、続きの位置を要素ごとに変える
    const items = Array.from({ length: MAX_ITEMS }, (_, i) => ({ ...LIST_ITEM, cursor: `c${i}` })) as [typeof LIST_ITEM, ...(typeof LIST_ITEM)[]];
    const res = await dummyClient("normal").call("fixture_notes.list", items);
    expect(res.ok && res.results.length).toBe(MAX_ITEMS);
    // 上限を越えると、API と同じく要求全体の 400
    const over = [...items, { ...LIST_ITEM, cursor: "over" }] as typeof items;
    expect(await dummyClient("normal").call("fixture_notes.list", over)).toEqual({ ok: false, status: 400, reason: "too_many_items", capacity: { now: MAX_ITEMS + 1, limit: MAX_ITEMS, unit: "items", reduce: "split" } });
  });

  it("形の未定の操作と、failures が 0 件の操作の error は要求全体の unavailable の 503", async () => {
    const pending = createOperationClient(createDummyTransport({ "issue_requests.create": null }, () => pickOf()), OPERATIONS);
    expect(await pending.call("issue_requests.create", [{} as never])).toEqual({ ok: false, status: 503, reason: "unavailable" });
    const noFailures = { "fixture_notes.list": { ...listDoc, failures: [] } as DummyDoc };
    expect(await dummyClient("error", noFailures).call("fixture_notes.list", [LIST_ITEM])).toEqual({ ok: false, status: 503, reason: "unavailable" });
    const noNormal = { "fixture_notes.list": { ...listDoc, normal: [] } as DummyDoc };
    expect(await dummyClient("normal", noNormal).call("fixture_notes.list", [LIST_ITEM])).toEqual({ ok: false, status: 503, reason: "unavailable" });
  });
});

describe("pickDummy", () => {
  const docs = Object.fromEntries(SCREEN_FIXTURE_OPERATIONS.map((op) => [op.name, buildDummy(op)])) as Record<string, DummyDoc>;
  const doc = (name: string): DummyDoc => {
    const d = docs[name];
    if (d === undefined) throw new Error(`ダミーが無い: ${name}`);
    return d;
  };
  const KEY = "01935b4e-7c2a-7d10-8f3e-0000000000aa";
  const answerItem = (answer: string) => ({ answer, review_id: REVIEW_ID, version: 1, idempotency_key: KEY });
  const listItem = { thread_id: THREAD_ID, cursor: null };
  const getItem = { review_id: REVIEW_ID };
  // 組（読み出しの名前・対象の ID）ごとの書いた後の記録
  const logOf = (entries: Record<string, readonly AfterEntry[]>) => (op: string, id: string) => entries[`${op} ${id}`] ?? [];
  const approved: AfterEntry[] = [{ write: "fixture_reviews.answer", discriminator: "approved", kind: "modify", rowId: REVIEW_ID }];
  const listBody = (res: { body: unknown }) => res.body as { ok: true; items: Array<Record<string, unknown>> };

  it("1: つながっていなければ送らない（送り手が投げる）", async () => {
    const transport = createDummyTransport(docs, () => pickOf({ offline: true }));
    await expect(transport(FIXTURE_REVIEW_GET, [getItem])).rejects.toThrow(TypeError);
  });

  it("2〜4: error・notFound・empty は書いた後の記録より先に効く", () => {
    const after = logOf({ [`fixture_reviews.get ${REVIEW_ID}`]: approved });
    const get = doc("fixture_reviews.get");
    expect(pickDummy(get, FIXTURE_REVIEW_GET, getItem, pickOf({ scenario: "error", after }))).toEqual({
      status: 503,
      body: { type: "about:blank", status: 503, reason: "unavailable" },
    });
    expect(pickDummy(get, FIXTURE_REVIEW_GET, getItem, pickOf({ scenario: "notFound", after }))).toEqual({ status: 200, body: { ok: false, status: 404, reason: "not_found" } });
    expect(pickDummy(get, FIXTURE_REVIEW_GET, getItem, pickOf({ scenario: "empty", after }))).toEqual({ status: 200, body: get.empty });
    const list = doc("fixture_comments.list");
    const created = logOf({ [`fixture_comments.list ${THREAD_ID}`]: [{ write: "fixture_comments.create", kind: "create", nth: 1, resultId: CREATED_COMMENT_IDS[0] ?? "" }] });
    expect(pickDummy(list, FIXTURE_COMMENT_LIST, listItem, pickOf({ scenario: "empty", after: created }))).toEqual({ status: 200, body: { ok: true, items: [], next_cursor: null } });
  });

  it("5: 1 件の読み出しは、判別値ごとの書いた後の見本の、並びの最後の書き込みの見本を返す", () => {
    const get = doc("fixture_reviews.get");
    const rejected: AfterEntry = { write: "fixture_reviews.answer", discriminator: "rejected", kind: "modify", rowId: REVIEW_ID };
    const after = logOf({ [`fixture_reviews.get ${REVIEW_ID}`]: [...approved, rejected] });
    expect(pickDummy(get, FIXTURE_REVIEW_GET, getItem, pickOf({ after }))).toEqual({ status: 200, body: get.after["fixture_reviews.answer.rejected"]?.[0 as never] });
    for (const scenario of ["normal", "slow"] as const) {
      const body = pickDummy(get, FIXTURE_REVIEW_GET, getItem, pickOf({ scenario, after: logOf({ [`fixture_reviews.get ${REVIEW_ID}`]: approved }) })).body;
      expect(body).toMatchObject({ item: { state: "approved" } });
    }
  });

  it("5: 一覧は normal の行に作った行を順に足し、変えた行だけを替えて足す行を記録の順に足す", () => {
    const list = doc("fixture_comments.list");
    const entries: AfterEntry[] = [
      { write: "fixture_comments.create", kind: "create", nth: 1, resultId: CREATED_COMMENT_IDS[0] ?? "" },
      { write: "fixture_comments.create", kind: "create", nth: 2, resultId: CREATED_COMMENT_IDS[1] ?? "" },
      { write: "fixture_comments.withdraw", kind: "modify", rowId: CREATED_COMMENT_IDS[1] ?? "" },
    ];
    const body = listBody(pickDummy(list, FIXTURE_COMMENT_LIST, listItem, pickOf({ after: logOf({ [`fixture_comments.list ${THREAD_ID}`]: entries }) })));
    expect(body.items.map((r) => r["comment_id"])).toEqual([...NORMAL_COMMENT_IDS, CREATED_COMMENT_IDS[0], CREATED_COMMENT_IDS[1], expect.any(String)]);
    expect(body.items.map((r) => r["withdrawn_at"] !== null)).toEqual([false, false, false, true, false]);
    expect(body.items[4]?.["withdraws"]).toBe(CREATED_COMMENT_IDS[1]);
    expect(resultSchemaOf(FIXTURE_COMMENT_LIST).safeParse(body).success).toBe(true);
    // 見本の値を書き換えない
    expect(list.normal[0]).toEqual(FIXTURE_COMMENT_LIST.examples?.normal?.[0]);
  });

  it("6: 役割の見本は role で選び、プロジェクト別の見本はアイテムの project_ids が 1 つのときにその鍵で選ぶ", () => {
    const teams = doc("fixture_teams.list");
    const roleOf = (role: "owner" | "member") => listBody(pickDummy(teams, FIXTURE_TEAM_LIST, { cursor: null }, pickOf({ role }))).items[0]?.["my_role"];
    expect(roleOf("owner")).toBe("owner");
    expect(roleOf("member")).toBe("member");
    const boards = doc("fixture_boards.list");
    for (const project of [PROJECT_A, PROJECT_B]) {
      const body = listBody(pickDummy(boards, FIXTURE_BOARD_LIST, { project_ids: [project], cursor: null }, pickOf()));
      expect(body).toEqual(boards.byProject?.[project]?.[0]);
      expect(body.items.every((r) => r["project_id"] === project)).toBe(true);
    }
    expect(pickDummy(boards, FIXTURE_BOARD_LIST, { project_ids: [`prj_${UUID_V7}`], cursor: null }, pickOf()).body).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(pickDummy(boards, FIXTURE_BOARD_LIST, { project_ids: [PROJECT_A, PROJECT_B], cursor: null }, pickOf()).body).toEqual(boards.normal[0]);
  });

  it("5: アイテムに対象の ID が無い一覧は、その読み出しのすべての組の記録を組の順に当て、ほかの読み出しの記録は当てない", () => {
    const teams = doc("fixture_teams.list");
    const created = { team_id: "team_01935b4e-7c2a-7d10-8f3e-2b6f0c9a1e51", name: "acme-new", my_role: "owner" };
    const joined = { team_id: "team_01935b4e-7c2a-7d10-8f3e-2b6f0c9a1e52", name: "acme-guest", my_role: "member" };
    const withAfter = { ...teams, after: { "fixture_teams.create": [created], "fixture_teams.join": [joined] } };
    // 組は作った・加わったチームの ID ごとで、一覧のアイテム（cursor だけ）では指せない
    const all: Record<string, readonly AfterEntry[]> = {
      "fixture_teams.list": [
        { write: "fixture_teams.create", kind: "create", nth: 1, resultId: created.team_id },
        { write: "fixture_teams.join", kind: "create", nth: 1, resultId: joined.team_id },
      ],
      "fixture_comments.list": [{ write: "fixture_comments.create", kind: "create", nth: 1, resultId: CREATED_COMMENT_IDS[0] ?? "" }],
    };
    const afterAll = (op: string) => all[op] ?? [];
    const body = listBody(pickDummy(withAfter, FIXTURE_TEAM_LIST, { cursor: null }, pickOf({ afterAll })));
    const before = listBody({ body: teams.byRole?.owner[0] }).items.map((r) => r["team_id"]);
    expect(body.items.map((r) => r["team_id"])).toEqual([...before, created.team_id, joined.team_id]);
    expect(resultSchemaOf(FIXTURE_TEAM_LIST).safeParse(body).success).toBe(true);
    // 対象の ID を持つ一覧は組で引き、ほかの組の記録を当てない
    const list = doc("fixture_comments.list");
    const scoped = listBody(pickDummy(list, FIXTURE_COMMENT_LIST, listItem, pickOf({ afterAll })));
    expect(scoped.items.map((r) => r["comment_id"])).toEqual(NORMAL_COMMENT_IDS);
  });

  it("6: プロジェクト別の見本を選んだ一覧は、選んだプロジェクトの ID の書いた後の記録を当てはめる", () => {
    const boards = doc("fixture_boards.list");
    const added = { board_id: `spr_${UUID_V7}`, project_id: PROJECT_A, title: "added" };
    const withAfter = { ...boards, after: { "fixture_boards.create": [added] } };
    const after = logOf({ [`fixture_boards.list ${PROJECT_A}`]: [{ write: "fixture_boards.create", kind: "create", nth: 1, resultId: added.board_id }] });
    const body = listBody(pickDummy(withAfter, FIXTURE_BOARD_LIST, { project_ids: [PROJECT_A], cursor: null }, pickOf({ after })));
    expect(body.items.map((r) => r["board_id"])).toContain(added.board_id);
  });

  it("6: プロジェクト別の見本を選んだ一覧には、別のプロジェクトの行の見本を足さない", () => {
    const boards = doc("fixture_boards.list");
    const ofA = { board_id: `spr_${UUID_V7}`, project_id: PROJECT_A, title: "added" };
    const withAfter = { ...boards, after: { "fixture_boards.create": [ofA] } };
    // B に作った記録が、A の行の見本を指す
    const after = logOf({ [`fixture_boards.list ${PROJECT_B}`]: [{ write: "fixture_boards.create", kind: "create", nth: 1, resultId: ofA.board_id }] });
    const body = listBody(pickDummy(withAfter, FIXTURE_BOARD_LIST, { project_ids: [PROJECT_B], cursor: null }, pickOf({ after })));
    expect(body.items.map((r) => r["board_id"])).not.toContain(ofA.board_id);
    expect(body.items.every((r) => r["project_id"] === PROJECT_B)).toBe(true);
  });

  // プロジェクト別の一覧へ、アイテムの project_id で行を作る書き込み。作る行の見本は A・B・A・B・A の順に並ぶ
  const boardIdOf = (k: number) => `spr_00000000-0000-7000-8000-${String(200 + k).padStart(12, "0")}`;
  const boardProjectOf = (k: number) => (k % 2 === 0 ? PROJECT_A : PROJECT_B);
  const boardFields = z.strictObject({ title: z.string().min(1).max(200) });
  const boardCreate = defineOperation({
    name: "fixture_boards.create",
    features: ["F1"],
    access: "write",
    delegationKind: "run",
    fields: boardFields,
    item: itemWith(boardFields, { project_id: z.string() }),
    sameTarget: "item",
    result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string() })),
    after: [{ read: "fixture_boards.list", target: "item.project_id" }],
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => ({ ok: true, item: { board_id: boardIdOf(k), project_id: boardProjectOf(k) } })), edge: [] },
    owner: "#28",
  });
  const boardListWith = (after: Record<string, unknown>) => defineOperation({ ...FIXTURE_BOARD_LIST, examples: { ...FIXTURE_BOARD_LIST.examples, after: after as never } });
  const createdBoards = Array.from({ length: AFTER_ROWS }, (_, k) => ({ board_id: boardIdOf(k), project_id: boardProjectOf(k), title: `made ${k}` }));

  it("プロジェクト別の一覧へ作る書き込みは、作るプロジェクトの行の見本と組の成功の結果を、そのプロジェクトで作った件数の順に返す", async () => {
    const list = boardListWith({ "fixture_boards.create": createdBoards });
    const ops = [list, boardCreate];
    expect(checkAfter(ops)).toEqual([]);
    const table = { "fixture_boards.list": buildDummy(list) as DummyDoc, "fixture_boards.create": buildDummy(boardCreate) as DummyDoc };
    const normal = table["fixture_boards.create"].normal;
    const madeIn = (project: string, ks: number[]) =>
      logOf({ [`fixture_boards.list ${project}`]: ks.map((k, i): AfterEntry => ({ write: "fixture_boards.create", kind: "create", nth: i + 1, resultId: boardIdOf(k) })) });
    const send = (project: string, after: DummyPick["after"]) =>
      createDummyTransport(table, () => pickOf({ after }), ops)(boardCreate, [{ title: "t", project_id: project }]);
    // 先頭の見本（A）と別のプロジェクト（B）から作り始めても、B の行の見本と組の結果を返す
    expect(await send(PROJECT_B, madeIn(PROJECT_B, []))).toEqual({ status: 200, body: [normal[1]] });
    expect(await send(PROJECT_B, madeIn(PROJECT_B, [1]))).toEqual({ status: 200, body: [normal[3]] });
    // B の行の見本を使い切ると 503
    expect((await send(PROJECT_B, madeIn(PROJECT_B, [1, 3]))).status).toBe(503);
    // A は A の見本の順に進む
    expect(await send(PROJECT_A, madeIn(PROJECT_A, [0]))).toEqual({ status: 200, body: [normal[2]] });
    // 読み直した B の一覧に、作った行が出る
    const read = pickDummy(table["fixture_boards.list"], list, { project_ids: [PROJECT_B], cursor: null }, pickOf({ after: madeIn(PROJECT_B, [1]) }), { ops });
    expect(listBody(read).items.map((r) => r["board_id"])).toContain(boardIdOf(1));
  });

  it("プロジェクト別の一覧と作った ID の 1 件の読み出しの両方へ作る書き込みは、別のプロジェクトで作った結果を数えずに、そのプロジェクトの見本を順に返す", async () => {
    const list = boardListWith({ "fixture_boards.create": createdBoards });
    const get = defineOperation({
      name: "fixture_boards.get",
      features: ["F1"],
      access: "read",
      delegationKind: "read",
      item: z.strictObject({ board_id: z.string() }),
      result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string(), title: z.string() })),
      examples: { normal: [{ ok: true, item: createdBoards[0] }], edge: [], after: { "fixture_boards.create": createdBoards.map((b) => ({ ok: true, item: b })) } },
      owner: "#28",
    });
    const create = defineOperation({
      ...boardCreate,
      after: [
        { read: "fixture_boards.list", target: "item.project_id" },
        { read: "fixture_boards.get", target: "result.item.board_id" },
      ],
    });
    const ops = [list, get, create];
    expect(checkAfter(ops)).toEqual([]);
    const table = {
      "fixture_boards.list": buildDummy(list) as DummyDoc,
      "fixture_boards.get": buildDummy(get) as DummyDoc,
      "fixture_boards.create": buildDummy(create) as DummyDoc,
    };
    const normal = table["fixture_boards.create"].normal;
    // 作った記録は、一覧のプロジェクトの組と、作った ID の 1 件の読み出しの組の両方に残る
    const madeAt = (ks: number[]) =>
      logOf(
        Object.fromEntries(
          [PROJECT_A, PROJECT_B].flatMap((project) => {
            const inProject = ks.filter((k) => boardProjectOf(k) === project);
            const listed: [string, AfterEntry[]] = [
              `fixture_boards.list ${project}`,
              inProject.map((k, i) => ({ write: "fixture_boards.create", kind: "create", nth: i + 1, resultId: boardIdOf(k) })),
            ];
            const got = inProject.map((k): [string, AfterEntry[]] => [`fixture_boards.get ${boardIdOf(k)}`, [{ write: "fixture_boards.create", kind: "create", nth: 1, resultId: boardIdOf(k) }]]);
            return [listed, ...got];
          }),
        ),
      );
    const send = (project: string, after: DummyPick["after"]) =>
      createDummyTransport(table, () => pickOf({ after }), ops)(create, [{ title: "t", project_id: project }]);
    // A で 1 件作った後も、B の最初の見本から返し、B の 2 回目も成功する
    expect(await send(PROJECT_B, madeAt([0]))).toEqual({ status: 200, body: [normal[1]] });
    expect(await send(PROJECT_B, madeAt([0, 1]))).toEqual({ status: 200, body: [normal[3]] });
    // A は A の見本の順に進み、B で作った結果を数えない
    expect(await send(PROJECT_A, madeAt([0, 1, 3]))).toEqual({ status: 200, body: [normal[2]] });
    expect((await send(PROJECT_B, madeAt([0, 1, 3]))).status).toBe(503);
  });

  it("プロジェクト別の一覧で既にある行を変える書き込みは、変えた後の行が反映先のプロジェクトの行でなければ成功を返さずに要求全体の 503", async () => {
    const boards = doc("fixture_boards.list");
    const rowOf = (project: string) => listBody({ body: boards.byProject?.[project]?.[0] }).items[0] ?? {};
    const rowA = rowOf(PROJECT_A);
    const rowB = rowOf(PROJECT_B);
    const renamed = Object.fromEntries([rowA, rowB].map((r) => [String(r["board_id"]), { row: { ...r, title: "renamed" } }]));
    const list = boardListWith({ "fixture_boards.rename": renamed });
    const renameWith = (target: string, resultProject: string, normal: readonly Record<string, unknown>[] = [{ board_id: String(rowA["board_id"]), project_id: resultProject }]) =>
      defineOperation({
        name: "fixture_boards.rename",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        fields: boardFields,
        item: itemWith(boardFields, { board_id: z.string(), project_id: z.string() }),
        sameTarget: "item",
        result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string() })),
        after: [{ read: "fixture_boards.list", target }],
        examples: { normal: normal.map((item) => ({ ok: true, item })), edge: [] },
        owner: "#28",
      });
    const unavailable = { status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } };
    for (const [label, target, resultProject, item, ok] of [
      ["アイテムの project_id が行と同じ", "item.project_id", PROJECT_A, { board_id: rowA["board_id"], project_id: PROJECT_A }, true],
      ["アイテムの project_id が行と違う", "item.project_id", PROJECT_A, { board_id: rowA["board_id"], project_id: PROJECT_B }, false],
      ["成功の結果の project_id が行と同じ", "result.item.project_id", PROJECT_A, { board_id: rowA["board_id"], project_id: PROJECT_A }, true],
      ["成功の結果の project_id が行と違う", "result.item.project_id", PROJECT_A, { board_id: rowB["board_id"], project_id: PROJECT_B }, false],
    ] as const) {
      const rename = renameWith(target, resultProject);
      const ops = [list, rename];
      const table = { "fixture_boards.list": buildDummy(list) as DummyDoc, "fixture_boards.rename": buildDummy(rename) as DummyDoc };
      const res = await createDummyTransport(table, () => pickOf(), ops)(rename, [{ title: "t", ...item }]);
      if (ok) expect(res.status, label).toBe(200);
      else expect(res, label).toEqual(unavailable);
    }
    // アイテムの project_id を反映先にした更新でも、成功の結果は変えた行の ID と project_id を持つものを選び、別のプロジェクトの別の行を指す結果を返さない
    const resultOf = (r: Record<string, unknown>) => ({ board_id: String(r["board_id"]), project_id: String(r["project_id"]) });
    for (const [label, normal, expected] of [
      ["B の行に合う結果がある", [resultOf(rowA), resultOf(rowB)], { ok: true, item: resultOf(rowB) }],
      ["A の行の結果しか無い", [resultOf(rowA)], null],
    ] as const) {
      const rename = renameWith("item.project_id", PROJECT_A, normal);
      const ops = [list, rename];
      const table = { "fixture_boards.list": buildDummy(list) as DummyDoc, "fixture_boards.rename": buildDummy(rename) as DummyDoc };
      const res = await createDummyTransport(table, () => pickOf(), ops)(rename, [{ title: "t", board_id: rowB["board_id"], project_id: PROJECT_B }]);
      expect(res, label).toEqual(expected === null ? unavailable : { status: 200, body: [expected] });
      // 生成の照らしも同じ規則で、B の行に合う成功の結果が無い定義を断つ
      const lacking = checkAfter(ops).filter((p) => p.problem.includes("合う成功の結果"));
      if (expected === null) expect(lacking, label).not.toEqual([]);
      else expect(lacking, label).toEqual([]);
    }
  });

  it("既にある行を変え、別の読み出しへ行も作る書き込みは、変えた行に合う結果に絞ってから作った件数を数える", async () => {
    const boards = doc("fixture_boards.list");
    const rowOf = (project: string) => listBody({ body: boards.byProject?.[project]?.[0] }).items[0] ?? {};
    const rows = [rowOf(PROJECT_A), rowOf(PROJECT_B)];
    const renamed = Object.fromEntries(rows.map((r) => [String(r["board_id"]), { row: { ...r, title: "published" } }]));
    const list = boardListWith({ "fixture_boards.publish": renamed });
    const publishIdOf = (k: number) => `spr_00000000-0000-7000-8000-${String(300 + k).padStart(12, "0")}`;
    // 成功の結果は A・B・A・B・A の行を順に指し、どれも別の公開履歴を作る
    const results = Array.from({ length: AFTER_ROWS }, (_, k) => {
      const r = rows[k % 2] ?? {};
      return { board_id: String(r["board_id"]), project_id: String(r["project_id"]), publish_id: publishIdOf(k) };
    });
    const history = defineOperation({
      name: "fixture_publishes.get",
      features: ["F1"],
      access: "read",
      delegationKind: "read",
      item: z.strictObject({ publish_id: z.string() }),
      result: okItem(z.strictObject({ publish_id: z.string(), board_id: z.string() })),
      examples: {
        normal: [{ ok: true, item: { publish_id: publishIdOf(0), board_id: results[0]?.board_id ?? "" } }],
        edge: [],
        after: { "fixture_boards.publish": results.map((r) => ({ ok: true, item: { publish_id: r.publish_id, board_id: r.board_id } })) },
      },
      owner: "#28",
    });
    const publish = defineOperation({
      name: "fixture_boards.publish",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      fields: boardFields,
      item: itemWith(boardFields, { board_id: z.string(), project_id: z.string() }),
      sameTarget: "item",
      result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string(), publish_id: z.string() })),
      after: [
        { read: "fixture_boards.list", target: "item.project_id" },
        { read: "fixture_publishes.get", target: "result.item.publish_id" },
      ],
      examples: { normal: results.map((item) => ({ ok: true, item })), edge: [] },
      owner: "#28",
    });
    const ops = [list, history, publish];
    expect(checkAfter(ops).filter((p) => p.problem.includes("合う成功の結果"))).toEqual([]);
    const table = {
      "fixture_boards.list": buildDummy(list) as DummyDoc,
      "fixture_publishes.get": buildDummy(history) as DummyDoc,
      "fixture_boards.publish": buildDummy(publish) as DummyDoc,
    };
    const normal = table["fixture_boards.publish"].normal;
    const rowB = rows[1] ?? {};
    // 未使用の先頭の結果が A の行を指していても、B の行に合う結果を返す
    const res = await createDummyTransport(table, () => pickOf(), ops)(publish, [{ title: "t", board_id: rowB["board_id"], project_id: PROJECT_B }]);
    expect(res).toEqual({ status: 200, body: [normal[1]] });
    // 後ろの候補（A の行の 2 つ目の結果）が先に使われていても、同じ ID を再び選ばず、候補の先頭の未使用の結果を返す
    const rowA = rows[0] ?? {};
    const usedLater = (read: string, id: string): readonly AfterEntry[] =>
      read === "fixture_publishes.get" && id === publishIdOf(2) ? [{ write: "fixture_boards.publish", kind: "create", nth: 1, resultId: publishIdOf(2) }] : [];
    const again = await createDummyTransport(table, () => pickOf({ after: usedLater }), ops)(publish, [{ title: "t", board_id: rowA["board_id"], project_id: PROJECT_A }]);
    expect(again).toEqual({ status: 200, body: [normal[0]] });
  });

  // プロジェクト別の一覧で既にある行を変え、別のプロジェクト別の一覧へ写しを作る書き込み。A に 2 行、B に 1 行がある
  const idAt = (prefix: string, n: number) => `${prefix}_00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const [copyA1, copyA2, copyB] = [
    { board_id: idAt("spr", 401), project_id: PROJECT_A, title: "a1" },
    { board_id: idAt("spr", 402), project_id: PROJECT_A, title: "a2" },
    { board_id: idAt("spr", 403), project_id: PROJECT_B, title: "b" },
  ] as const;
  const copyIdOf = (k: number) => idAt("spr", 500 + k);
  const pageOf = (rows: readonly unknown[]) => ({ ok: true, items: rows, next_cursor: null });
  // pointed は k 件目の成功の結果が変える行、projects は k 件目の結果が作る写しの所属。withProject が偽なら成功の結果は project_id を持たない
  const copyOpsOf = (pointed: readonly { board_id: string; project_id: string }[], projects: readonly string[], withProject: boolean) => {
    const results = pointed.map((r, k) => (withProject ? { board_id: r.board_id, project_id: r.project_id, copy_id: copyIdOf(k) } : { board_id: r.board_id, copy_id: copyIdOf(k) }));
    const made = pointed.map((r, k) => ({ copy_id: copyIdOf(k), board_id: r.board_id, project_id: projects[k] ?? "" }));
    const changed = Object.fromEntries([copyA1, copyA2, copyB].map((r) => [r.board_id, { row: { ...r, title: "copied" } }]));
    // normal を省くと生成した行が一覧に現れ、変えた後の見本の鍵が無い行になるため、対象の行だけを normal に書く
    const boards = defineOperation({
      ...FIXTURE_BOARD_LIST,
      examples: {
        normal: [pageOf([copyA1, copyA2, copyB])],
        byProject: { [PROJECT_A]: [pageOf([copyA1, copyA2])], [PROJECT_B]: [pageOf([copyB])] },
        after: { "fixture_boards.copy": changed },
      },
    });
    const copies = defineOperation({
      name: "fixture_copies.list",
      features: ["F1"],
      access: "read",
      delegationKind: "read",
      item: z.strictObject({ project_ids: z.array(z.string()).min(1).max(20).optional(), cursor: z.string().nullable() }),
      result: okList(z.strictObject({ copy_id: z.string(), board_id: z.string(), project_id: z.string() })),
      rowId: "copy_id",
      examples: {
        byProject: { [PROJECT_A]: [pageOf([{ copy_id: idAt("spr", 490), board_id: copyA1.board_id, project_id: PROJECT_A }])], [PROJECT_B]: [pageOf([])] },
        after: { "fixture_boards.copy": made },
      },
      owner: "#28",
    });
    const copy = defineOperation({
      name: "fixture_boards.copy",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      fields: boardFields,
      item: itemWith(boardFields, { board_id: z.string(), project_id: z.string() }),
      sameTarget: "item",
      result: okItem(withProject ? z.strictObject({ board_id: z.string(), project_id: z.string(), copy_id: z.string() }) : z.strictObject({ board_id: z.string(), copy_id: z.string() })),
      after: [
        { read: "fixture_boards.list", target: "item.project_id" },
        { read: "fixture_copies.list", target: "item.project_id" },
      ],
      examples: { normal: results.map((item) => ({ ok: true, item })), edge: [] },
      owner: "#28",
    });
    return { boards, copies, copy, ops: [boards, copies, copy] };
  };

  it("同じプロジェクトの別の行を続けて変えて写しも作る書き込みは、使った結果の ID で判定し、未使用の結果を飛ばさず、上限より前に 503 にしない", async () => {
    // 成功の結果は A1・A2・A1・B・A2 の行を順に指し、写しはその行のプロジェクトに作る
    const { boards, copies, copy, ops } = copyOpsOf([copyA1, copyA2, copyA1, copyB, copyA2], [PROJECT_A, PROJECT_A, PROJECT_A, PROJECT_B, PROJECT_A], true);
    expect(checkAfter(ops)).toEqual([]);
    const table = {
      "fixture_boards.list": buildDummy(boards) as DummyDoc,
      "fixture_copies.list": buildDummy(copies) as DummyDoc,
      "fixture_boards.copy": buildDummy(copy) as DummyDoc,
    };
    const normal = table["fixture_boards.copy"].normal;
    const madeInA = (ks: number[]) =>
      logOf({ [`fixture_copies.list ${PROJECT_A}`]: ks.map((k, i): AfterEntry => ({ write: "fixture_boards.copy", kind: "create", nth: i + 1, resultId: copyIdOf(k) })) });
    const send = (row: { board_id: string; project_id: string }, after: DummyPick["after"]) =>
      createDummyTransport(table, () => pickOf({ after }), ops)(copy, [{ title: "t", board_id: row.board_id, project_id: row.project_id }]);
    expect(await send(copyA2, madeInA([]))).toEqual({ status: 200, body: [normal[1]] });
    // A2 で作った分を数えず、A1 の最初の結果を返す
    expect(await send(copyA1, madeInA([1]))).toEqual({ status: 200, body: [normal[0]] });
    // A に 2 件作った後も、A1 の未使用の結果を返す
    expect(await send(copyA1, madeInA([1, 0]))).toEqual({ status: 200, body: [normal[2]] });
    expect((await send(copyA1, madeInA([1, 0, 2]))).status).toBe(503);
  });

  it("読み出しの定義を省いた一覧へ成功の結果の project_id で作る書き込みは、同じプロジェクトに作った件数だけ候補を進め、2 件目以降の未使用の結果を返す", async () => {
    // 成功の結果はどれも A に別の行を作る。一覧の操作の定義を ops に渡さないため、作った行の ID を取れず、件数で位置を決める
    const create = defineOperation({
      ...boardCreate,
      after: [{ read: "fixture_boards.list", target: "result.item.project_id" }],
      examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => ({ ok: true, item: { board_id: boardIdOf(k), project_id: PROJECT_A } })), edge: [] },
    });
    const table = { "fixture_boards.create": buildDummy(create) as DummyDoc };
    const normal = table["fixture_boards.create"].normal;
    const madeInA = (n: number) =>
      logOf({ [`fixture_boards.list ${PROJECT_A}`]: Array.from({ length: n }, (_, i): AfterEntry => ({ write: "fixture_boards.create", kind: "create", nth: i + 1, resultId: boardIdOf(i) })) });
    const send = (n: number) => createDummyTransport(table, () => pickOf({ after: madeInA(n) }), [create])(create, [{ title: "t", project_id: PROJECT_A }]);
    expect(await send(0)).toEqual({ status: 200, body: [normal[0]] });
    expect(await send(1)).toEqual({ status: 200, body: [normal[1]] });
    expect(await send(2)).toEqual({ status: 200, body: [normal[2]] });
    expect((await send(AFTER_ROWS)).status).toBe(503);
    // 同じ要求で同じプロジェクトに 2 件作るときも、2 件目は次の結果を返す
    const twice = await createDummyTransport(table, () => pickOf({ after: madeInA(0) }), [create])(create, [
      { title: "t", project_id: PROJECT_A },
      { title: "u", project_id: PROJECT_A },
    ]);
    expect(twice).toEqual({ status: 200, body: [normal[0], normal[1]] });
  });

  it("プロジェクト別の見本を持つ一覧へ書き込む操作は、その一覧の操作の定義を ops に渡さなければ、送り手を組む時点で投げる", () => {
    const list = boardListWith({ "fixture_boards.create": createdBoards });
    const table = { "fixture_boards.list": buildDummy(list) as DummyDoc, "fixture_boards.create": buildDummy(boardCreate) as DummyDoc };
    expect(() => createDummyTransport(table, () => pickOf(), [boardCreate])).toThrow(TypeError);
    expect(() => pickDummy(table["fixture_boards.create"], boardCreate, { title: "t", project_id: PROJECT_A }, pickOf(), { ops: [boardCreate], docs: table })).toThrow(TypeError);
    expect(() => createDummyTransport(table, () => pickOf(), [list, boardCreate])).not.toThrow();
  });

  it("生成の照らしは、変えた後の行ごとに、作る先のプロジェクトの条件と変える行の条件をすべて満たす成功の結果があるかを照らす", () => {
    // A1 の行を指す結果は 1 件目だけで、その結果が作る写しは B に属する。ダミーは A1 の更新を初回から 503 にする
    const { ops } = copyOpsOf([copyA1, copyB, copyA2, copyB, copyA2], [PROJECT_B, PROJECT_A, PROJECT_A, PROJECT_B, PROJECT_A], false);
    expect(checkAfter(ops).filter((p) => p.problem.includes("合う成功の結果"))).toHaveLength(1);
    // A1 を指す結果の写しが A に属すれば、問題にならない
    const fine = copyOpsOf([copyA1, copyB, copyA2, copyB, copyA2], [PROJECT_A, PROJECT_B, PROJECT_A, PROJECT_B, PROJECT_A], false);
    expect(checkAfter(fine.ops)).toEqual([]);
  });

  it("行自身の ID の項目が違う 2 つのプロジェクト別の一覧を同時に変える書き込みは、生成の照らしが同じプロジェクトの行のすべての組み合わせを照らす", () => {
    const [boardA1, boardA2] = [
      { board_id: idAt("spr", 601), project_id: PROJECT_A, title: "a1" },
      { board_id: idAt("spr", 602), project_id: PROJECT_A, title: "a2" },
    ];
    const [tagA1, tagA2] = [
      { tag_id: idAt("spr", 611), project_id: PROJECT_A, title: "t1" },
      { tag_id: idAt("spr", 612), project_id: PROJECT_A, title: "t2" },
    ];
    const changedOf = (rows: readonly Record<string, string>[], field: string) => Object.fromEntries(rows.map((r) => [r[field] ?? "", { row: { ...r, title: "linked" } }]));
    // 一覧に現れる行を対象の行だけにするため、どちらの一覧も normal を書く
    const boards = defineOperation({
      ...FIXTURE_BOARD_LIST,
      examples: {
        normal: [pageOf([boardA1, boardA2])],
        byProject: { [PROJECT_A]: [pageOf([boardA1, boardA2])] },
        after: { "fixture_boards.link": changedOf([boardA1, boardA2], "board_id") },
      },
    });
    const tags = defineOperation({
      name: "fixture_tags.list",
      features: ["F1"],
      access: "read",
      delegationKind: "read",
      item: z.strictObject({ project_ids: z.array(z.string()).min(1).max(20).optional(), cursor: z.string().nullable() }),
      result: okList(z.strictObject({ tag_id: z.string(), project_id: z.string(), title: z.string() })),
      rowId: "tag_id",
      examples: {
        normal: [pageOf([tagA1, tagA2])],
        byProject: { [PROJECT_A]: [pageOf([tagA1, tagA2])] },
        after: { "fixture_boards.link": changedOf([tagA1, tagA2], "tag_id") },
      },
      owner: "#28",
    });
    const linkOf = (pairs: readonly [Record<string, string>, Record<string, string>][]) =>
      defineOperation({
        name: "fixture_boards.link",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        fields: boardFields,
        item: itemWith(boardFields, { board_id: z.string(), tag_id: z.string(), project_id: z.string() }),
        sameTarget: "item",
        result: okItem(z.strictObject({ board_id: z.string(), tag_id: z.string(), project_id: z.string() })),
        after: [
          { read: "fixture_boards.list", target: "item.project_id" },
          { read: "fixture_tags.list", target: "item.project_id" },
        ],
        examples: { normal: pairs.map(([b, t]) => ({ ok: true, item: { board_id: b["board_id"], tag_id: t["tag_id"], project_id: PROJECT_A } })), edge: [] },
        owner: "#28",
      });
    const lackingOf = (pairs: readonly [Record<string, string>, Record<string, string>][]) =>
      checkAfter([boards, tags, linkOf(pairs)]).filter((p) => p.problem.includes("合う成功の結果"));
    // (A1, T1) と (A2, T2) の結果だけでは、入力が受け付ける (A1, T2) と (A2, T1) の更新がいつも 503 になる
    expect(lackingOf([[boardA1, tagA1], [boardA2, tagA2]])).toHaveLength(2);
    expect(checkAfter([boards, tags, linkOf([[boardA1, tagA1], [boardA2, tagA2], [boardA1, tagA2], [boardA2, tagA1]])])).toEqual([]);
    // 判別つきの union の枝が (A1, T1) と (A2, T2) だけを受け付ける定義では、入力で指定できない (A1, T2) と (A2, T1) の成功の見本を求めない
    const pairFields = z.discriminatedUnion("pair", [
      z.strictObject({ pair: z.literal("first"), title: z.string().min(1).max(200), board_id: z.literal(boardA1.board_id), tag_id: z.literal(tagA1.tag_id) }),
      z.strictObject({ pair: z.literal("second"), title: z.string().min(1).max(200), board_id: z.literal(boardA2.board_id), tag_id: z.literal(tagA2.tag_id) }),
    ]);
    const pairedLink = defineOperation({
      ...linkOf([[boardA1, tagA1], [boardA2, tagA2]]),
      fields: pairFields,
      item: itemWith(pairFields, { project_id: z.string() }),
    });
    expect(checkAfter([boards, tags, pairedLink])).toEqual([]);
  });

  it("一覧の既にある行を変える書き込みの入力が、一覧の行自身の ID の項目を持たなければ、生成の照らしが断つ", () => {
    const changed = Object.fromEntries([copyA1, copyA2, copyB].map((r) => [r.board_id, { row: { ...r, title: "moved" } }]));
    const boards = defineOperation({
      ...FIXTURE_BOARD_LIST,
      examples: { byProject: { [PROJECT_A]: [pageOf([copyA1, copyA2])], [PROJECT_B]: [pageOf([copyB])] }, after: { "fixture_boards.move": changed } },
    });
    const moveWith = (extra: z.ZodRawShape) =>
      defineOperation({
        name: "fixture_boards.move",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        fields: boardFields,
        item: itemWith(boardFields, extra),
        sameTarget: "item",
        result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string() })),
        after: [{ read: "fixture_boards.list", target: "item.project_id" }],
        examples: { normal: [copyA1, copyA2, copyB].map((r) => ({ ok: true, item: { board_id: r.board_id, project_id: r.project_id } })), edge: [] },
        owner: "#28",
      });
    const missing = (extra: z.ZodRawShape) => checkAfter([boards, moveWith(extra)]).filter((p) => p.problem.includes("必ずある文字列として持たない"));
    // 一覧の rowId は board_id で、入力の行の ID の項目の名前が違うと、ダミーは変える行の ID を取れない
    expect(missing({ target_board_id: z.string(), project_id: z.string() })).toHaveLength(1);
    expect(missing({ board_id: z.string().optional(), project_id: z.string() })).toHaveLength(1);
    expect(missing({ board_id: z.string(), project_id: z.string() })).toEqual([]);
  });

  it("作成と更新を判別値で切り替える書き込みは、更新の判別値では normal の全体から選び、生成の照らしも同じ範囲で照らす", async () => {
    const boards = doc("fixture_boards.list");
    const rowOf = (project: string) => listBody({ body: boards.byProject?.[project]?.[0] }).items[0] ?? {};
    const listed = [rowOf(PROJECT_A), rowOf(PROJECT_B)];
    const saveFields = z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("create"), title: z.string().min(1).max(200) }),
      z.strictObject({ mode: z.literal("rename"), title: z.string().min(1).max(200) }),
    ]);
    const changed = Object.fromEntries([...listed, ...createdBoards].map((r) => [String(r["board_id"]), { row: { ...r, title: "renamed" } }]));
    const list = boardListWith({ "fixture_boards.save.create": createdBoards, "fixture_boards.save.rename": changed });
    // 先頭の AFTER_ROWS 件は作った行の結果で、既にある A・B の行の更新の結果は 6 件目と 7 件目にだけある
    const results = [...createdBoards, ...listed].map((r) => ({ board_id: String(r["board_id"]), project_id: String(r["project_id"]) }));
    const save = defineOperation({
      name: "fixture_boards.save",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      fields: saveFields,
      item: itemWith(saveFields, { board_id: z.string(), project_id: z.string() }),
      sameTarget: "item",
      result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string() })),
      after: [{ read: "fixture_boards.list", target: "item.project_id", discriminator: "mode" }],
      examples: { normal: results.map((item) => ({ ok: true, item })), edge: [] },
      owner: "#28",
    });
    const ops = [list, save];
    expect(checkAfter(ops).filter((p) => p.problem.includes("合う成功の結果"))).toEqual([]);
    const table = { "fixture_boards.list": buildDummy(list) as DummyDoc, "fixture_boards.save": buildDummy(save) as DummyDoc };
    const normal = table["fixture_boards.save"].normal;
    const rowA = listed[0] ?? {};
    const renamed = await createDummyTransport(table, () => pickOf(), ops)(save, [{ mode: "rename", title: "t", board_id: rowA["board_id"], project_id: PROJECT_A }]);
    expect(renamed).toEqual({ status: 200, body: [normal[AFTER_ROWS]] });
    const created = await createDummyTransport(table, () => pickOf(), ops)(save, [{ mode: "create", title: "t", board_id: rowA["board_id"], project_id: PROJECT_B }]);
    expect(created).toEqual({ status: 200, body: [normal[1]] });
  });

  it("プロジェクトを成功の結果から取る更新は、入力が project_id を持たなくても、生成の照らしが行ごとに合う成功の結果を求める", async () => {
    const boards = doc("fixture_boards.list");
    const rowOf = (project: string) => listBody({ body: boards.byProject?.[project]?.[0] }).items[0] ?? {};
    const [rowA, rowB] = [rowOf(PROJECT_A), rowOf(PROJECT_B)];
    const renamed = Object.fromEntries([rowA, rowB].map((r) => [String(r["board_id"]), { row: { ...r, title: "renamed" } }]));
    const list = boardListWith({ "fixture_boards.rename": renamed });
    const resultOf = (r: Record<string, unknown>) => ({ board_id: String(r["board_id"]), project_id: String(r["project_id"]) });
    // 入力は board_id だけを持ち、プロジェクトは成功の結果の project_id から取る
    const renameWith = (rows: readonly Record<string, unknown>[]) =>
      defineOperation({
        name: "fixture_boards.rename",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        fields: boardFields,
        item: itemWith(boardFields, { board_id: z.string() }),
        sameTarget: "item",
        result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string() })),
        after: [{ read: "fixture_boards.list", target: "result.item.project_id" }],
        examples: { normal: rows.map((r) => ({ ok: true, item: resultOf(r) })), edge: [] },
        owner: "#28",
      });
    // B の行に合う成功の結果が無いと、ダミーは B の行の更新をいつも 503 にするため、生成の照らしが断つ
    const lacking = renameWith([rowA]);
    const table = { "fixture_boards.list": buildDummy(list) as DummyDoc, "fixture_boards.rename": buildDummy(lacking) as DummyDoc };
    expect((await createDummyTransport(table, () => pickOf(), [list, lacking])(lacking, [{ title: "t", board_id: rowB["board_id"] }])).status).toBe(503);
    expect(checkAfter([list, lacking]).filter((p) => p.problem.includes("合う成功の結果"))).not.toEqual([]);
    expect(checkAfter([list, renameWith([rowA, rowB])]).filter((p) => p.problem.includes("合う成功の結果"))).toEqual([]);
  });

  it("真偽値の判別値で切り替える更新も、生成の照らしがその判別値の枝の行ごとに合う成功の結果を求める", () => {
    const boards = doc("fixture_boards.list");
    const rowOf = (project: string) => listBody({ body: boards.byProject?.[project]?.[0] }).items[0] ?? {};
    const [rowA, rowB] = [rowOf(PROJECT_A), rowOf(PROJECT_B)];
    const flagFields = z.discriminatedUnion("notify", [
      z.strictObject({ notify: z.literal(true), title: z.string().min(1).max(200) }),
      z.strictObject({ notify: z.literal(false), title: z.string().min(1).max(200) }),
    ]);
    const changed = Object.fromEntries([rowA, rowB].map((r) => [String(r["board_id"]), { row: { ...r, title: "flagged" } }]));
    const list = boardListWith({ "fixture_boards.flag.~btrue": changed, "fixture_boards.flag.~bfalse": changed });
    const flagWith = (rows: readonly Record<string, unknown>[]) =>
      defineOperation({
        name: "fixture_boards.flag",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        fields: flagFields,
        item: itemWith(flagFields, { board_id: z.string(), project_id: z.string() }),
        sameTarget: "item",
        result: okItem(z.strictObject({ board_id: z.string(), project_id: z.string() })),
        after: [{ read: "fixture_boards.list", target: "item.project_id", discriminator: "notify" }],
        examples: { normal: rows.map((r) => ({ ok: true, item: { board_id: String(r["board_id"]), project_id: String(r["project_id"]) } })), edge: [] },
        owner: "#28",
      });
    const lackingOf = (rows: readonly Record<string, unknown>[]) => checkAfter([list, flagWith(rows)]).filter((p) => p.problem.includes("合う成功の結果"));
    // B の行に合う成功の結果が無いと、どちらの判別値の枝でも B の行の更新がいつも 503 になる
    expect(lackingOf([rowA])).toHaveLength(2);
    expect(lackingOf([rowA, rowB])).toEqual([]);
  });

  it("行を作る書き込みは、成功の見本が AFTER_ROWS より多くても AFTER_ROWS 件目の次で要求全体の 503", () => {
    const create = doc("fixture_comments.create");
    const extra = { ok: true, item: { comment_id: `ntc_${UUID_V7}`, thread_id: THREAD_ID } };
    const more = { ...create, normal: [...create.normal, extra] };
    const item = { body: "a", thread_id: THREAD_ID, idempotency_key: KEY };
    const made = Array.from({ length: AFTER_ROWS }, (_, i): AfterEntry => ({ write: "fixture_comments.create", kind: "create", nth: i + 1, resultId: CREATED_COMMENT_IDS[i] ?? "" }));
    const after = logOf({ [`fixture_comments.list ${THREAD_ID}`]: made });
    expect(pickDummy(more, FIXTURE_COMMENT_CREATE, item, pickOf({ after })).status).toBe(503);
  });

  it("一覧の行自身の ID は操作の定義の rowId で決め、項目の並びによらず変えた行を替える", () => {
    const list = doc("fixture_comments.list");
    const reorder = (r: unknown) => {
      const { thread_id, ...rest } = r as Record<string, unknown>;
      return { thread_id, ...rest };
    };
    const normal = list.normal.map((page) => ({ ...(page as object), items: listBody({ body: page }).items.map(reorder) }));
    const reordered = { ...list, normal };
    const entries: AfterEntry[] = [{ write: "fixture_comments.withdraw", kind: "modify", rowId: NORMAL_COMMENT_IDS[1] }];
    const body = listBody(pickDummy(reordered, FIXTURE_COMMENT_LIST, listItem, pickOf({ after: logOf({ [`fixture_comments.list ${THREAD_ID}`]: entries }) })));
    expect(body.items.map((r) => r["comment_id"])).toEqual([NORMAL_COMMENT_IDS[0], NORMAL_COMMENT_IDS[1], expect.any(String)]);
    expect(body.items.map((r) => r["withdrawn_at"] !== null)).toEqual([false, true, false]);
  });

  it("書き込みは k 件目に k 件目の成功の結果を返し、見本の上限を超えると要求全体の 503", () => {
    const create = doc("fixture_comments.create");
    const item = { body: "a", thread_id: THREAD_ID, idempotency_key: KEY };
    const made = (n: number): AfterEntry[] =>
      Array.from({ length: n }, (_, i) => ({ write: "fixture_comments.create", kind: "create", nth: i + 1, resultId: CREATED_COMMENT_IDS[i] ?? "" }));
    const pickAt = (n: number) => pickOf({ after: logOf({ [`fixture_comments.list ${THREAD_ID}`]: made(n) }) });
    expect(pickDummy(create, FIXTURE_COMMENT_CREATE, item, pickAt(0)).body).toEqual(create.normal[0]);
    expect(pickDummy(create, FIXTURE_COMMENT_CREATE, item, pickAt(2)).body).toEqual(create.normal[2]);
    expect(pickDummy(create, FIXTURE_COMMENT_CREATE, item, pickAt(CREATED_COMMENT_IDS.length)).status).toBe(503);
  });

  it("結果の ID を反映先に使う行を作る書き込みも、作った件数に応じて次の成功の結果を返し、上限を超えると 503", () => {
    const created = defineOperation({ ...FIXTURE_COMMENT_CREATE, name: "fixture_comments.post", after: [{ read: "fixture_comments.list", target: "result.item.comment_id" }] });
    const post = { ...doc("fixture_comments.create"), operation: "fixture_comments.post" };
    const item = { body: "a", thread_id: THREAD_ID, idempotency_key: KEY };
    // 作った行の ID（成功の結果の comment_id）の組ごとの記録
    const pickAt = (n: number) =>
      pickOf({
        after: (op, id) => {
          const nth = CREATED_COMMENT_IDS.indexOf(id);
          return op === "fixture_comments.list" && nth >= 0 && nth < n ? [{ write: "fixture_comments.post", kind: "create", nth: nth + 1, resultId: id }] : [];
        },
      });
    expect(pickDummy(post, created, item, pickAt(0)).body).toEqual(post.normal[0]);
    expect(pickDummy(post, created, item, pickAt(2)).body).toEqual(post.normal[2]);
    expect(pickDummy(post, created, item, pickAt(CREATED_COMMENT_IDS.length)).status).toBe(503);
  });

  it("既にある行を変える書き込みが、変えた後の見本の無い行を指すと成功を返さずに要求全体の 503", async () => {
    const withdraw = SCREEN_FIXTURE_OPERATIONS.find((o) => o.name === "fixture_comments.withdraw");
    if (withdraw === undefined) throw new Error("取り下げの操作が無い");
    // 変える行の ID の項目は一覧の定義の rowId で決まるため、一覧の定義を含む操作の表を渡す
    const transport = createDummyTransport(docs, () => pickOf(), SCREEN_FIXTURE_OPERATIONS);
    const known = { comment_id: NORMAL_COMMENT_IDS[0], thread_id: THREAD_ID };
    expect(await transport(withdraw, [known])).toMatchObject({ status: 200 });
    const unknown = { comment_id: `ntc_${UUID_V7}`, thread_id: THREAD_ID };
    expect(await transport(withdraw, [known, unknown])).toEqual({ status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } });
  });

  it("1 件の読み出しの並びの見本へ反映する書き込みが、見本に無い対象の ID を指すと成功を返さずに要求全体の 503", async () => {
    const transport = createDummyTransport(docs, () => pickOf());
    expect(await transport(FIXTURE_REVIEW_ANSWER, [answerItem("approved")])).toMatchObject({ status: 200 });
    const unknown = { ...answerItem("approved"), review_id: `apr_${UUID_V7}` };
    expect(await transport(FIXTURE_REVIEW_ANSWER, [unknown])).toEqual({ status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } });
  });

  it("結果の ID ごとに記録する 1 件の読み出しは、組の中の何件目でなく成功の結果の ID で作った見本を引く", () => {
    const ids = Array.from({ length: CREATED_COMMENT_IDS.length }, (_, i) => `apr_01935b4e-7c2a-7d10-8f3e-${(90 + i).toString(16).padStart(12, "0")}`);
    const resultOf = (id: string) => ({ ok: true, item: { review_id: id, state: "waiting" } });
    const get = defineOperation({ ...FIXTURE_REVIEW_GET, examples: { ...FIXTURE_REVIEW_GET.examples, after: { ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.create": ids.map(resultOf) } } });
    const create = defineOperation({
      name: "fixture_reviews.create",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ title: z.string() }),
      sameTarget: "item",
      result: okItem(z.strictObject({ review_id: z.string(), state: z.enum(["waiting"]) })),
      after: [{ read: "fixture_reviews.get", target: "result.item.review_id" }],
      examples: { normal: ids.map(resultOf), edge: [] },
      owner: "#28",
    });
    const getDoc = buildDummy(get) as DummyDoc;
    for (const id of ids.slice(0, 3)) {
      // 結果の ID の組は毎回初めての組なので、組の中の何件目はいつも 1
      const after = logOf({ [`fixture_reviews.get ${id}`]: [{ write: "fixture_reviews.create", kind: "create", nth: 1, resultId: id }] });
      expect(pickDummy(getDoc, get, { review_id: id }, pickOf({ after }), { ops: [get, create] }).body, id).toEqual(resultOf(id));
    }
  });

  it("作った見本は checkAfter が照らす ID の項目で引き、先に並んだ見本のほかの項目が結果の ID と同じでもその見本を返さない", () => {
    const ids = Array.from({ length: CREATED_COMMENT_IDS.length + 1 }, (_, i) => `apr_01935b4e-7c2a-7d10-8f3e-${(100 + i).toString(16).padStart(12, "0")}`);
    // k 件目の見本は、参照先の ID に k+1 件目の結果の ID を持つ
    const resultOf = (k: number) => ({ ok: true, item: { review_id: ids[k] ?? "", parent_id: ids[k + 1] ?? "" } });
    const shape = okItem(z.strictObject({ review_id: z.string(), parent_id: z.string() }));
    const samples = CREATED_COMMENT_IDS.map((_, k) => resultOf(k));
    const get = defineOperation({
      name: "fixture_reviews.get",
      features: ["F1"],
      access: "read",
      delegationKind: "read",
      item: z.strictObject({ review_id: z.string() }),
      result: shape,
      examples: { normal: [resultOf(0)], edge: [], after: { "fixture_reviews.create": samples } },
      owner: "#28",
    });
    const create = defineOperation({
      name: "fixture_reviews.create",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ title: z.string() }),
      sameTarget: "item",
      result: shape,
      after: [{ read: "fixture_reviews.get", target: "result.item.review_id" }],
      examples: { normal: samples, edge: [] },
      owner: "#28",
    });
    const getDoc = buildDummy(get) as DummyDoc;
    const id = ids[1] ?? "";
    const after = logOf({ [`fixture_reviews.get ${id}`]: [{ write: "fixture_reviews.create", kind: "create", nth: 1, resultId: id }] });
    expect(pickDummy(getDoc, get, { review_id: id }, pickOf({ after }), { ops: [get, create] }).body).toEqual(resultOf(1));
    // 一覧は行の ID で引く。本文に別の作った行の ID を置いた見本があっても、その行を返さない
    const list = doc("fixture_comments.list");
    const created = list.after["fixture_comments.create"] as Array<Record<string, unknown>>;
    const decoy = { ...list, after: { ...list.after, "fixture_comments.create": created.map((r, k) => (k === 0 ? { ...r, body: CREATED_COMMENT_IDS[1] } : r)) } };
    const entries: AfterEntry[] = [{ write: "fixture_comments.create", kind: "create", nth: 1, resultId: CREATED_COMMENT_IDS[1] ?? "" }];
    const body = listBody(pickDummy(decoy, FIXTURE_COMMENT_LIST, listItem, pickOf({ after: logOf({ [`fixture_comments.list ${THREAD_ID}`]: entries }) })));
    expect(body.items.at(-1)).toEqual(created[1]);
  });

  it("異なる会話への作成を同じ要求で送ると、作った件数を会話ごとに数え、前の会話への作成を後の会話の位置に足さない", async () => {
    const create = doc("fixture_comments.create");
    const OTHER_THREAD = "spr_01935b4e-7c2a-7d10-8f3e-0000000000cc";
    const KEY_2 = "01935b4e-7c2a-7d10-8f3e-0000000000bb";
    // 後の会話には、見本の上限の 1 つ手前まで作った記録がある
    const n = CREATED_COMMENT_IDS.length - 1;
    const made = Array.from({ length: n }, (_, i): AfterEntry => ({ write: "fixture_comments.create", kind: "create", nth: i + 1, resultId: CREATED_COMMENT_IDS[i] ?? "" }));
    const after = logOf({ [`fixture_comments.list ${OTHER_THREAD}`]: made });
    const transport = createDummyTransport(docs, () => pickOf({ after }), SCREEN_FIXTURE_OPERATIONS);
    const items = [
      { body: "a", thread_id: THREAD_ID, idempotency_key: KEY },
      { body: "b", thread_id: OTHER_THREAD, idempotency_key: KEY_2 },
    ];
    expect(await transport(FIXTURE_COMMENT_CREATE, items)).toEqual({ status: 200, body: [create.normal[0], create.normal[n]] });
    // 同じ会話への 2 件は、要求の中で位置を進める（冪等の鍵だけが違うアイテムは同じ内容とみなされるため、本文も変える）
    const same = [items[0], { ...items[0], body: "a2", idempotency_key: KEY_2 }];
    expect(await transport(FIXTURE_COMMENT_CREATE, same)).toEqual({ status: 200, body: [create.normal[0], create.normal[1]] });
  });

  it("冪等の再送と新規の作成を同じ要求で送ると、新規の作成だけで成功の結果の位置を進める", async () => {
    const create = doc("fixture_comments.create");
    const KEY_2 = "01935b4e-7c2a-7d10-8f3e-0000000000bb";
    // 作った記録は 1 件（KEY の 1 回目）
    const after = logOf({
      [`fixture_comments.list ${THREAD_ID}`]: [{ write: "fixture_comments.create", kind: "create", nth: 1, resultId: CREATED_COMMENT_IDS[0] ?? "" }],
    });
    const items = [
      { body: "a", thread_id: THREAD_ID, idempotency_key: KEY },
      { body: "b", thread_id: THREAD_ID, idempotency_key: KEY_2 },
    ];
    const fingerprint = await itemFingerprintOf(items[0]);
    const replay = (_op: string, key: string) => (key === KEY ? { fingerprint, result: create.normal[0] } : null);
    const transport = createDummyTransport(docs, () => pickOf({ after, replay }));
    expect(await transport(FIXTURE_COMMENT_CREATE, items)).toEqual({ status: 200, body: [create.normal[0], create.normal[1]] });
  });

  it("同じ要求に同じ冪等の鍵と同じ中身のアイテムが 2 件あると、API と同じく要求全体の 400 duplicate_item にし、中身が違えば後のアイテムを 422", async () => {
    const create = doc("fixture_comments.create");
    const KEY_2 = "01935b4e-7c2a-7d10-8f3e-0000000000bb";
    const transport = createDummyTransport(docs, () => pickOf(), SCREEN_FIXTURE_OPERATIONS);
    const first = { body: "a", thread_id: THREAD_ID, idempotency_key: KEY };
    // 鍵の順が違っても同じ中身とみなす
    const again = { idempotency_key: KEY, thread_id: THREAD_ID, body: "a" };
    const next = { body: "b", thread_id: THREAD_ID, idempotency_key: KEY_2 };
    const duplicate = { status: 400, body: { type: "about:blank", status: 400, reason: "duplicate_item" } };
    expect(await transport(FIXTURE_COMMENT_CREATE, [first, again, next])).toEqual(duplicate);
    // 前の要求で確定した鍵の再送でも、重なりの検査が先に効く
    const fingerprint = await itemFingerprintOf(first);
    const replaying = createDummyTransport(docs, () => pickOf({ replay: (_op, key) => (key === KEY ? { fingerprint, result: create.normal[0] } : null) }), SCREEN_FIXTURE_OPERATIONS);
    expect(await replaying(FIXTURE_COMMENT_CREATE, [first, again])).toEqual(duplicate);
    // 任意の項目の省略と undefined の指定は、API と同じく同じ中身とみなす
    expect(await transport(FIXTURE_COMMENT_CREATE, [first, { ...first, extra: undefined }])).toEqual(duplicate);
    const changed = { ...first, body: "c" };
    expect(await transport(FIXTURE_COMMENT_CREATE, [first, changed])).toEqual({
      status: 200,
      body: [create.normal[0], { ok: false, status: 422, reason: "idempotency_key_reused" }],
    });
  });

  it("本物の logins.delete で idp と subject が同じ 2 アイテムは、bound_auth_time と冪等キーが違っても HTTP と同じ 400 duplicate_item（#111 の受け入れ条件 4）", async () => {
    const logins = OPERATIONS.find((o) => o.name === "logins.delete");
    if (logins === undefined) throw new Error("logins.delete が操作の表に無い");
    const transport = createDummyTransport({ "logins.delete": buildDummy(logins) }, () => pickOf(), [logins]);
    const login = { idp: "google", subject: "acme-subject-1" };
    const items = [
      { ...login, bound_auth_time: "2026-11-21T03:00:00.000Z", idempotency_key: "01935b4e-7c2a-7d10-8f3e-0000000000a1" },
      { ...login, bound_auth_time: "2026-11-21T03:01:00.000Z", idempotency_key: "01935b4e-7c2a-7d10-8f3e-0000000000a2" },
    ];
    expect(await transport(logins, items)).toEqual({ status: 400, body: { type: "about:blank", status: 400, reason: "duplicate_item" } });
    // subject が違えば本文の検査を通り、アイテムごとの応答へ進む
    const passed = await transport(logins, [items[0], { ...items[1], subject: "acme-subject-2" }]);
    expect(passed.status).toBe(200);
  });

  it("全部か無かの操作は、同じ鍵で中身の違うアイテムがあれば今回の書き込みをすべて確定せず、前の要求で確定した再送の結果は残す", async () => {
    const create = doc("fixture_comments.create");
    const KEY_2 = "01935b4e-7c2a-7d10-8f3e-0000000000bb";
    const whole = defineOperation({ ...FIXTURE_COMMENT_CREATE, allOrNothing: { maxItems: 10 } });
    const ops = SCREEN_FIXTURE_OPERATIONS.map((o) => (o.name === whole.name ? whole : o));
    const reused = { ok: false, status: 422, reason: "idempotency_key_reused" };
    const notApplied = { ok: false, status: 409, reason: "not_applied" };
    const first = { body: "a", thread_id: THREAD_ID, idempotency_key: KEY };
    const transport = createDummyTransport(docs, () => pickOf(), ops);
    expect(await transport(whole, [first, { ...first, body: "b" }])).toEqual({ status: 200, body: [notApplied, reused] });
    // KEY は前の要求で確定済み。その再送の結果はそのまま返し、今回の新しいアイテムだけを確定しない
    const fingerprint = await itemFingerprintOf(first);
    const replay = (_op: string, key: string) => (key === KEY ? { fingerprint, result: create.normal[0] } : null);
    const replaying = createDummyTransport(docs, () => pickOf({ replay }), ops);
    const fresh = { body: "b", thread_id: THREAD_ID, idempotency_key: KEY_2 };
    expect(await replaying(whole, [first, fresh, { ...fresh, body: "c" }])).toEqual({ status: 200, body: [create.normal[0], notApplied, reused] });
    // 確定済みの鍵で中身を変えたアイテムは、API と同じく再送でなく 422 にし、同じ要求の新しいアイテムも確定しない
    expect(await replaying(whole, [{ ...first, body: "z" }, fresh])).toEqual({ status: 200, body: [reused, notApplied] });
    // 失敗が無ければ、すべて確定する
    expect(await replaying(whole, [first, fresh])).toEqual({ status: 200, body: [create.normal[0], create.normal[0]] });
  });

  it("既にある行を変える書き込みは作った件数に数えず、同じ会話の変えた後の見本のある行を成功の見本の件数より多く 1 つの要求で変えられる", async () => {
    const withdraw = SCREEN_FIXTURE_OPERATIONS.find((o) => o.name === "fixture_comments.withdraw");
    if (withdraw === undefined) throw new Error("取り下げの操作が無い");
    const results = doc("fixture_comments.withdraw").normal;
    const rows = [...NORMAL_COMMENT_IDS, ...CREATED_COMMENT_IDS].slice(0, results.length + 1);
    expect(rows.length).toBeGreaterThan(results.length);
    const transport = createDummyTransport(docs, () => pickOf(), SCREEN_FIXTURE_OPERATIONS);
    const res = await transport(
      withdraw,
      rows.map((id) => ({ comment_id: id, thread_id: THREAD_ID })),
    );
    expect(res).toEqual({ status: 200, body: rows.map((_, i) => results[i % results.length]) });
  });

  it("対象の ID をアイテムから取る 1 件の読み出しへの書き込みは、入力で ID を指定した作成でも対象を変える側に数え、読み直すと対象の ID の見本を返す", async () => {
    const OTHER_REVIEW = "apr_01935b4e-7c2a-7d10-8f3e-0000000000dd";
    const openedOf = (id: string) => ({ ok: true, item: { review_id: id, state: "waiting" } });
    const get = defineOperation({
      ...FIXTURE_REVIEW_GET,
      examples: { ...FIXTURE_REVIEW_GET.examples, after: { ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.open": [openedOf(REVIEW_ID), openedOf(OTHER_REVIEW)] } },
    });
    const open = defineOperation({
      name: "fixture_reviews.open",
      features: ["F1"],
      access: "write",
      delegationKind: "run",
      item: z.strictObject({ review_id: z.string(), title: z.string() }),
      sameTarget: "item",
      result: okItem(z.strictObject({ review_id: z.string(), state: z.enum(["waiting"]) })),
      after: [{ read: "fixture_reviews.get", target: "item.review_id" }],
      owner: "#28",
    });
    const ops = [get, open];
    const getDoc = buildDummy(get) as DummyDoc;
    const openDoc = buildDummy(open) as DummyDoc;
    // 記録が作る書き込みでも変える書き込みでも、作った件数に数えず、読み直すと対象の ID の書いた後の見本を返す
    for (const id of [REVIEW_ID, OTHER_REVIEW]) {
      for (const entry of [
        { write: "fixture_reviews.open", kind: "create", nth: 1, resultId: id },
        { write: "fixture_reviews.open", kind: "modify", rowId: id },
      ] as AfterEntry[]) {
        const after = logOf({ [`fixture_reviews.get ${id}`]: [entry] });
        expect(pickDummy(getDoc, get, { review_id: id }, pickOf({ after }), { ops }).body, `${id} ${entry.kind}`).toEqual(openedOf(id));
      }
    }
    const transport = createDummyTransport({ "fixture_reviews.get": getDoc, "fixture_reviews.open": openDoc }, () => pickOf(), ops);
    const items = Array.from({ length: openDoc.normal.length + 1 }, (_, i) => ({ review_id: REVIEW_ID, title: `t${i}` }));
    expect(await transport(open, items)).toEqual({ status: 200, body: items.map((_, i) => openDoc.normal[i % openDoc.normal.length]) });
  });

  it("行の ID を鍵にした 1 件の読み出しの見本へ成功の結果の ID で反映する書き込みは、結果の ID の見本があれば成功し、無ければ 503", async () => {
    const OTHER_REVIEW = "apr_01935b4e-7c2a-7d10-8f3e-0000000000ee";
    const closed = { ok: true, item: { review_id: REVIEW_ID, state: "rejected" } };
    const get = defineOperation({
      ...FIXTURE_REVIEW_GET,
      examples: { ...FIXTURE_REVIEW_GET.examples, after: { ...FIXTURE_REVIEW_GET.examples?.after, "fixture_reviews.close": { [REVIEW_ID]: { row: closed } } } },
    });
    const closeWith = (id: string) =>
      defineOperation({
        name: "fixture_reviews.close",
        features: ["F1"],
        access: "write",
        delegationKind: "run",
        item: z.strictObject({ title: z.string() }),
        sameTarget: "item",
        result: okItem(z.strictObject({ review_id: z.string() })),
        after: [{ read: "fixture_reviews.get", target: "result.item.review_id" }],
        examples: { normal: [{ ok: true, item: { review_id: id } }], edge: [] },
        owner: "#28",
      });
    const getDoc = buildDummy(get) as DummyDoc;
    for (const [id, expected] of [
      [REVIEW_ID, { status: 200, body: [{ ok: true, item: { review_id: REVIEW_ID } }] }],
      [OTHER_REVIEW, { status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } }],
    ] as const) {
      const close = closeWith(id);
      const transport = createDummyTransport({ "fixture_reviews.get": getDoc, "fixture_reviews.close": buildDummy(close) as DummyDoc }, () => pickOf(), [get, close]);
      expect(await transport(close, [{ title: "t" }]), id).toEqual(expected);
    }
  });

  it("既にある行を変える書き込みは、操作の定義が示す行の ID だけで変えた後の見本を探し、アイテムのほかの文字列の値は使わない", async () => {
    const withdraw = SCREEN_FIXTURE_OPERATIONS.find((o) => o.name === "fixture_comments.withdraw");
    if (withdraw === undefined) throw new Error("取り下げの操作が無い");
    const transport = createDummyTransport(docs, () => pickOf());
    // 取り下げの理由に、見本のある別の行の ID を置く。変える行（comment_id）の見本は無い
    const other = { comment_id: `ntc_${UUID_V7}`, thread_id: THREAD_ID, reason: NORMAL_COMMENT_IDS[0] };
    expect(await transport(withdraw, [other])).toEqual({ status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } });
  });

  it("同じ冪等の鍵の 2 回目は 1 回目の成功の結果を返し、1 回だけ返す値を null にする", async () => {
    const onceOp = defineOperation({ ...FIXTURE_REVIEW_ANSWER, onceOnly: ["item.version"], result: okItem(z.strictObject({ review_id: z.string(), version: z.int().nullable() })) });
    const first = { ok: true, item: { review_id: REVIEW_ID, version: 7 } };
    const saved = await itemFingerprintOf(answerItem("approved"));
    const replay = (_op: string, key: string) => (key === KEY ? { fingerprint: saved, result: first } : null);
    const replayed = pickDummy(doc("fixture_reviews.answer"), onceOp, answerItem("approved"), pickOf({ replay, failure: "fixture_locked" }), { fingerprint: saved });
    expect(replayed).toEqual({ status: 200, body: { ok: true, item: { review_id: REVIEW_ID, version: null } } });
    // 同じ鍵で中身の違うアイテムは、確定した結果を返さずに 422
    const changed = pickDummy(doc("fixture_reviews.answer"), onceOp, answerItem("rejected"), pickOf({ replay }), { fingerprint: await itemFingerprintOf(answerItem("rejected")) });
    expect(changed).toEqual({ status: 200, body: { ok: false, status: 422, reason: "idempotency_key_reused" } });
    // 記録があるのに指紋を渡さなければ、照らさずに成功を返すことはせず投げる
    expect(() => pickDummy(doc("fixture_reviews.answer"), onceOp, answerItem("approved"), pickOf({ replay }))).toThrow(TypeError);
    expect(first.item.version).toBe(7);
  });

  it("再送の記録はアイテムを持たず、指紋と 1 回だけ返す値を消した結果だけを持ち、秘密を含む操作も同じ形の記録で確定した結果を返す", async () => {
    const onceOp = defineOperation({ ...FIXTURE_REVIEW_ANSWER, onceOnly: ["item.version"], result: okItem(z.strictObject({ review_id: z.string(), version: z.int().nullable() })) });
    const record = await dummyReplayOf(onceOp, answerItem("approved"), { ok: true, item: { review_id: REVIEW_ID, version: 7 } });
    // 操作によらず呼び手が暗号化して残すため、保存の扱いを分ける印を持たない
    expect(record).toEqual({ fingerprint: await itemFingerprintOf(answerItem("approved")), result: { ok: true, item: { review_id: REVIEW_ID, version: null } } });
    expect(JSON.stringify(record)).not.toContain(KEY);
    // キーの順によらず同じ指紋
    const { answer, ...rest } = answerItem("approved");
    expect(await itemFingerprintOf({ ...rest, answer })).toBe(await itemFingerprintOf(answerItem("approved")));
    // 秘密を含む操作も同じ形で確定した結果を記録し、同じ鍵の送り直しに返せる
    const secret = defineOperation({ ...FIXTURE_REVIEW_ANSWER, secretInput: true });
    const secretRecord = await dummyReplayOf(secret, answerItem("approved"), { ok: true, item: { review_id: REVIEW_ID, version: 7 } });
    expect(Object.keys(secretRecord).sort()).toEqual(["fingerprint", "result"]);
    const again = pickDummy(doc("fixture_reviews.answer"), secret, answerItem("approved"), pickOf({ replay: () => secretRecord }), { fingerprint: await itemFingerprintOf(answerItem("approved")) });
    expect(again).toEqual({ status: 200, body: { ok: true, item: { review_id: REVIEW_ID, version: 7 } } });
    for (const name of ["notification_targets.create", "logins.create"]) expect(OPERATIONS.find((o) => o.name === name)?.secretInput).toBe(true);
  });

  it("アイテムの指紋は、鍵の順を除いた JSON を UTF-8 にした SHA-256 で、日本語を含むアイテムも標準の SHA-256 と同じ値になる", async () => {
    const item = { body: "日本語の本文🍣", idempotency_key: KEY };
    const expected = createHash("sha256").update(canonicalJson(item), "utf8").digest("hex");
    expect(await itemFingerprintOf(item)).toBe(expected);
    expect(await itemFingerprintOf({ idempotency_key: KEY, body: "日本語の本文🍣" })).toBe(expected);
  });

  it("冪等の鍵の確定した結果は操作ごとに照らし、別の操作が同じ鍵で確定した結果は返さず 422 にもしない", () => {
    const answer = doc("fixture_reviews.answer");
    const other = { ok: true, item: { review_id: REVIEW_ID, version: 9 } };
    // 別の操作（fixture_comments.create）だけが KEY で確定している
    const replay = (op: string, key: string) => (op === "fixture_comments.create" && key === KEY ? { fingerprint: "0".repeat(64), result: other } : null);
    const picked = pickDummy(answer, FIXTURE_REVIEW_ANSWER, answerItem("approved"), pickOf({ replay }));
    expect(picked).toEqual({ status: 200, body: answer.normal[0] });
  });

  it("failure は書き込みの failures にある理由だけを返し、読み出しと持たない理由には効かない", () => {
    const answer = doc("fixture_reviews.answer");
    expect(pickDummy(answer, FIXTURE_REVIEW_ANSWER, answerItem("approved"), pickOf({ failure: "fixture_locked" })).body).toEqual({ ok: false, status: 409, reason: "fixture_locked" });
    expect(pickDummy(answer, FIXTURE_REVIEW_ANSWER, answerItem("approved"), pickOf({ failure: "no_such_reason" })).body).toEqual(answer.normal[0]);
    const get = doc("fixture_reviews.get");
    expect(pickDummy(get, FIXTURE_REVIEW_GET, getItem, pickOf({ failure: "not_found" })).body).toEqual(get.normal[0]);
  });

  it("拒む見本の対象へのアイテムはその理由の失敗を返し、ほかの対象と failure の値には効かない", () => {
    const refusing = defineOperation({ ...FIXTURE_REVIEW_ANSWER, examples: { refusals: { [REVIEW_ID]: "fixture_locked" } } });
    const answer = buildDummy(refusing)!;
    expect(answer.refusals).toEqual({ [REVIEW_ID]: "fixture_locked" });
    expect(pickDummy(answer, refusing, answerItem("approved"), pickOf()).body).toEqual({ ok: false, status: 409, reason: "fixture_locked" });
    const other = { ...answerItem("approved"), review_id: "apr_00000000-0000-7000-8000-00000000a999" };
    expect(pickDummy(answer, refusing, other, pickOf()).body).toEqual(answer.normal[0]);
    // failure の値は拒む見本より先に効く
    expect(pickDummy(answer, refusing, answerItem("approved"), pickOf({ failure: "fixture_cap_reached" })).body).toEqual({
      ok: false,
      status: 403,
      reason: "fixture_cap_reached",
    });
    expect(doc("fixture_reviews.answer").refusals).toBeNull();
  });

  it("in_progress は同じ鍵の 2 回目から成功、in_progress_stuck は 409 のまま", () => {
    const answer = doc("fixture_reviews.answer");
    const inProgress = { ok: false, status: 409, reason: "in_progress" };
    for (const [failure, second] of [
      ["in_progress", answer.normal[0]],
      ["in_progress_stuck", inProgress],
    ] as const) {
      expect(pickDummy(answer, FIXTURE_REVIEW_ANSWER, answerItem("approved"), pickOf({ failure, attempt: () => 1 })).body, failure).toEqual(inProgress);
      expect(pickDummy(answer, FIXTURE_REVIEW_ANSWER, answerItem("approved"), pickOf({ failure, attempt: () => 2 })).body, failure).toEqual(second);
    }
  });

  it("送り手は要求の 1 つでも要求全体の誤りなら、その誤りを返す", async () => {
    const transport = createDummyTransport(docs, () => pickOf({ scenario: "error" }));
    expect(await transport(FIXTURE_REVIEW_GET, [getItem])).toMatchObject({ status: 503 });
    const ok = createDummyTransport(docs, () => pickOf());
    // 同じアイテムの重なりは要求全体の 400 のため、2 件目は別の対象を指す
    const normal = doc("fixture_reviews.get").normal;
    expect(await ok(FIXTURE_REVIEW_GET, [getItem, { review_id: `apr_${UUID_V7}` }])).toEqual({ status: 200, body: [0, 1].map((i) => normal[i % normal.length]) });
  });
});

describe("createDummyTransport: 全部か無かで確定済みのアイテムを含む送り直し（#151 の受け入れ条件 5）", () => {
  // 本物の projects.create の操作の定義と生成したダミーに、前の要求で確定したアイテムの再送の記録を持たせる。
  // ダミーはアイテム 1 つだけをハンドラーの拒否で落とせないため、今回失敗するアイテムは同じキーで中身の違うアイテム（422）にし、
  // API の側も同じ要求で同じ並びになることを packages/core/test/dispatch.test.ts の #151 のテストで縛る
  const create = OPERATIONS.find((o) => o.name === "projects.create");
  if (create === undefined) throw new Error("projects.create が操作の表に無い");
  const docs = Object.fromEntries(OPERATIONS.map((op) => [op.name, buildDummy(op)])) as Record<string, DummyDoc | null>;
  const normal = docs["projects.create"]?.normal ?? [];
  const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
  const KEY_A = "01935b4e-7c2a-7d10-8f3e-0000000000c1";
  const KEY_B = "01935b4e-7c2a-7d10-8f3e-0000000000c2";
  const KEY_C = "01935b4e-7c2a-7d10-8f3e-0000000000c3";
  const item = (label: string, key: string) => ({ team_id: TEAM, name: label, primary_repository: label, idempotency_key: key });
  const a = item("acme/a", KEY_A);
  const b = item("acme/b", KEY_B);
  const notApplied = { ok: false, status: 409, reason: "not_applied" };
  const reused = { ok: false, status: 422, reason: "idempotency_key_reused" };

  // A と B（直す前の中身）が前の要求で確定している
  async function replayingTransport() {
    const saved = new Map([
      [KEY_A, { fingerprint: await itemFingerprintOf(a), result: normal[0] }],
      [KEY_B, { fingerprint: await itemFingerprintOf(b), result: normal[1] }],
    ]);
    return createDummyTransport(docs, () => pickOf({ replay: (op, key) => (op === "projects.create" ? (saved.get(key) ?? null) : null) }));
  }

  it("確定済みの A・同じキーで中身の違う B・新しい C を送り直すと、A は確定した結果・B は 422 idempotency_key_reused・C は 409 not_applied（API と同じ並び）", async () => {
    const transport = await replayingTransport();
    expect(await transport(create, [a, item("acme/b-fixed", KEY_B), item("acme/c", KEY_C)])).toEqual({ status: 200, body: [normal[0], reused, notApplied] });
  });

  it("確定済みのアイテムが無い要求で 1 つのアイテムが失敗すると、失敗したアイテムはその理由、ほかは 409 not_applied（退行しない）", async () => {
    const transport = await replayingTransport();
    expect(await transport(create, [item("acme/c", KEY_C), item("acme/b-fixed", KEY_B)])).toEqual({ status: 200, body: [notApplied, reused] });
  });

  it("全部が確定済みのアイテムの送り直しは、各アイテムに確定した結果を返す（退行しない）", async () => {
    const transport = await replayingTransport();
    expect(await transport(create, [a, b])).toEqual({ status: 200, body: [normal[0], normal[1]] });
  });
});

describe("結果の照会（result_only）の再送の照合（#4 の受け入れ条件 35）", () => {
  const unlink = OPERATIONS.find((o) => o.name === "logins.delete")!;
  const KEY_UNLINK = "01935b4e-7c2a-7d10-8f3e-00000000f0a1";
  const item = { idp: "github", subject: "acme-github", bound_auth_time: "2026-01-02T03:04:05.000Z", idempotency_key: KEY_UNLINK };
  const done = { ok: true, item: { idp: "github", subject: "acme-github" } };
  const docs = { [unlink.name]: buildDummy(unlink) };

  it("指紋は result_only を値の有無によらず除く", async () => {
    const plain = await replayFingerprintOf(unlink, item);
    expect(plain).toBe(await itemFingerprintOf(item));
    expect(await replayFingerprintOf(unlink, { ...item, result_only: true })).toBe(plain);
    expect(await replayFingerprintOf(unlink, { ...item, result_only: undefined })).toBe(plain);
    // 項目の名前を持たない操作は何も除かない
    const other = OPERATIONS.find((o) => o.name === "users.get")!;
    expect(await replayFingerprintOf(other, { a: 1 })).toBe(await itemFingerprintOf({ a: 1 }));
  });

  it("再送の記録の指紋は、result_only の有無だけが違う要求で同じになる", async () => {
    const record = await dummyReplayOf(unlink, item, done);
    expect(record.fingerprint).toBe(await replayFingerprintOf(unlink, { ...item, result_only: true }));
  });

  it("記録があれば result_only: true の要求は 1 回目の結果を返し、422 idempotency_key_reused にならない", async () => {
    const record = await dummyReplayOf(unlink, item, done);
    const transport = createDummyTransport(docs, () => pickOf({ replay: (o, k) => (o === unlink.name && k === KEY_UNLINK ? record : null) }), OPERATIONS);
    expect(await transport(unlink, [{ ...item, result_only: true }])).toEqual({ status: 200, body: [done] });
    // 中身が違えば result_only があっても reused
    const changed = await transport(unlink, [{ ...item, subject: "other", result_only: true }]);
    expect(changed).toEqual({ status: 200, body: [{ ok: false, status: 422, reason: "idempotency_key_reused" }] });
  });

  it("記録が無く result_only: true なら、連携の解除を実行せずに 409 result_unknown を返す", async () => {
    const transport = createDummyTransport(docs, () => pickOf(), OPERATIONS);
    expect(await transport(unlink, [{ ...item, result_only: true }])).toEqual({ status: 200, body: [{ ok: false, status: 409, reason: "result_unknown" }] });
  });

  it("記録が無く result_only の無い要求は、これまでどおり解除の見本の結果を返す", async () => {
    const transport = createDummyTransport(docs, () => pickOf(), OPERATIONS);
    expect(await transport(unlink, [item])).toEqual({ status: 200, body: [done] });
  });
});
