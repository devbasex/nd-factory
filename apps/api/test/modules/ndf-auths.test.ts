import type { AuthReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec } from "@nd-factory/contracts/rows/local";
import { createOpeningKey, sealCode } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { authLoginsList, authReportsCreate, hasAuthLogins } from "../../src/modules/local/ndf-auths.ts";
import { bodyOf, fakeConnections, heartbeatBody, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, OWNER, refusal, T0, uuid, world } from "./world.ts";

// NDF の認証の操作と、マシンとの受け渡し（machine-auth.md の「フロントからの認証」）

const NOT_FOUND = refusal(404, "not_found");
// 作り物の認証コード
const PLAIN = "example-auth-code-0123456789#example-state";
const URL_ = "https://claude.example.com/oauth/authorize?code=true";

const setup = (options: Parameters<typeof world>[0] = {}) => {
  const logs: string[] = [];
  const w = world({ ...options, logSink: (line) => logs.push(line) });
  const create = (item: object = {}, principal = human(OWNER)) => w.call(principal, "ndf_auth_logins.create", { machine_id: MCH, kind: "claude", name: "main", ...item });
  const get = (principal = human(OWNER)) => w.read(principal, "ndf_auths.get", { machine_id: MCH });
  const code = (login_id: string, sealed: object, principal = human(OWNER)) => w.call(principal, "ndf_auth_logins.code", { machine_id: MCH, login_id, sealed }, false);
  const cancel = (login_id: string, principal = human(OWNER)) => w.call(principal, "ndf_auth_logins.cancel", { machine_id: MCH, login_id }, false);
  const report = (reports: object[], statuses?: object[]) => authReportsCreate(w.db, MCH, { reports, ...(statuses === undefined ? {} : { statuses }) }, w.now.ms);
  const remove = (item: object = {}, principal = human(OWNER)) => w.call(principal, "ndf_auths.delete", { machine_id: MCH, kind: "claude", name: "main", ...item });
  const listed = (removals = true) => authLoginsList(w.db, MCH, w.now.ms, removals);
  const handed = async () => (await listed()).logins;
  // 始めて、マシンが URL と公開鍵を出すまで
  const waiting = async (item: object = {}) => {
    const created = await create(item);
    expect(created).toMatchObject({ ok: true, item: { state: "requested" } });
    const loginId = created.item["login_id"] as string;
    const key = await createOpeningKey();
    expect(await report([{ login_id: loginId, kind: "waiting", url: URL_, user_code: null, public_key: key.publicKey } satisfies AuthReport])).toEqual(["recorded"]);
    return { loginId, key };
  };
  const everything = () => JSON.stringify([...["local", "audit", "idempotency"].flatMap((t) => w.table.rows(t as never)), ...logs]);
  const setUnused = (item: object = {}, principal = human(OWNER)) => w.call(principal, "ndf_auths.update", { machine_id: MCH, kind: "claude", name: "sub", unused: true, ...item }, false);
  return { ...w, setUnused, logs, create, get, code, cancel, remove, report, listed, handed, waiting, everything };
};

