import { createOperationClient, type DummyDoc } from "@nd-factory/contracts/client";
import { AFTER_ROWS } from "@nd-factory/contracts/operation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDummy } from "../../../packages/contracts/scripts/artifacts.ts";
import {
  CREATED_COMMENT_IDS,
  NORMAL_COMMENT_IDS,
  REVIEW_ID,
  SCREEN_FIXTURE_OPERATIONS,
  THREAD_ID,
} from "../../../packages/contracts/test/fixtures/screen-operations.ts";
import { boot } from "../src/app/boot.ts";
import {
  createAfterLog,
  createDummyApp,
  createDummyClock,
  createLoggedTransport,
  DUMMY_EPOCH,
  DUMMY_MARK,
  readDummyParams,
} from "../src/dummy/dummy-client.ts";
import { createKeySet } from "../src/offline/crypto.ts";

afterEach(() => vi.useRealTimers());

const urlOf = (query: string) => new URL(`https://app.example.com/${query}`);

// タブの sessionStorage の代わり。fail を真にすると setItem が容量の超過で投げる
function memoryStorage() {
  const values = new Map<string, string>();
  const box = {
    fail: false,
    values,
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (box.fail) throw new DOMException("満杯", "QuotaExceededError");
      values.set(k, v);
    },
    removeItem: (k: string) => void values.delete(k),
  };
  return box;
}

const app = (query: string, storage = memoryStorage()) => createDummyApp(urlOf(query), { sessionStorage: storage as unknown as Storage, document });

describe("readDummyParams", () => {
  it("知らない値と値の無いときは既定に倒す", () => {
    expect(readDummyParams(urlOf("?scenario=bogus&connection=bogus&role=admin&failure="))).toEqual({
      scenario: "normal",
      connection: "online",
      role: "owner",
      failure: null,
    });
  });

  it("scenario・connection・role・failure を読む", () => {
    expect(readDummyParams(urlOf("?scenario=slow&connection=pending&role=member&failure=in_progress_stuck"))).toEqual({
      scenario: "slow",
      connection: "pending",
      role: "member",
      failure: "in_progress_stuck",
    });
    expect(readDummyParams(urlOf("?connection=online")).connection).toBe("online");
  });
});

describe("createDummyClock", () => {
  it("作り物の基準の時刻に、sessionStorage の進めた量を足す", () => {
    const storage = memoryStorage();
    const clock = createDummyClock(storage);
    expect(clock.iso()).toBe(DUMMY_EPOCH);
    storage.setItem("nd.dummy.clockOffsetMs", String(90_000));
    expect(clock.epochMs()).toBe(Date.parse(DUMMY_EPOCH) + 90_000);
    storage.setItem("nd.dummy.clockOffsetMs", "壊れた値");
    expect(clock.iso()).toBe(DUMMY_EPOCH);
  });
});

describe("createDummyApp", () => {
  it.each([
    ["normal", "rows"],
    ["empty", "empty"],
    ["error", "error"],
    ["notFound", "notFound"],
  ])("仮の画面は scenario=%s で %s", async (scenario, kind) => {
    expect((await app(`?scenario=${scenario}`).placeholder()).kind).toBe(kind);
  });

  it.each([
    ["online", true, false],
    ["offline", false, false],
    ["pending", true, true],
  ])("connection=%s", (connection, online, seedPending) => {
    const dummy = app(`?connection=${connection}`);
    expect(dummy.connectivity.online()).toBe(online);
    expect(dummy.seedPending).toBe(seedPending);
  });

  it("scenario=error は failure を付けても failures を選ばず、要求全体の 503 を返す", async () => {
    const reply = await app("?scenario=error&failure=not_found").frameSend({ name: "waiting_counts.get", items: [{}] });
    expect(reply).toMatchObject({ kind: "response", status: 503, result: { ok: false, status: 503, reason: "unavailable" } });
  });

  it("応答の Date はダミーの時計の時刻", async () => {
    const storage = memoryStorage();
    storage.setItem("nd.dummy.clockOffsetMs", "60000");
    const reply = await app("", storage).frameSend({ name: "waiting_counts.get", items: [{}] });
    expect(reply).toMatchObject({ kind: "response", status: 200, date: new Date(Date.parse(DUMMY_EPOCH) + 60_000).toUTCString() });
  });

  it("scenario=slow は 2,000 ミリ秒待ってから normal を返す", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    void app("?scenario=slow").frameSend({ name: "waiting_counts.get", items: [{}] }).then(done);
    await vi.advanceTimersByTimeAsync(1999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ kind: "response", status: 200 }));
  });

  it("connection=offline では送らずに通信の失敗を返す", async () => {
    expect(await app("?connection=offline").frameSend({ name: "waiting_counts.get", items: [{}] })).toMatchObject({ kind: "network" });
  });

  it("目印を document へ書き、サインインの無いまま ready まで起動できる", async () => {
    const dummy = app("");
    expect(document.documentElement.dataset["nd"]).toBe(DUMMY_MARK);
    const state = await boot({
      fetch: dummy.fetch,
      createAuth: dummy.createAuth,
      location: { href: "https://app.example.com/", reload: () => {} },
      history: { replaceState: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    });
    expect(state).toMatchObject({ kind: "ready", self: { kind: "ok" } });
  });
});

