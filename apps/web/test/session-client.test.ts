// @vitest-environment node
import { SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { requestProblem } from "@nd-factory/contracts/reasons";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 失敗のログ（サインインの呼び出しが失敗した）に出る項目を見るため、ロガーの warn を捕まえる
const warn = vi.hoisted(() => vi.fn());
vi.mock("@nd-factory/core/log", () => ({
  createLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), child: vi.fn() }),
}));

import {
  acceptSignin,
  createSession,
  readSelf,
} from "../src/app/session-client.ts";

const API = "https://api.example.com";
const KEY = "01935b4e-7c2a-7d10-8f3e-0000000000a1";
const OK = [{ ok: true, item: { user_id: SAMPLE_SELF_ID } }];
const SELF = (
  usersGetDoc as { normal: { item: { user_id: string; created_at: string } }[] }
).normal[0]!.item;

const respond = (status: number, body?: unknown) =>
  vi.fn<typeof fetch>(
    async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
      }),
  );
const problem = (reason: "unauthorized" | "unavailable") => {
  const { status, body } = requestProblem(reason);
  return respond(status, body);
};

describe("createSession", () => {
  it("sessions.create を冪等キーつきで 1 回送り、自分の利用者の ID を返す", async () => {
    const fetchFn = respond(200, OK);
    await expect(
      createSession(`${API}/`, "tok", KEY, fetchFn),
    ).resolves.toEqual({ kind: "ok", userId: SAMPLE_SELF_ID });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(new URL(String(url)).pathname.endsWith("/sessions/create")).toBe(
      true,
    );
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
    expect(JSON.parse(String(init?.body))).toEqual([{ idempotency_key: KEY }]);
  });

  it("初めて見るログインの 409 first_signin は、失敗のログを出さずに first_signin を返す。startNew では start_new を送る（#720）", async () => {
    warn.mockClear();
    const refused = respond(200, [{ ok: false, status: 409, reason: "first_signin" }]);
    await expect(createSession(API, "tok", KEY, refused)).resolves.toEqual({ kind: "first_signin" });
    expect(warn).not.toHaveBeenCalled();

    const fetchFn = respond(200, OK);
    await expect(createSession(API, "tok", KEY, fetchFn, true)).resolves.toEqual({ kind: "ok", userId: SAMPLE_SELF_ID });
    expect(JSON.parse(String(fetchFn.mock.calls[0]![1]?.body))).toEqual([{ idempotency_key: KEY, start_new: true }]);
  });

  it("同じ冪等キーの送り直しは、同じ本文を送る", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify(OK), { status: 200 }),
    );
    await createSession(API, "tok", KEY, fetchFn);
    await createSession(API, "tok", KEY, fetchFn);
    expect(fetchFn.mock.calls[1]![1]?.body).toBe(
      fetchFn.mock.calls[0]![1]?.body,
    );
  });

  it.each([
    ["理由の本文がある 401", problem("unauthorized")],
    ["本文の無い 401", respond(401)],
  ])("%s は unauthorized", async (_label, fetchFn) => {
    await expect(createSession(API, "tok", KEY, fetchFn)).resolves.toEqual({
      kind: "unauthorized",
    });
  });

  it.each([
    [
      "アイテムの 409",
      respond(200, [{ ok: false, status: 409, reason: "state_mismatch" }]),
      "state_mismatch",
    ],
    ["要求全体の 503", problem("unavailable"), "unavailable"],
    ["形の違う本文", respond(200, { x: 1 }), "response_invalid"],
    [
      "通信の失敗",
      vi.fn<typeof fetch>(async () => {
        throw new TypeError("offline");
      }),
      "network_error",
    ],
  ])("%s は error で理由を返す", async (_label, fetchFn, reason) => {
    await expect(createSession(API, "tok", KEY, fetchFn)).resolves.toEqual({
      kind: "error",
      reason,
    });
  });
});

describe("readSelf", () => {
  it("users.get を読み、利用者の ID と使い始めた日時・表示名・言語・時刻帯・配色テーマ・対話の言語・進め方・GitHub でサインインできるかを返す", async () => {
    const fetchFn = respond(200, [{ ok: true, item: SELF }]);
    await expect(readSelf(API, "tok", fetchFn)).resolves.toEqual({
      kind: "ok",
      user: {
        id: SELF.user_id,
        created_at: SELF.created_at,
        display_name: "acme",
        locale: "ja",
        time_zone: "Asia/Tokyo",
        color_theme: "standard",
        conversation_language: "ja",
        guide_mode: "standard",
        // 見本は Google と GitHub の両方でサインインできる
        github_signin: true,
      },
    });
    expect(
      new URL(String(fetchFn.mock.calls[0]![0])).pathname.endsWith(
        "/users/get",
      ),
    ).toBe(true);
  });

  it("401 は unauthorized、503 は error", async () => {
    await expect(
      readSelf(API, "tok", problem("unauthorized")),
    ).resolves.toEqual({ kind: "unauthorized" });
    await expect(readSelf(API, "tok", problem("unavailable"))).resolves.toEqual(
      { kind: "error", reason: "unavailable" },
    );
  });
});