describe("Claude アカウントのログイン", () => {
  it("始める → マシンが URL と公開鍵を出す → フロントが暗号文を渡す → マシンが受け取って開き、成功と状態がフロントに出る", async () => {
    const at = setup();
    const { loginId, key } = await at.waiting();
    expect((await at.get()).item).toMatchObject({ logins: [{ login_id: loginId, kind: "claude", name: "main", state: "waiting", url: URL_, public_key: key.publicKey }] });
    const sealed = await sealCode(key.publicKey, PLAIN);
    expect(await at.code(loginId, sealed)).toEqual({ ok: true, item: { login_id: loginId, state: "sent" } });
    const [handed] = await at.handed();
    expect(handed).toEqual({ login_id: loginId, kind: "claude", name: "main", state: "sent", sealed });
    expect(await key.open(handed?.sealed ?? sealed)).toBe(PLAIN);
    expect(await at.report([{ login_id: loginId, kind: "received" }])).toEqual(["recorded"]);
    expect(await at.report([{ login_id: loginId, kind: "succeeded" }], [{ kind: "claude", name: "main", state: "ready", usage_percent: 12, resets_at: "2026-12-10T08:00:00.000Z" }])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ statuses: [{ kind: "claude", name: "main", state: "ready", usage_percent: 12 }], logins: [{ state: "succeeded" }] });
    expect(await at.handed()).toEqual([]);
  });

  it("認証コードの平文は DB・記録・ログ・応答のどこにも無く、暗号文はマシンが受け取ると消える", async () => {
    const at = setup();
    const { loginId, key } = await at.waiting();
    const sealed = await sealCode(key.publicKey, PLAIN);
    const sent = await at.code(loginId, sealed);
    const read = await at.get();
    expect(JSON.stringify([sent, read])).not.toContain(sealed.data);
    expect(at.everything()).not.toContain(PLAIN);
    // 置いている間は、暗号文だけが行にある
    expect(at.everything()).toContain(sealed.data);
    await at.report([{ login_id: loginId, kind: "received" }]);
    expect(at.everything()).not.toContain(sealed.data);
    expect(at.everything()).not.toContain(PLAIN);
  });

  it("暗号文は 10 分を過ぎるとマシンへ渡さず、フロントには期限切れと出て、始め直せる", async () => {
    const at = setup();
    const { loginId, key } = await at.waiting();
    const sealed = await sealCode(key.publicKey, PLAIN);
    await at.code(loginId, sealed);
    expect(await hasAuthLogins(at.db, MCH, at.now.ms)).toBe(true);
    at.now.ms += 10 * 60_000;
    expect(await at.handed()).toEqual([]);
    expect(await hasAuthLogins(at.db, MCH, at.now.ms)).toBe(false);
    expect((await at.get()).item).toMatchObject({ logins: [{ login_id: loginId, state: "failed", problem: "expired", public_key: null }] });
    expect(JSON.stringify(await at.get())).not.toContain(sealed.data);
    expect(await at.code(loginId, sealed)).toEqual(refusal(409, "login_not_waiting"));
    expect(await at.report([{ login_id: loginId, kind: "received" }])).toEqual(["closed"]);
    // 行には TTL の期限があり、表が消す
    expect(at.table.rows("local").find((r) => r["login_id"] === loginId)?.["expire_at"]).toBe(Math.floor(T0 / 1000) + 600);
    expect(await at.create()).toMatchObject({ ok: true, item: { state: "requested" } });
  });

  it("取り消すと暗号文を消してマシンへ渡さず、始め直せる", async () => {
    const at = setup();
    const { loginId, key } = await at.waiting();
    const sealed = await sealCode(key.publicKey, PLAIN);
    await at.code(loginId, sealed);
    expect(await at.cancel(loginId)).toEqual({ ok: true, item: { login_id: loginId, state: "failed" } });
    expect(await at.handed()).toEqual([]);
    expect(at.everything()).not.toContain(sealed.data);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "failed", problem: "cancelled" }] });
    expect(await at.cancel(loginId)).toEqual(refusal(409, "login_closed"));
    expect(await at.create()).toMatchObject({ ok: true });
  });

  it("違うコードで拒まれたら失敗として出し、始め直せる", async () => {
    const at = setup();
    const { loginId, key } = await at.waiting();
    await at.code(loginId, await sealCode(key.publicKey, "wrong-code"));
    await at.report([{ login_id: loginId, kind: "received" }]);
    expect(await at.report([{ login_id: loginId, kind: "failed", problem: "rejected" }])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "failed", problem: "rejected" }] });
    const again = await at.waiting();
    expect(again.loginId).not.toBe(loginId);
  });

  it("同じアカウントの閉じていないログインがあれば断り、名前の無い Claude アカウントを断る。2 件目のアカウントは始められる", async () => {
    const at = setup();
    await at.create();
    expect(await at.create()).toEqual(refusal(409, "login_in_progress"));
    expect(await at.create({ name: undefined })).toEqual(refusal(400, "auth_name_required"));
    expect(await at.create({ name: "sub" })).toMatchObject({ ok: true });
  });

  it("マシンが公開鍵を出す前と、デバイスの形のログインには、暗号文を置けない", async () => {
    const at = setup();
    const key = await createOpeningKey();
    const sealed = await sealCode(key.publicKey, PLAIN);
    const created = await at.create();
    expect(await at.code(created.item["login_id"] as string, sealed)).toEqual(refusal(409, "login_not_waiting"));
    const github = await at.create({ kind: "github", name: undefined });
    const githubId = github.item["login_id"] as string;
    expect(await at.report([{ login_id: githubId, kind: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null }])).toEqual(["recorded"]);
    expect(await at.code(githubId, sealed)).toEqual(refusal(409, "login_not_waiting"));
    expect((await at.get()).item["logins"]).toContainEqual(expect.objectContaining({ login_id: githubId, kind: "github", name: null, user_code: "ABCD-1234" }));
  });

  it("始めたばかりのログインは、フロントが読んだときにそのマシンへ知らせる", async () => {
    const connections = fakeConnections();
    const at = setup({ connections });
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(T0).toISOString(), expire_at: 1_900_000_000 }));
    await at.create();
    await at.get();
    expect(connections.posted).toEqual([{ connectionId: "conn-1", data: JSON.stringify({ type: "auth" }) }]);
  });

  it("現状固定（#1413）: 始めてから 10 秒未満は読むたびに知らせ、10 秒ちょうどからは知らせない", async () => {
    const connections = fakeConnections();
    const at = setup({ connections });
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(T0).toISOString(), expire_at: 1_900_000_000 }));
    await at.create();
    at.now.ms += 9_999;
    await at.get();
    expect(connections.posted).toHaveLength(1);
    at.now.ms += 1;
    await at.get();
    expect(connections.posted).toHaveLength(1);
  });
});

