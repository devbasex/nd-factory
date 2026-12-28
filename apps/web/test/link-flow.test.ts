// @vitest-environment jsdom
import { createClock } from "@nd-factory/core/clock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  confirmLink,
  createLinkLogin,
  forgetLinkCache,
  handleLinkReturn,
  keepLinkReturn,
  LINK_CACHE_KEY,
  type LinkDeps,
  startLink,
} from "../src/app/link-flow.ts";
import type { ApiReply, SessionOwner } from "../src/offline/api-transport.ts";

// ログインをつなぐ流れ（#4 の受け入れ条件 9。手順は docs/nd-factory/detail/signin.md の「ログインをつなぐ」）

const NOW = Date.parse("2026-01-03T00:00:00.000Z");
const SESSION: SessionOwner = { userId: "sub-1", fingerprint: "fp-a" };
const LINK_ID = "01935b4e-7c2a-7d10-8f3e-00000000f0b1";
const URL_TO_IDP = `https://login.example.com/oauth2/authorize?response_type=code&state=${LINK_ID}`;
const UUID = /^[0-9a-f-]{36}$/;

const response = (status: number, result: unknown): ApiReply =>
  ({ kind: "response", status, result, retryAfter: null, date: null, owner: SESSION }) as ApiReply;
const okItem = (item: unknown) => response(200, { ok: true, results: [{ ok: true, item }] });
const itemError = (status: number, reason: string) => response(200, { ok: true, results: [{ ok: false, status, reason }] });
const unavailable = () => response(503, { ok: false, status: 503, reason: "unavailable" });

const created = () => okItem({ link_id: LINK_ID, authorization_url: URL_TO_IDP });
const candidate = () => okItem({ idp: "github", account_label: "ops@example.com", linked: false });
const linked = () => okItem({ idp: "github", account_label: "ops@example.com", linked: true });

type Call = { name: string; item: Record<string, unknown>; stage: string | undefined };

function setup(replies: Partial<Record<"login_links.create" | "logins.create", (ApiReply | (() => ApiReply))[]>> = {}) {
  const calls: Call[] = [];
  const state = { session: SESSION as SessionOwner | null, now: NOW, online: true, flagged: false };
  const cache = () => {
    const raw = window.sessionStorage.getItem(LINK_CACHE_KEY);
    return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
  };
  const assign = vi.fn();
  const call = async (name: "login_links.create" | "logins.create", items: readonly [unknown]): Promise<ApiReply> => {
    // 送る時点の段を控える
    calls.push({ name, item: items[0] as Record<string, unknown>, stage: cache()?.["stage"] as string | undefined });
    const queue = replies[name] ?? [];
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    if (next === undefined) throw new Error(`応答の無い呼び出し: ${name}`);
    return typeof next === "function" ? next() : next;
  };
  const deps: LinkDeps = {
    // 模擬の応答は作り物の値なので、ルートのクライアントの型へ広げて渡す
    call: call as unknown as LinkDeps["call"],
    session: async () => state.session,
    flagged: () => state.flagged,
    storage: window.sessionStorage,
    assign,
    online: () => state.online,
    clock: createClock(() => state.now),
    wait: vi.fn(async () => {}),
  };
  return { deps, calls, state, cache, assign };
}

type Setup = ReturnType<typeof setup>;
const RETURN = `?code=example-code&state=${LINK_ID}`;

// 流れを始めて、IdP へ移る前のキャッシュを置く
async function started(replies: Parameters<typeof setup>[0] = {}) {
  const s = setup({ "login_links.create": [created()], ...replies });
  expect(await startLink(s.deps, "github")).toBe("redirected");
  return s;
}

beforeEach(() => window.sessionStorage.clear());