// I-006 の直し（1 回送って失敗を変換する共通の手順の抽出）の前に、両方の口の今の振る舞いを固定する
describe("createSession と readSelf の、1 回送って失敗を変換する手順", () => {
  const MSG = "サインインの呼び出しが失敗した";
  const offline = () =>
    vi.fn<typeof fetch>(async () => {
      throw new TypeError("offline");
    });
  const callers = [
    [
      "sessions.create",
      (fetchFn: typeof fetch) => createSession(API, "secret-tok", KEY, fetchFn),
    ],
    [
      "users.get",
      (fetchFn: typeof fetch) => readSelf(API, "secret-tok", fetchFn),
    ],
  ] as const;

  beforeEach(() => {
    warn.mockClear();
  });

  describe.each(callers)("%s", (operation, call) => {
    it("1 回だけ POST で Bearer つきで送る", async () => {
      const fetchFn = respond(
        200,
        operation === "users.get" ? [{ ok: true, item: SELF }] : OK,
      );
      await expect(call(fetchFn)).resolves.toMatchObject({ kind: "ok" });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      const [, init] = fetchFn.mock.calls[0]!;
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer secret-tok",
      );
      expect(warn).not.toHaveBeenCalled();
    });

    it("要求全体の 401（理由の本文つき）は unauthorized で、状態 401 をログに出す", async () => {
      await expect(call(problem("unauthorized"))).resolves.toEqual({
        kind: "unauthorized",
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 401,
        reason: "unauthorized",
      });
    });

    it("本文の無い 401 は unauthorized で、理由は response_invalid として状態 401 をログに出す", async () => {
      await expect(call(respond(401))).resolves.toEqual({
        kind: "unauthorized",
      });
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 401,
        reason: "response_invalid",
      });
    });

    it("要求全体の 503 は error で、状態 503 をログに出す", async () => {
      await expect(call(problem("unavailable"))).resolves.toEqual({
        kind: "error",
        reason: "unavailable",
      });
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 503,
        reason: "unavailable",
      });
    });

    it("中継の 502（problem でない本文）は error の response_invalid で、状態 502 をログに出す", async () => {
      await expect(
        call(respond(502, { message: "bad gateway" })),
      ).resolves.toEqual({ kind: "error", reason: "response_invalid" });
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 502,
        reason: "response_invalid",
      });
    });

    it("200 で形の違う本文は error の response_invalid で、受けた状態 200 をログに出す", async () => {
      await expect(call(respond(200, { x: 1 }))).resolves.toEqual({
        kind: "error",
        reason: "response_invalid",
      });
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 200,
        reason: "response_invalid",
      });
    });

    it("アイテムの失敗は error で、アイテムの状態と理由をログに出す", async () => {
      await expect(
        call(respond(200, [{ ok: false, status: 404, reason: "not_found" }])),
      ).resolves.toEqual({
        kind: "error",
        reason: "not_found",
      });
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 404,
        reason: "not_found",
      });
    });

    it("通信の失敗は error の network_error で、状態 0 をログに出す", async () => {
      await expect(call(offline())).resolves.toEqual({
        kind: "error",
        reason: "network_error",
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(MSG, {
        operation,
        status: 0,
        reason: "network_error",
      });
    });

    it("ログに token を出さない", async () => {
      await call(problem("unauthorized"));
      await call(offline());
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-tok");
    });
  });

  it("readSelf は末尾の / を落とした宛先の /users/get へ空の要素 1 つを送る", async () => {
    const fetchFn = respond(200, [{ ok: true, item: SELF }]);
    await readSelf(`${API}//`, "tok", fetchFn);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(String(url).startsWith(`${API}/`)).toBe(true);
    expect(String(url).slice(API.length)).not.toMatch(/^\/\//);
    expect(new URL(String(url)).pathname.endsWith("/users/get")).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual([{}]);
  });
});

describe("acceptSignin（サインインの成功を受け入れる照合。条件 75・76）", () => {
  const base = {
    flagged: false,
    returnRecord: "fp-a",
    sent: "fp-a",
    cache: null,
  };

  it("キャッシュが無い初めてのサインインは受け入れる", () => {
    expect(acceptSignin(base)).toEqual({ accept: true });
  });

  it("同じセッションのキャッシュがあれば受け入れる", () => {
    expect(acceptSignin({ ...base, cache: "fp-a" })).toEqual({ accept: true });
  });

  it.each([
    ["サインアウトか解除の途中のフラグがある", { flagged: true }, "flagged"],
    ["戻りの記録が無い", { returnRecord: null }, "no_record"],
    ["戻りの記録が送った token と違う", { returnRecord: "fp-b" }, "no_record"],
    ["別のセッションのキャッシュがある", { cache: "fp-b" }, "cache_mismatch"],
  ])("%s なら捨てる", (_label, over, reason) => {
    expect(acceptSignin({ ...base, ...over })).toEqual({
      accept: false,
      reason,
    });
  });

  it("照合は、フラグ・戻りの記録・キャッシュの順に当てる", () => {
    expect(
      acceptSignin({
        flagged: true,
        returnRecord: null,
        sent: "fp-a",
        cache: "fp-b",
      }),
    ).toEqual({ accept: false, reason: "flagged" });
    expect(
      acceptSignin({
        flagged: false,
        returnRecord: null,
        sent: "fp-a",
        cache: "fp-b",
      }),
    ).toEqual({ accept: false, reason: "no_record" });
  });
});