describe("URL を出すまでの準備（#691）", () => {
  const preparing = (loginId: string, phase: "image" | "starting", steps: { step: number; total: number } | null = null) => ({ login_id: loginId, kind: "preparing", phase, steps });

  it("初回の準備の段と始めた時刻をフロントに出し、準備が 10 分より長くても期限切れにせず、期限は URL を出した時点から数える", async () => {
    const at = setup();
    const created = await at.create({ kind: "github", name: undefined });
    const loginId = created.item["login_id"] as string;
    // マシンが受け取るまでは、段階も知らせの時刻も無い
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "requested", phase: null, build_steps: null, phase_reported_at: null }] });
    at.now.ms += 5_000;
    const startedAt = new Date(at.now.ms).toISOString();
    expect(await at.report([preparing(loginId, "image", { step: 3, total: 8 })])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "requested", phase: "image", build_steps: { step: 3, total: 8 }, image_started_at: startedAt, phase_reported_at: startedAt }] });
    // 送り直しを受けながら、15 分組み立てる
    for (let minute = 1; minute <= 15; minute += 1) {
      at.now.ms += 60_000;
      expect(await at.report([preparing(loginId, "image", { step: Math.min(8, 3 + minute), total: 8 })])).toEqual(["recorded"]);
    }
    expect(await at.report([preparing(loginId, "starting")])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "requested", phase: "starting", image_started_at: startedAt }] });
    at.now.ms += 30_000;
    expect(await at.report([{ login_id: loginId, kind: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null }])).toEqual(["recorded"]);
    const shown = (await at.get()).item;
    expect(shown).toMatchObject({ logins: [{ state: "waiting", user_code: "ABCD-1234", expires_at: new Date(at.now.ms + 10 * 60_000).toISOString() }] });
    // コードを出してから 9 分後も、許可を待っている
    at.now.ms += 9 * 60_000;
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "waiting" }] });
    expect(await at.report([{ login_id: loginId, kind: "succeeded" }])).toEqual(["recorded"]);
  });

  it("URL を出した後に遅れて届いた準備の知らせは、状態を戻さない。閉じたログインと外す指示には当てない", async () => {
    const at = setup();
    const { loginId } = await at.waiting();
    expect(await at.report([preparing(loginId, "starting")])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "waiting", phase: null }] });
    await at.cancel(loginId);
    expect(await at.report([preparing(loginId, "starting")])).toEqual(["closed"]);
    const removal = await at.remove();
    expect(await at.report([preparing(removal.item["login_id"] as string, "starting")])).toEqual(["closed"]);
  });

  it("初回の準備の失敗を、フロントに理由として出す", async () => {
    const at = setup();
    const created = await at.create({ kind: "github", name: undefined });
    const loginId = created.item["login_id"] as string;
    await at.report([preparing(loginId, "image", { step: 1, total: 8 })]);
    expect(await at.report([{ login_id: loginId, kind: "failed", problem: "image_failed" }])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "failed", problem: "image_failed" }] });
  });
});