describe("流れを始める", () => {
  it("login_links.create を送り、2 つの冪等キーと開始元のセッションを保存してから認可の URL へ移る", async () => {
    const s = await started();
    expect(s.calls[0]).toMatchObject({ name: "login_links.create", item: { idp: "github", idempotency_key: expect.stringMatching(UUID) } });
    expect(s.assign).toHaveBeenCalledWith(URL_TO_IDP);
    const cache = s.cache()!;
    expect(cache).toMatchObject({ link_id: LINK_ID, user_id: "sub-1", fingerprint: "fp-a", expires_at: NOW + 24 * 60 * 60 * 1000 });
    expect(cache["exchange_key"]).toMatch(UUID);
    expect(cache["confirm_key"]).toMatch(UUID);
    expect(cache["exchange_key"]).not.toBe(cache["confirm_key"]);
  });

  it.each([
    ["つながっていない", (s: Setup): void => void (s.state.online = false)],
    ["セッションが無い", (s: Setup): void => void (s.state.session = null)],
  ] as const)("%s ときは送らずに使えないと返す", async (_name, arrange) => {
    const s = setup({ "login_links.create": [created()] });
    arrange(s);
    expect(await startLink(s.deps, "github")).toBe("unavailable");
    expect(s.calls).toHaveLength(0);
    expect(s.assign).not.toHaveBeenCalled();
  });

  it.each([
    ["サインアウトが始まった", (s: Setup): void => void (s.state.flagged = true)],
    ["セッションが無くなった", (s: Setup): void => void (s.state.session = null)],
    ["別のセッションに替わった", (s: Setup): void => void (s.state.session = { userId: "sub-1", fingerprint: "fp-b" })],
  ] as const)("応答を待つ間に%sら、届いた応答で保存も遷移もしない", async (_name, arrange) => {
    const s = setup({
      "login_links.create": [
        () => {
          arrange(s);
          forgetLinkCache(window.sessionStorage);
          return created();
        },
      ],
    });
    expect(await startLink(s.deps, "github")).toBe("unavailable");
    expect(s.cache()).toBeNull();
    expect(s.assign).not.toHaveBeenCalled();
  });

  it("サーバーが断れば、何も保存せず移らない", async () => {
    const s = setup({ "login_links.create": [itemError(409, "link_invalid")] });
    expect(await startLink(s.deps, "github")).toBe("unavailable");
    expect(s.cache()).toBeNull();
    expect(s.assign).not.toHaveBeenCalled();
  });
});