// 書いた後の記録。生成と同じ buildDummy で作った作り物の操作のダミーを通して確かめる
const OPS = SCREEN_FIXTURE_OPERATIONS;
const DOCS: Record<string, DummyDoc | null> = Object.fromEntries(OPS.map((op) => [op.name, buildDummy(op)]));
const KEY = (await createKeySet()).key;
const uuid = (n: number) => `01935b4e-7c2a-7d10-8f3e-${(0x900 + n).toString(16).padStart(12, "0")}`;

async function tab(query = "", storage = memoryStorage(), key: CryptoKey = KEY) {
  const params = readDummyParams(urlOf(query));
  const log = await createAfterLog(storage, params, key);
  const client = createOperationClient(createLoggedTransport(params, async () => log, DOCS, OPS), OPS);
  return { client, storage };
}

type Client = Awaited<ReturnType<typeof tab>>["client"];

const answer = (client: Client, answerValue: "approved" | "request_changes", n = 1) =>
  client.call("fixture_reviews.answer", [
    answerValue === "approved"
      ? { answer: "approved", review_id: REVIEW_ID, version: 1, idempotency_key: uuid(n) }
      : { answer: "request_changes", reason: "作り物の理由", review_id: REVIEW_ID, version: 1, idempotency_key: uuid(n) },
  ]);
const review = async (client: Client) => {
  const res = await client.call("fixture_reviews.get", [{ review_id: REVIEW_ID }]);
  return res.ok && res.results[0]?.ok ? res.results[0].item.state : res;
};
const post = (client: Client, n: number, body = `作り物の投稿 ${n}`) =>
  client.call("fixture_comments.create", [{ body, thread_id: THREAD_ID, idempotency_key: uuid(n) }]);
const comments = async (client: Client) => {
  const res = await client.call("fixture_comments.list", [{ thread_id: THREAD_ID, cursor: null }]);
  if (!res.ok || !res.results[0]?.ok) throw new Error("一覧を読めない");
  return res.results[0].items;
};