describe("取り消しと、認証を外す指示", () => {
  it("取り消したログインは、マシンが止め終えたと知らせるまで、止めるログインとして渡す", async () => {
    const at = setup();
    const github = await at.create({ kind: "github", name: undefined });
    const loginId = github.item["login_id"] as string;
    await at.report([{ login_id: loginId, kind: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null }]);
    expect(await hasAuthLogins(at.db, MCH, at.now.ms)).toBe(false);
    await at.cancel(loginId);
    expect(await hasAuthLogins(at.db, MCH, at.now.ms)).toBe(true);
    expect(await at.listed()).toEqual({ logins: [], cancelled: [loginId] });
    // 取り消した後に許可されても、成功にしない
    expect(await at.report([{ login_id: loginId, kind: "succeeded" }])).toEqual(["closed"]);
    expect(await at.report([{ login_id: loginId, kind: "failed", problem: "cancelled" }])).toEqual(["recorded"]);
    expect(await at.listed()).toEqual({ logins: [], cancelled: [] });
    expect(await hasAuthLogins(at.db, MCH, at.now.ms)).toBe(false);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "failed", problem: "cancelled" }] });
  });

  it("取り消した直後にフロントが読むと、そのマシンへ知らせる", async () => {
    const connections = fakeConnections();
    const at = setup({ connections });
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(T0).toISOString(), expire_at: 1_900_000_000 }));
    const { loginId } = await at.waiting();
    await at.cancel(loginId);
    await at.get();
    expect(connections.posted).toEqual([{ connectionId: "conn-1", data: JSON.stringify({ type: "auth" }) }]);
  });

  it("外す → マシンが受け取る → 消した後の状態と成功を一緒に受け、フロントからその認証が無くなる", async () => {
    const at = setup();
    const main = { kind: "claude", name: "main", state: "ready", usage_percent: 12, resets_at: null };
    const github = { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null };
    await at.report([], [github, main]);
    const asked = await at.remove({ kind: "github", name: undefined });
    const loginId = asked.item["login_id"] as string;
    expect(asked).toMatchObject({ ok: true, item: { state: "requested" } });
    expect(await at.handed()).toEqual([{ login_id: loginId, kind: "github", name: null, state: "requested", sealed: null, removal: true }]);
    expect((await at.get()).item).toMatchObject({ logins: [{ login_id: loginId, removal: true, state: "requested" }] });
    expect(await at.report([{ login_id: loginId, kind: "succeeded" }], [{ ...github, state: "unset" }, main])).toEqual(["recorded"]);
    expect((await at.get()).item).toMatchObject({ statuses: [{ kind: "github", state: "unset" }, { kind: "claude", name: "main" }], logins: [{ removal: true, state: "succeeded" }] });
    expect(await at.handed()).toEqual([]);
  });

  it("GitHub に workflow の権限が無いという知らせを、フロントへ返す（#781）", async () => {
    const at = setup();
    const github = { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null };
    await at.report([], [{ ...github, workflow_missing: true }]);
    expect((await at.get()).item["statuses"]).toEqual([{ ...github, workflow_missing: true }]);
  });

  it("外す指示の間は同じ相手のログインも外す指示も始められず、外す指示は取り消せない。名前の無い Claude アカウントは断る", async () => {
    const at = setup();
    const asked = await at.remove();
    expect(await at.create()).toEqual(refusal(409, "login_in_progress"));
    expect(await at.remove()).toEqual(refusal(409, "login_in_progress"));
    expect(await at.cancel(asked.item["login_id"] as string)).toEqual(refusal(409, "login_closed"));
    expect(await at.remove({ name: undefined })).toEqual(refusal(400, "auth_name_required"));
  });

  it("外す指示と取り消しを、受けられない前の nd ランタイムには渡さない", async () => {
    const at = setup();
    const { loginId } = await at.waiting();
    await at.cancel(loginId);
    await at.remove({ name: "sub" });
    expect(await at.listed(false)).toEqual({ logins: [] });
  });

  it("使うセッションが動いていて外せなかったことを、フロントに出す", async () => {
    const at = setup();
    const asked = await at.remove();
    await at.report([{ login_id: asked.item["login_id"] as string, kind: "failed", problem: "account_in_use" }]);
    expect((await at.get()).item).toMatchObject({ logins: [{ removal: true, state: "failed", problem: "account_in_use" }] });
  });
});

