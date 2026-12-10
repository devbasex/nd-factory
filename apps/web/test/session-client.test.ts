// @vitest-environment node
import { SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { requestProblem } from "@nd-factory/contracts/reasons";
import { describe, expect, it, vi } from "vitest";
import { acceptSignin, createSession, readSelf } from "../src/app/session-client.ts";

const API = "https://api.example.com";
const KEY = "01935b4e-7c2a-7d10-8f3e-0000000000a1";
const OK = [{ ok: true, item: { user_id: SAMPLE_SELF_ID } }];
const SELF = (usersGetDoc as { normal: { item: { user_id: string; created_at: string } }[] }).normal[0]!.item;

const respond = (status: number, body?: unknown) =>
  vi.fn<typeof fetch>(async () => new Response(body === undefined ? null : JSON.stringify(body), { status }));
const problem = (reason: "unauthorized" | "unavailable") => {
  const { status, body } = requestProblem(reason);
  return respond(status, body);
};

describe("createSession", () => {
  it("sessions.create を冪等キーつきで 1 回送り、自分の利用者の ID を返す", async () => {
    const fetchFn = respond(200, OK);
    await expect(createSession(`${API}/`, "tok", KEY, fetchFn)).resolves.toEqual({ kind: "ok", userId: SAMPLE_SELF_ID });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(new URL(String(url)).pathname.endsWith("/sessions/create")).toBe(true);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
    expect(JSON.parse(String(init?.body))).toEqual([{ idempotency_key: KEY }]);
  });

  it("同じ冪等キーの送り直しは、同じ本文を送る", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(OK), { status: 200 }));
    await createSession(API, "tok", KEY, fetchFn);
    await createSession(API, "tok", KEY, fetchFn);
    expect(fetchFn.mock.calls[1]![1]?.body).toBe(fetchFn.mock.calls[0]![1]?.body);
  });

  it.each([
    ["理由の本文がある 401", problem("unauthorized")],
    ["本文の無い 401", respond(401)],
  ])("%s は unauthorized", async (_label, fetchFn) => {
    await expect(createSession(API, "tok", KEY, fetchFn)).resolves.toEqual({ kind: "unauthorized" });
  });

  it.each([
    ["アイテムの 409", respond(200, [{ ok: false, status: 409, reason: "state_mismatch" }]), "state_mismatch"],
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
    await expect(createSession(API, "tok", KEY, fetchFn)).resolves.toEqual({ kind: "error", reason });
  });
});

describe("readSelf", () => {
  it("users.get を読み、利用者の ID と使い始めた日時と、言語と時刻帯を返す", async () => {
    const fetchFn = respond(200, [{ ok: true, item: SELF }]);
    await expect(readSelf(API, "tok", fetchFn)).resolves.toEqual({
      kind: "ok",
      user: { id: SELF.user_id, created_at: SELF.created_at, locale: "ja", time_zone: "Asia/Tokyo" },
    });
    expect(new URL(String(fetchFn.mock.calls[0]![0])).pathname.endsWith("/users/get")).toBe(true);
  });

  it("401 は unauthorized、503 は error", async () => {
    await expect(readSelf(API, "tok", problem("unauthorized"))).resolves.toEqual({ kind: "unauthorized" });
    await expect(readSelf(API, "tok", problem("unavailable"))).resolves.toEqual({ kind: "error", reason: "unavailable" });
  });
});

describe("acceptSignin（サインインの成功を受け入れる照合。条件 75・76）", () => {
  const base = { flagged: false, returnRecord: "fp-a", sent: "fp-a", cache: null };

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
    expect(acceptSignin({ ...base, ...over })).toEqual({ accept: false, reason });
  });

  it("照合は、フラグ・戻りの記録・キャッシュの順に当てる", () => {
    expect(acceptSignin({ flagged: true, returnRecord: null, sent: "fp-a", cache: "fp-b" })).toEqual({ accept: false, reason: "flagged" });
    expect(acceptSignin({ flagged: false, returnRecord: null, sent: "fp-a", cache: "fp-b" })).toEqual({ accept: false, reason: "no_record" });
  });
});