describe("createAfterLog", () => {
  it("承認の答えごとに書いた後の見本を選び、再読み込みの後も残る", async () => {
    const storage = memoryStorage();
    const first = await tab("", storage);
    expect(await review(first.client)).toBe("waiting");
    expect((await answer(first.client, "request_changes")).ok).toBe(true);
    expect(await review(first.client)).toBe("request_changes");
    expect(await review((await tab("", storage)).client)).toBe("request_changes");
    const other = await tab();
    await answer(other.client, "approved");
    expect(await review(other.client)).toBe("approved");
  });

  it("同じ冪等キーの 2 回目は 1 回目の成功の結果を返し、読み直しの件数が増えない", async () => {
    const { client } = await tab();
    const once = await post(client, 1);
    expect(await post(client, 1)).toEqual(once);
    expect(await comments(client)).toHaveLength(NORMAL_COMMENT_IDS.length + 1);
  });

  it("同じ会話へ 2 件送ると 2 件が順に残り、選んだ 1 件だけを取り下げ、再読み込みの後も両方が出る", async () => {
    const storage = memoryStorage();
    const { client } = await tab("", storage);
    await post(client, 1);
    await post(client, 2);
    const [, second] = (await comments(client)).slice(NORMAL_COMMENT_IDS.length);
    expect((await comments(client)).map((c) => c.comment_id)).toEqual([...NORMAL_COMMENT_IDS, ...CREATED_COMMENT_IDS.slice(0, 2)]);
    const withdrawn = await client.call("fixture_comments.withdraw", [{ comment_id: second!.comment_id, thread_id: THREAD_ID }]);
    expect(withdrawn.ok).toBe(true);
    const rows = await comments((await tab("", storage)).client);
    expect(rows).toHaveLength(NORMAL_COMMENT_IDS.length + 3);
    expect(rows.find((r) => r.comment_id === second!.comment_id)?.withdrawn_at).not.toBeNull();
    expect(rows.find((r) => r.comment_id === CREATED_COMMENT_IDS[0])?.withdrawn_at).toBeNull();
    expect(rows.at(-1)?.withdraws).toBe(second!.comment_id);
  });

  it("AFTER_ROWS を超えた投稿は 503 で成功を返さず、その後の取り下げも読み直しに出る", async () => {
    const { client } = await tab();
    for (let n = 1; n <= AFTER_ROWS; n += 1) expect((await post(client, n)).ok).toBe(true);
    expect(await post(client, AFTER_ROWS + 1)).toEqual({ ok: false, status: 503, reason: "unavailable" });
    expect(await comments(client)).toHaveLength(NORMAL_COMMENT_IDS.length + AFTER_ROWS);
    await client.call("fixture_comments.withdraw", [{ comment_id: CREATED_COMMENT_IDS[AFTER_ROWS - 1]!, thread_id: THREAD_ID }]);
    expect(await comments(client)).toHaveLength(NORMAL_COMMENT_IDS.length + AFTER_ROWS + 1);
  });

  it("failure=in_progress は 1 回目が 409 で、再読み込みの後の同じキーの送り直しが成功する", async () => {
    const storage = memoryStorage();
    const first = await answer((await tab("?failure=in_progress", storage)).client, "approved");
    expect(first).toMatchObject({ ok: true, results: [{ ok: false, status: 409, reason: "in_progress" }] });
    const again = await tab("?failure=in_progress", storage);
    expect(await answer(again.client, "approved")).toMatchObject({ ok: true, results: [{ ok: true }] });
    expect(await review(again.client)).toBe("approved");
  });

  it("failure=in_progress_stuck は再読み込みの後も 409 のまま", async () => {
    const storage = memoryStorage();
    await answer((await tab("?failure=in_progress_stuck", storage)).client, "approved");
    const again = await tab("?failure=in_progress_stuck", storage);
    expect(await answer(again.client, "approved")).toMatchObject({ ok: true, results: [{ ok: false, reason: "in_progress" }] });
    expect(await review(again.client)).toBe("waiting");
  });

  it("scenario・connection・role のどれかが前と違うと記録を消す", async () => {
    const storage = memoryStorage();
    await answer((await tab("?role=owner", storage)).client, "approved");
    expect(await review((await tab("?role=owner", storage)).client)).toBe("approved");
    expect(await review((await tab("?role=member", storage)).client)).toBe("waiting");
  });

  it("保存できなければ 503 を返して記録を足さず、保存できるようになれば同じキーで送り直せる", async () => {
    const { client, storage } = await tab();
    storage.fail = true;
    expect(await answer(client, "approved")).toEqual({ ok: false, status: 503, reason: "unavailable" });
    storage.fail = false;
    expect(await review(client)).toBe("waiting");
    expect((await answer(client, "approved")).ok).toBe(true);
    expect(await review(client)).toBe("approved");
  });

  it("記録は 1 つの鍵に暗号化して置き、利用者の入力に由来する値を平文で書かない", async () => {
    const { client, storage } = await tab();
    await answer(client, "request_changes", 7);
    await post(client, 8, "example-secret-body");
    expect([...storage.values.keys()].sort()).toEqual(["nd.dummy.after", "nd.dummy.params"]);
    const saved = storage.values.get("nd.dummy.after") ?? "";
    for (const plain of ["request_changes", REVIEW_ID, uuid(7), uuid(8), CREATED_COMMENT_IDS[0]!, "example-secret-body"]) {
      expect(saved).not.toContain(plain);
    }
  });

  it.each([
    ["壊れた値", (storage: ReturnType<typeof memoryStorage>) => storage.setItem("nd.dummy.after", "{broken")],
    ["別の鍵で暗号化した値", async (storage: ReturnType<typeof memoryStorage>) => {
      await answer((await tab("", storage, (await createKeySet()).key)).client, "approved");
    }],
  ])("%s は既定値で続ける", async (_label, spoil) => {
    const storage = memoryStorage();
    await spoil(storage);
    const { client } = await tab("", storage);
    expect(await review(client)).toBe("waiting");
    expect((await answer(client, "approved")).ok).toBe(true);
  });

  it("同じタブで重なった 2 つの書き込みを順に反映し、どちらの記録も失わない", async () => {
    const storage = memoryStorage();
    const { client } = await tab("", storage);
    const [a, b] = await Promise.all([post(client, 1), post(client, 2)]);
    expect(a.ok && b.ok).toBe(true);
    const ids = (await comments((await tab("", storage)).client)).map((c) => c.comment_id);
    expect(ids).toEqual([...NORMAL_COMMENT_IDS, ...CREATED_COMMENT_IDS.slice(0, 2)]);
  });

  it("role=member は役割の見本を持つ一覧にメンバーの見本を返す", async () => {
    const { client } = await tab("?role=member");
    const res = await client.call("fixture_teams.list", [{ cursor: null }]);
    expect(res.ok && res.results[0]?.ok && res.results[0].items.map((t) => t.my_role)).toEqual(["member"]);
  });
});