describe("持ち主だけ", () => {
  it("ほかの人は、始める・渡す・取り消すができず、状態も読めない", async () => {
    const at = setup();
    const { loginId, key } = await at.waiting();
    await at.report([], [{ kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null }]);
    const sealed = await sealCode(key.publicKey, PLAIN);
    expect(await at.get(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.create({}, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.code(loginId, sealed, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.cancel(loginId, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.remove({}, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.handed()).toMatchObject([]);
    expect((await at.get()).item).toMatchObject({ logins: [{ state: "waiting" }] });
  });

  it("委任（AI の道具）は、持ち主の委任でも読めず、書けない", async () => {
    const at = setup();
    await at.create();
    expect(await at.get(delegation(OWNER))).not.toMatchObject({ ok: true });
    expect(await at.create({ name: "sub" }, delegation(OWNER))).not.toMatchObject({ ok: true });
    expect(await at.remove({ name: "sub" }, delegation(OWNER))).not.toMatchObject({ ok: true });
  });
});

describe("この PC では使わない（#896）", () => {
  const SUB = { kind: "claude", name: "sub" };
  const CODEX = { kind: "codex", name: null };

  it("種類と Claude アカウントの名前ごとに印を付け、「使う」に戻すとその印だけが消える", async () => {
    const at = setup();
    expect((await at.get()).item).toMatchObject({ unused: [] });
    expect(await at.setUnused()).toEqual({ ok: true, item: { machine_id: MCH, unused: [SUB] } });
    await at.setUnused({ kind: "codex", name: undefined });
    // 同じ認証にもう一度付けても増えない
    await at.setUnused();
    expect((await at.get()).item["unused"]).toEqual([CODEX, SUB]);
    await at.setUnused({ unused: false });
    expect((await at.get()).item["unused"]).toEqual([CODEX]);
  });

  it("印は PC ごとに持ち、マシンの状態の知らせでは消えない", async () => {
    const at = setup();
    await at.setUnused();
    await at.report([], [{ kind: "claude", name: "sub", state: "relogin", usage_percent: null, resets_at: null }]);
    expect((await at.get()).item["unused"]).toEqual([SUB]);
    expect((await at.read(human(OWNER), "ndf_auths.get", { machine_id: MCH2 })).item["unused"]).toEqual([]);
  });

  it("GitHub と、名前の無い Claude アカウントは断り、印を残さない", async () => {
    const at = setup();
    expect(await at.setUnused({ kind: "github", name: undefined })).toMatchObject({ ok: false, status: 400 });
    expect(await at.setUnused({ name: undefined })).toEqual(refusal(400, "auth_name_required"));
    expect((await at.get()).item["unused"]).toEqual([]);
  });

  it("ほかの人と、持ち主の委任は、印を読むのも書くのも 404", async () => {
    const at = setup();
    await at.setUnused();
    for (const principal of [human(MEMBER), delegation(OWNER)]) {
      expect(await at.get(principal)).toEqual(NOT_FOUND);
      expect(await at.setUnused({ unused: false }, principal)).toEqual(NOT_FOUND);
    }
    expect((await at.get()).item["unused"]).toEqual([SUB]);
  });
});

describe("マシンとの受け渡し", () => {
  it("状態と合わない知らせ・無いログインの知らせは closed で返し、同じ知らせの 2 回目は書かずに recorded", async () => {
    const at = setup();
    const { loginId } = await at.waiting();
    expect(await at.report([{ login_id: loginId, kind: "received" }])).toEqual(["closed"]);
    expect(await at.report([{ login_id: `aul_${uuid(0x99)}`, kind: "succeeded" }])).toEqual(["closed"]);
    expect(await at.report([{ login_id: loginId, kind: "waiting", url: URL_, user_code: null, public_key: null }])).toEqual(["recorded"]);
    expect(await at.report([{ login_id: loginId, kind: "failed", problem: "cli_failed" }])).toEqual(["recorded"]);
    expect(await at.report([{ login_id: loginId, kind: "failed", problem: "cli_failed" }])).toEqual(["recorded"]);
    expect(await at.report([{ login_id: loginId, kind: "succeeded" }])).toEqual(["closed"]);
    expect(await authReportsCreate(at.db, MCH, { reports: [] }, at.now.ms)).toBeNull();
  });

  it("HTTP の経路で、ハートビートがログインを知らせ、マシンが受け取り、知らせを返す", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({}, e.key) });
    expect(first.statusCode).toBe(200);
    const token = bodyOf(first)["token"] as string;
    const listed = await send(e, { path: "/v1/machine/auth_logins/list", body: { removals: true }, token, nonce: serverNonceOf(first) });
    expect([listed.statusCode, bodyOf(listed)["logins"], bodyOf(listed)["cancelled"]]).toEqual([200, [], []]);
    const reported = await send(e, { path: "/v1/machine/auth_reports/create", body: { reports: [{ login_id: `aul_${uuid(1)}`, kind: "succeeded" }] }, token, nonce: serverNonceOf(listed) });
    expect([reported.statusCode, bodyOf(reported)["results"]]).toEqual([200, ["closed"]]);
    const invalid = await send(e, { path: "/v1/machine/auth_reports/create", body: { reports: [] }, token, nonce: serverNonceOf(reported) });
    expect(invalid.statusCode).toBe(400);
  });
});

// NOTE: 現状固定（#801 のリファクタリングの前に、ログインの状態ごとに、マシンの知らせを当てた結果を固定する）。根拠は仕様でなく今の出力
describe("ログインの状態と知らせの組み合わせ（現状固定）", () => {
  const STATES = ["requested", "removal", "preparing", "waiting", "sent", "received", "succeeded", "failed", "cancelled", "stopped"] as const;
  const REPORTS: Record<string, (loginId: string, publicKey?: string) => object> = {
    preparing_image: (loginId) => ({ login_id: loginId, kind: "preparing", phase: "image", steps: { step: 1, total: 2 } }),
    preparing_starting: (loginId) => ({ login_id: loginId, kind: "preparing", phase: "starting", steps: null }),
    waiting_sealed: (loginId, publicKey) => ({ login_id: loginId, kind: "waiting", url: URL_, user_code: null, public_key: publicKey }),
    waiting_device: (loginId) => ({ login_id: loginId, kind: "waiting", url: URL_, user_code: "ABCD-1234", public_key: null }),
    received: (loginId) => ({ login_id: loginId, kind: "received" }),
    succeeded: (loginId) => ({ login_id: loginId, kind: "succeeded" }),
    failed: (loginId) => ({ login_id: loginId, kind: "failed", problem: "cli_failed" }),
    failed_cancelled: (loginId) => ({ login_id: loginId, kind: "failed", problem: "cancelled" }),
  };
  // 状態 name のログインを作り、その ID を返す
  const prepare = async (at: ReturnType<typeof setup>, name: (typeof STATES)[number]): Promise<string> => {
    if (name === "removal") return (await at.remove()).item["login_id"] as string;
    const created = await at.create();
    const loginId = created.item["login_id"] as string;
    if (name === "requested") return loginId;
    if (name === "preparing") {
      await at.report([REPORTS["preparing_image"]!(loginId)]);
      return loginId;
    }
    if (name === "cancelled" || name === "stopped") {
      await at.cancel(loginId);
      if (name === "stopped") await at.report([REPORTS["failed_cancelled"]!(loginId)]);
      return loginId;
    }
    const key = await createOpeningKey();
    await at.report([{ login_id: loginId, kind: "waiting", url: URL_, user_code: null, public_key: key.publicKey }]);
    if (name === "waiting") return loginId;
    if (name === "failed") {
      await at.report([REPORTS["failed"]!(loginId)]);
      return loginId;
    }
    await at.code(loginId, await sealCode(key.publicKey, PLAIN));
    if (name === "sent") return loginId;
    await at.report([REPORTS["received"]!(loginId)]);
    if (name === "received") return loginId;
    await at.report([REPORTS["succeeded"]!(loginId)]);
    return loginId;
  };
  const rowOf = (at: ReturnType<typeof setup>, loginId: string) => {
    const row = at.table.rows("local").find((r) => r["login_id"] === loginId)!;
    const { state, problem, stopped, phase, build_steps, image_started_at, phase_reported_at, expire_at, url, user_code, public_key, sealed } = row as Record<string, unknown>;
    return { state, problem, stopped, phase, build_steps, image_started_at, phase_reported_at, expire_at, url, user_code, public_key: public_key === undefined || public_key === null ? public_key : "set", sealed: sealed === undefined || sealed === null ? sealed : "set" };
  };

  it("各状態に各知らせを当てた結果と、行の変わり方", async () => {
    const out: Record<string, unknown> = {};
    const { publicKey } = await createOpeningKey();
    for (const state of STATES) {
      for (const [name, make] of Object.entries(REPORTS)) {
        const at = setup();
        const loginId = await prepare(at, state);
        at.now.ms += 1_000;
        const before = rowOf(at, loginId);
        const result = await at.report([make(loginId, publicKey)]);
        const after = rowOf(at, loginId);
        const changed = Object.fromEntries(Object.entries(after).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify((before as Record<string, unknown>)[k])));
        out[`${state} <- ${name}`] = [before.state, result?.[0], changed];
      }
    }
    expect(out).toEqual({
      "requested <- preparing_image": ["requested", "recorded", {"phase": "image", "build_steps": {"step": 1, "total": 2}, "image_started_at": "2026-12-10T03:04:06.000Z", "phase_reported_at": "2026-12-10T03:04:06.000Z", "expire_at": 1796872446}],
      "requested <- preparing_starting": ["requested", "recorded", {"phase": "starting", "build_steps": null, "phase_reported_at": "2026-12-10T03:04:06.000Z", "expire_at": 1796872446}],
      "requested <- waiting_sealed": ["requested", "recorded", {"state": "waiting", "expire_at": 1796872446, "url": "https://claude.example.com/oauth/authorize?code=true", "public_key": "set"}],
      "requested <- waiting_device": ["requested", "closed", {}],
      "requested <- received": ["requested", "closed", {}],
      "requested <- succeeded": ["requested", "closed", {}],
      "requested <- failed": ["requested", "recorded", {"state": "failed", "problem": "cli_failed"}],
      "requested <- failed_cancelled": ["requested", "recorded", {"state": "failed", "problem": "cancelled"}],
      "removal <- preparing_image": ["requested", "closed", {}],
      "removal <- preparing_starting": ["requested", "closed", {}],
      "removal <- waiting_sealed": ["requested", "closed", {}],
      "removal <- waiting_device": ["requested", "closed", {}],
      "removal <- received": ["requested", "closed", {}],
      "removal <- succeeded": ["requested", "recorded", {"state": "succeeded"}],
      "removal <- failed": ["requested", "recorded", {"state": "failed", "problem": "cli_failed"}],
      "removal <- failed_cancelled": ["requested", "recorded", {"state": "failed", "problem": "cancelled"}],
      "preparing <- preparing_image": ["requested", "recorded", {"phase_reported_at": "2026-12-10T03:04:06.000Z", "expire_at": 1796872446}],
      "preparing <- preparing_starting": ["requested", "recorded", {"phase": "starting", "build_steps": null, "phase_reported_at": "2026-12-10T03:04:06.000Z", "expire_at": 1796872446}],
      "preparing <- waiting_sealed": ["requested", "recorded", {"state": "waiting", "expire_at": 1796872446, "url": "https://claude.example.com/oauth/authorize?code=true", "public_key": "set"}],
      "preparing <- waiting_device": ["requested", "closed", {}],
      "preparing <- received": ["requested", "closed", {}],
      "preparing <- succeeded": ["requested", "closed", {}],
      "preparing <- failed": ["requested", "recorded", {"state": "failed", "problem": "cli_failed"}],
      "preparing <- failed_cancelled": ["requested", "recorded", {"state": "failed", "problem": "cancelled"}],
      "waiting <- preparing_image": ["waiting", "recorded", {}],
      "waiting <- preparing_starting": ["waiting", "recorded", {}],
      "waiting <- waiting_sealed": ["waiting", "recorded", {}],
      "waiting <- waiting_device": ["waiting", "recorded", {}],
      "waiting <- received": ["waiting", "closed", {}],
      "waiting <- succeeded": ["waiting", "recorded", {"state": "succeeded"}],
      "waiting <- failed": ["waiting", "recorded", {"state": "failed", "problem": "cli_failed"}],
      "waiting <- failed_cancelled": ["waiting", "recorded", {"state": "failed", "problem": "cancelled"}],
      "sent <- preparing_image": ["sent", "recorded", {}],
      "sent <- preparing_starting": ["sent", "recorded", {}],
      "sent <- waiting_sealed": ["sent", "closed", {}],
      "sent <- waiting_device": ["sent", "closed", {}],
      "sent <- received": ["sent", "recorded", {"state": "received", "sealed": null}],
      "sent <- succeeded": ["sent", "closed", {}],
      "sent <- failed": ["sent", "recorded", {"state": "failed", "problem": "cli_failed", "sealed": null}],
      "sent <- failed_cancelled": ["sent", "recorded", {"state": "failed", "problem": "cancelled", "sealed": null}],
      "received <- preparing_image": ["received", "recorded", {}],
      "received <- preparing_starting": ["received", "recorded", {}],
      "received <- waiting_sealed": ["received", "closed", {}],
      "received <- waiting_device": ["received", "closed", {}],
      "received <- received": ["received", "recorded", {}],
      "received <- succeeded": ["received", "recorded", {"state": "succeeded"}],
      "received <- failed": ["received", "recorded", {"state": "failed", "problem": "cli_failed"}],
      "received <- failed_cancelled": ["received", "recorded", {"state": "failed", "problem": "cancelled"}],
      "succeeded <- preparing_image": ["succeeded", "closed", {}],
      "succeeded <- preparing_starting": ["succeeded", "closed", {}],
      "succeeded <- waiting_sealed": ["succeeded", "closed", {}],
      "succeeded <- waiting_device": ["succeeded", "closed", {}],
      "succeeded <- received": ["succeeded", "closed", {}],
      "succeeded <- succeeded": ["succeeded", "recorded", {}],
      "succeeded <- failed": ["succeeded", "closed", {}],
      "succeeded <- failed_cancelled": ["succeeded", "closed", {}],
      "failed <- preparing_image": ["failed", "closed", {}],
      "failed <- preparing_starting": ["failed", "closed", {}],
      "failed <- waiting_sealed": ["failed", "closed", {}],
      "failed <- waiting_device": ["failed", "closed", {}],
      "failed <- received": ["failed", "closed", {}],
      "failed <- succeeded": ["failed", "closed", {}],
      "failed <- failed": ["failed", "recorded", {}],
      "failed <- failed_cancelled": ["failed", "recorded", {}],
      "cancelled <- preparing_image": ["failed", "closed", {}],
      "cancelled <- preparing_starting": ["failed", "closed", {}],
      "cancelled <- waiting_sealed": ["failed", "closed", {}],
      "cancelled <- waiting_device": ["failed", "closed", {}],
      "cancelled <- received": ["failed", "closed", {}],
      "cancelled <- succeeded": ["failed", "closed", {}],
      "cancelled <- failed": ["failed", "recorded", {}],
      "cancelled <- failed_cancelled": ["failed", "recorded", {"stopped": true}],
      "stopped <- preparing_image": ["failed", "closed", {}],
      "stopped <- preparing_starting": ["failed", "closed", {}],
      "stopped <- waiting_sealed": ["failed", "closed", {}],
      "stopped <- waiting_device": ["failed", "closed", {}],
      "stopped <- received": ["failed", "closed", {}],
      "stopped <- succeeded": ["failed", "closed", {}],
      "stopped <- failed": ["failed", "recorded", {}],
      "stopped <- failed_cancelled": ["failed", "recorded", {}],
    });
  });
});