describe("戻りを受ける", () => {
  it("起動が保存した認可コードは、戻りの検索の値が無くても再開で交換を送る", async () => {
    const s = await started({ "logins.create": [candidate()] });
    keepLinkReturn(window.sessionStorage, RETURN);
    expect(s.cache()).toMatchObject({ code: "example-code", stage: "exchanging" });
    expect(await createLinkLogin(s.deps).resume()).toMatchObject({ stage: "confirm_ready" });
    expect(s.calls.at(-1)).toMatchObject({ name: "logins.create", item: { state: LINK_ID, code: "example-code" } });
  });

  it("起動の保存は、流れの合わない戻りでは何も書かない", async () => {
    const s = await started();
    const before = s.cache();
    keepLinkReturn(window.sessionStorage, "?code=example-code&state=other");
    keepLinkReturn(window.sessionStorage, `?error=access_denied&state=${LINK_ID}`);
    expect(s.cache()).toEqual(before);
  });

  it("交換のアイテムだけを送り、確認待ちのアカウントを返す。利用者が確かめるまで確定を送らない", async () => {
    const s = await started({ "logins.create": [candidate()] });
    const flow = await handleLinkReturn(s.deps, RETURN);
    expect(flow).toEqual({ id: LINK_ID, stage: "confirm_ready", idp: "github", accountLabel: "ops@example.com" });
    expect(s.calls.slice(1)).toEqual([
      { name: "logins.create", item: { state: LINK_ID, code: "example-code", idempotency_key: s.cache()!["exchange_key"] }, stage: "exchanging" },
    ]);
  });

  it("別の利用者に結ばれたアカウント（ログインの移し）は、移しの元に残っているものを確認待ちに添える", async () => {
    const s = await started({ "logins.create": [okItem({ idp: "github", account_label: "ops@example.com", linked: false, move: { remaining: [] } })] });
    expect(await handleLinkReturn(s.deps, RETURN)).toEqual({ id: LINK_ID, stage: "confirm_ready", idp: "github", accountLabel: "ops@example.com", move: { remaining: [] } });
  });

  it("state が保存した流れの ID と違えば送らず、キャッシュを消して始め直す案内にする", async () => {
    const s = await started();
    expect(await handleLinkReturn(s.deps, "?code=example-code&state=other")).toMatchObject({ stage: "failed", reason: "link_invalid" });
    expect(s.calls).toHaveLength(1);
    expect(s.cache()).toBeNull();
  });

  it.each([
    [`?error=access_denied&state=${LINK_ID}`, "cancelled"],
    [`?error=server_error&error_description=boom&state=${LINK_ID}`, "refused"],
    [`?state=${LINK_ID}`, "refused"],
    [`?error=access_denied&code=example-code&state=other`, "cancelled"],
  ] as const)("戻り %s は交換を送らず、キャッシュを消す", async (search, reason) => {
    const s = await started();
    expect(await handleLinkReturn(s.deps, search)).toMatchObject({ stage: "failed", reason });
    expect(s.calls).toHaveLength(1);
    expect(s.cache()).toBeNull();
  });

  it.each([
    ["別のセッションになった", (s: Setup): void => void (s.state.session = { userId: "sub-2", fingerprint: "fp-b" })],
    ["期限を過ぎた", (s: Setup): void => void (s.state.now = NOW + 24 * 60 * 60 * 1000)],
  ] as const)("%s キャッシュは、送らずに消す", async (_name, arrange) => {
    const s = await started();
    arrange(s);
    expect(await handleLinkReturn(s.deps, RETURN)).toBeNull();
    expect(s.calls).toHaveLength(1);
    expect(s.cache()).toBeNull();
  });

  it.each(["link_invalid", "already_linked", "account_unidentifiable"] as const)("交換の 409 %s は、理由を返してキャッシュを消す", async (reason) => {
    const s = await started({ "logins.create": [itemError(409, reason)] });
    expect(await handleLinkReturn(s.deps, RETURN)).toEqual({ id: LINK_ID, stage: "failed", reason });
    expect(s.cache()).toBeNull();
  });

  it.each([
    ["503", unavailable()],
    ["409 in_progress", itemError(409, "in_progress")],
    ["通信の失敗", { kind: "network" } as ApiReply],
  ] as const)("%s は、同じアイテムと同じキーで送り直す", async (_name, reply) => {
    const s = await started({ "logins.create": [reply, candidate()] });
    expect(await handleLinkReturn(s.deps, RETURN)).toMatchObject({ stage: "confirm_ready" });
    const sent = s.calls.slice(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.item).toEqual(sent[0]!.item);
  });

  it("送り直しても結果が出なければキャッシュを残し、次の再開で同じキーの交換を送り直して確認を出し直す", async () => {
    const replies = { "logins.create": [unavailable()] };
    const s = await started(replies);
    expect(await handleLinkReturn(s.deps, RETURN)).toEqual({ id: LINK_ID, stage: "exchanging" });
    const tried = s.calls.length;
    expect(s.cache()).toMatchObject({ stage: "exchanging", code: "example-code" });

    replies["logins.create"].splice(0, 1, candidate());
    expect(await createLinkLogin(s.deps).resume()).toMatchObject({ stage: "confirm_ready" });
    expect(s.calls[tried]!.item).toEqual(s.calls[1]!.item);
  });
});

describe("確定する", () => {
  async function ready(confirm: ApiReply[]) {
    const replies = { "logins.create": [candidate()] };
    const s = await started(replies);
    await handleLinkReturn(s.deps, RETURN);
    replies["logins.create"].splice(0, 1, ...(confirm as never[]));
    return s;
  }

  it("段を confirming へ進めて保存してから確定を送り、成功でキャッシュを消す", async () => {
    const s = await ready([linked()]);
    const key = s.cache()!["confirm_key"];
    expect(await confirmLink(s.deps)).toEqual({ id: LINK_ID, stage: "linked" });
    expect(s.calls.at(-1)).toEqual({ name: "logins.create", item: { state: LINK_ID, confirm: true, idempotency_key: key }, stage: "confirming" });
    expect(s.cache()).toBeNull();
  });

  it.each([
    ["link_invalid", "link_invalid"],
    ["already_linked", "already_linked"],
    ["account_unidentifiable", "account_unidentifiable"],
    // 移しの元に残っているものが、交換の後にできた
    ["login_not_movable", "login_not_movable"],
    // 開始元のセッションの照合の外れ。この流れでは続けられないので、始め直す
    ["state_mismatch", "link_invalid"],
  ] as const)("確定の 409 %s はキャッシュを消して %s の案内にする", async (reason, shown) => {
    const s = await ready([itemError(409, reason)]);
    expect(await confirmLink(s.deps)).toEqual({ id: LINK_ID, stage: "failed", reason: shown });
    expect(s.cache()).toBeNull();
  });

  it("結果が分からないままなら、再開で確認を出さずに同じキーの確定を送り直す", async () => {
    const replies = { "logins.create": [candidate()] };
    const s = await started(replies);
    await handleLinkReturn(s.deps, RETURN);
    replies["logins.create"].splice(0, 1, unavailable());
    expect(await confirmLink(s.deps)).toEqual({ id: LINK_ID, stage: "confirming" });
    const confirm = s.calls.at(-1)!.item;

    replies["logins.create"].splice(0, 1, linked());
    expect(await createLinkLogin(s.deps).resume()).toEqual({ id: LINK_ID, stage: "linked" });
    expect(s.calls.at(-1)!.item).toEqual(confirm);
  });

  it("終わりでない拒否は、キャッシュを残して失敗にする", async () => {
    const s = await ready([itemError(422, "idempotency_key_reused")]);
    await expect(confirmLink(s.deps)).rejects.toThrow();
    expect(s.cache()).not.toBeNull();
  });

  it("キャッシュが無ければ（サインアウトの後）送らない", async () => {
    const s = await ready([linked()]);
    const sent = s.calls.length;
    forgetLinkCache(window.sessionStorage);
    expect(await confirmLink(s.deps)).toBeNull();
    expect(s.calls).toHaveLength(sent);
  });
});

describe("フロントへ渡す入口", () => {
  it("確定を送った後の「やめる」は、結果を受けるまでキャッシュを消さない", async () => {
    const replies = { "logins.create": [candidate()] };
    const s = await started(replies);
    const link = createLinkLogin(s.deps, RETURN);
    await link.resume();
    replies["logins.create"].splice(0, 1, unavailable());
    expect(await link.confirm(LINK_ID)).toEqual({ id: LINK_ID, stage: "confirming" });
    await link.cancel(LINK_ID);
    expect(s.cache()).toMatchObject({ stage: "confirming" });
    replies["logins.create"].splice(0, 1, linked());
    expect(await link.resume()).toEqual({ id: LINK_ID, stage: "linked" });
  });

  it("起動が受けた戻りは最初の再開だけで使い、重なった再開は 1 回の送信にまとめる", async () => {
    const s = await started({ "logins.create": [candidate()] });
    const link = createLinkLogin(s.deps, RETURN);
    const [a, b] = await Promise.all([link.resume(), link.resume()]);
    expect(a).toMatchObject({ stage: "confirm_ready" });
    expect(b).toEqual(a);
    expect(s.calls.filter((c) => c.name === "logins.create")).toHaveLength(1);
  });

  it("流れを始めただけで戻っていなければ、再開は何も送らない", async () => {
    const s = await started();
    expect(await createLinkLogin(s.deps).resume()).toBeNull();
    expect(s.calls).toHaveLength(1);
  });

  it("「やめる」はキャッシュを消すだけで何も送らない", async () => {
    const s = await started({ "logins.create": [candidate()] });
    const link = createLinkLogin(s.deps, RETURN);
    await link.resume();
    const sent = s.calls.length;
    await link.cancel(LINK_ID);
    expect(s.cache()).toBeNull();
    expect(await link.resume()).toBeNull();
    expect(s.calls).toHaveLength(sent);
  });
});
