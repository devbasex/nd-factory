import { writeRow } from "@nd-factory/contracts/row-codec";
import { mfaConfirmationCodec, mfaMethodCodec, mfaSummaryCodec } from "@nd-factory/contracts/rows/mfa";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { SECRET_VIEWS_MAX, SECRET_VIEWS_WINDOW_MS, secretViewsKey } from "@nd-factory/contracts/rows/secrets";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import type { Principal } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { SECRET_VIEW_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { ROW_CASES } from "../../../../packages/contracts/test/fixtures/rows.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope, defaultApiDeps } from "../../src/entries/api-fn.ts";
import { secretViewDeps } from "../../src/entries/secret-view-fn.ts";
import { isSignInConnected } from "../../src/modules/local/browser-connections.ts";
import { createStepUpPorts } from "../../src/modules/mfa/index.ts";
import { featureFlagsOf } from "../../src/modules/saas/index.ts";
import { createSecretDecryptor, createSecretEncryptor, type SecretDecryptor } from "../../src/modules/secrets/encrypt.ts";
import { createSecretViewHandlers } from "../../src/modules/secrets/view.ts";
import { fakeKms } from "./fake-kms.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, type Result, T0, TEAM, uuid, world } from "./world.ts";

// 登録済みのシークレットの値の表示（#4175。docs/nd-factory/secret-view.md）。値の表示の関数と同じ部品を、その関数に許したテーブルと操作だけを通す Db の上で動かす

type Human = Extract<Principal, { kind: "human" }>;
const [ME, HIM, OUT] = [human(OWNER), human(MEMBER), human(OUTSIDER)] as [Human, Human, Human];
const VALUE = "acme-registry-value-1";
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const MINE = { holder: "user" };
const IN_PROJECT = { holder: "project", project_id: PRJ };
const IN_TEAM = { holder: "team", team_id: TEAM };
const HOLDERS = [["利用者", MINE], ["プロジェクト", IN_PROJECT], ["チーム", IN_TEAM]] as const;

type Options = { readonly isOn?: boolean; readonly decrypt?: SecretDecryptor; readonly failing?: (items: Parameters<Db["transactWrite"]>[0]) => boolean };

/** 追加認証を通したばかりのチームのオーナー（ME）がいる世界。view が値の表示の関数への 1 回の要求 */
function setup({ isOn = true, decrypt, failing = () => false }: Options = {}) {
  const lines: string[] = [];
  const kms = fakeKms();
  const w = world({ encrypt: createSecretEncryptor("acme-key", kms.client), logSink: (line) => lines.push(line) });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mfa", on: isOn, updated_at: iso(T0) }));
  const granted = grantedDb(w.db, SECRET_VIEW_GRANTS);
  const db: Db = {
    ...granted,
    transactWrite: async (items) => {
      if (failing(items)) throw Object.assign(new Error("表に届かない"), { name: "AccessDeniedException" });
      return granted.transactWrite(items);
    },
  };
  const { clock, log } = w;
  const decrypted: string[] = [];
  const open = decrypt ?? createSecretDecryptor("acme-key", kms.client);
  const counted: SecretDecryptor = (sealed, ref) => (decrypted.push(ref.secret_id), open(sealed, ref));
  const stepUp = createStepUpPorts({ flags: featureFlagsOf(db, clock, log), db, clock, log, isBrowserConnected: (principal) => isSignInConnected(undefined, db, principal, w.now.ms) });
  const deps: DispatchDeps = { ...w.deps, db, scope: createApiScope(db), stepUp, handlers: createSecretViewHandlers(counted) };

  const confirm = (who: Human) => {
    const base = { schema_version: 1, version: 1, incarnation: INC, user_id: who.userId } as const;
    const method_id = `mfa_${uuid(0xa1)}`;
    w.table.seed("users", writeRow(mfaSummaryCodec, { ...base, method_count: 1, failed_codes: 0, codes_locked_until: null, recovery_code_hashes: [] }));
    w.table.seed("users", writeRow(mfaMethodCodec, { ...base, method_id, name: "Mac の Chrome", created_at: iso(T0), last_used_at: null, credential: { kind: "passkey", credential_id: "EXAMPLE", public_key: "EXAMPLE", sign_count: 0, host: "app.example.com" } }));
    w.table.seed("users", writeRow(mfaConfirmationCodec, { ...base, cognito_sub: who.cognitoSub, session_id: who.sessionId, method_id, last_critical_at: iso(w.now.ms), expire_at: Math.floor((w.now.ms + STEP_UP_LIFETIME_MS) / 1000) }));
  };
  confirm(ME);

  const send = async (who: Principal, items: readonly object[]) => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation: "secret_values.get", token: null, principal: who, items, requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return (result.kind === "items" ? result.items[0] : result) as Result & { retry_at?: string };
  };
  const view = (who: Principal, holder: object, secret_id: string) => send(who, [{ ...holder, secret_id }]);
  let names = 0;
  const secret = async (holder: object, value = VALUE, who: Principal = ME) => {
    const made = await w.call(who, "secrets.create", { ...holder, name: `NPM_TOKEN_${(names += 1)}`, kind: "env", delivery: "always", description: "社内のレジストリ", ...("project_id" in holder ? {} : { project_ids: [PRJ] }), value });
    return made.item["secret_id"] as string;
  };
  const views = () => w.table.rows("audit").filter((row) => row["secret_view"] !== undefined);
  return { ...w, lines, decrypted, confirm, send, view, secret, views };
}

describe("値を返す相手", () => {
  it.each(HOLDERS)("%s の置き場の値を、追加認証を通した書き換えられる人へ、読んだ時の版と一緒に返す", async (_label, holder) => {
    const w = setup();
    const secret_id = await w.secret(holder);
    expect(await w.view(ME, holder, secret_id)).toEqual({ ok: true, item: { secret_id, value: VALUE, version: 1 } });
    const changed = await w.read(ME, "secrets.update", { ...holder, secret_id, value: "acme-next", version: 1 });
    expect(changed.ok).toBe(true);
    expect((await w.view(ME, holder, secret_id)).item).toEqual({ secret_id, value: "acme-next", version: 2 });
  });

  it("追加認証を保つ間は、別のシークレットも続けて返し、2 時間たつとまた断る", async () => {
    const w = setup();
    const [first, second] = [await w.secret(MINE), await w.secret(IN_TEAM, "acme-other")];
    expect((await w.view(ME, MINE, first)).ok).toBe(true);
    w.now.ms += 119 * MINUTE;
    expect((await w.view(ME, IN_TEAM, second)).item["value"]).toBe("acme-other");
    w.now.ms += 120 * MINUTE;
    expect(await w.view(ME, IN_TEAM, second)).toMatchObject({ status: 403, reason: "step_up_required" });
  });

  it.each(HOLDERS)("%s の置き場の値を、追加認証を通していないサインインには、シークレットの有無も明かさずに断る", async (_label, holder) => {
    const w = setup();
    const secret_id = await w.secret(holder);
    const other = { ...ME, sessionId: "session-2" };
    const refused = await w.view(other, holder, secret_id);
    expect(refused).toMatchObject({ status: 403, reason: "step_up_required" });
    expect(await w.view(other, holder, `sec_${uuid(0xfff)}`)).toEqual(refused);
    expect(w.decrypted).toEqual([]);
  });

  it("書き換えられない人には、追加認証を通しても返さない", async () => {
    const w = setup();
    const [inTeam, inProject, mine] = [await w.secret(IN_TEAM), await w.secret(IN_PROJECT), await w.secret(MINE)];
    for (const who of [HIM, OUT]) w.confirm(who);
    for (const [holder, id] of [[IN_TEAM, inTeam], [IN_PROJECT, inProject]] as const) {
      expect(await w.view(HIM, holder, id)).toEqual(refusal(403, "role_insufficient"));
      expect(await w.view(OUT, holder, id)).toEqual(refusal(404, "not_found"));
    }
    expect(await w.view(HIM, MINE, mine)).toEqual(refusal(404, "not_found"));
    expect(w.decrypted).toEqual([]);
    expect(w.views()).toEqual([]);
  });

  it.each<[string, Principal, string]>([
    ["委任", delegation(OWNER), "human_only"],
    ["ミッション", mission(OWNER), "human_only"],
    ["つないだタブ", { ...mission(OWNER), isTab: true } as Principal, "human_only"],
    ["開発者モードでつないだタブ", { ...ME, developer: { kind: "agent", connectionId: `bcn_${uuid(1)}` as Id<"bcn">, sessionId: `ses_${uuid(0x51)}` as Id<"ses"> } }, "human_only"],
    ["マシン", { kind: "machine", userId: OWNER, machineId: MCH } as Principal, "scope_insufficient"],
  ])("%s の証明には、本人が追加認証を保つ間でも返さない", async (_label, who, reason) => {
    const w = setup();
    const secret_id = await w.secret(MINE);
    expect(await w.view(who, MINE, secret_id)).toMatchObject({ status: 403, reason });
    expect(w.decrypted).toEqual([]);
  });

  it("つないだ Chrome と同じサインインの要求には、追加認証を保つ間でも返さない", async () => {
    const w = setup();
    const secret_id = await w.secret(MINE);
    const { sample, keyOf } = ROW_CASES["browser_connection"]!;
    const row = sample as Record<string, unknown>;
    const open = { ...row, user_id: OWNER, machine_id: MCH, state: "open", expire_at: Math.floor(T0 / 1000) + 86_400, link: { ...(row["link"] as object), cognito_sub: ME.cognitoSub, login_session_id: ME.sessionId } };
    w.table.seed("local", { ...open, ...keyOf(open as never) });
    expect(await w.view(ME, MINE, secret_id)).toMatchObject({ status: 403, reason: "browser_connected" });
    expect(w.decrypted).toEqual([]);
  });

  it("トグル mfa が Off の間は、追加認証を通していても 404 で断る", async () => {
    const w = setup({ isOn: false });
    expect(await w.view(ME, MINE, await w.secret(MINE))).toEqual(refusal(404, "feature_disabled"));
    expect(w.decrypted).toEqual([]);
  });

  it.each([["プロジェクト", IN_PROJECT], ["チーム", IN_TEAM]] as const)("%s の置き場の、ほかのオーナーが前から登録していた値も、オーナーが読める", async (_label, holder) => {
    const w = setup();
    const secret_id = await w.secret(holder);
    const stored = w.table.rows("secrets").find((row) => row["sk"] === `SECRET#${secret_id}`)!;
    // この機能や、ツールと日時の列より前に書いた行
    const { tool: _tool, value_updated_at: _updated, created_at: _created, ...before } = stored;
    w.table.seed("secrets", { ...before, schema_version: 1 } as never);
    w.seat(TEAM, MEMBER, "owner");
    w.confirm(HIM);
    expect((await w.view(HIM, holder, secret_id)).item["value"]).toBe(VALUE);
  });

  it("別のチームへ移したプロジェクトの、前のチームが登録した値は、移した先のオーナーにも前のオーナーにも無いものとして断る", async () => {
    const w = setup();
    const secret_id = await w.secret(IN_PROJECT);
    w.project(PRJ, OTHER_TEAM);
    w.confirm(OUT);
    for (const who of [OUT, ME]) expect(await w.view(who, IN_PROJECT, secret_id)).toEqual(refusal(404, "not_found"));
    expect(w.decrypted).toEqual([]);
  });

  it("値が未登録のものと、無いシークレットは、回数に数えずに断る", async () => {
    const w = setup();
    const made = await w.call(ME, "secrets.create", { ...IN_PROJECT, name: "ACME_API_KEY", kind: "env", delivery: "always", description: "社内の API" });
    for (const secret_id of [made.item["secret_id"] as string, `sec_${uuid(0xfff)}`]) expect(await w.view(ME, IN_PROJECT, secret_id)).toEqual(refusal(404, "not_found"));
    expect(w.table.row("users", secretViewsKey({ user_id: OWNER }))).toBeUndefined();
  });

  it("1 回の要求で受けるのは 1 件だけ", async () => {
    const w = setup();
    const ids = [await w.secret(MINE), await w.secret(MINE)];
    expect(await w.send(ME, ids.map((secret_id) => ({ ...MINE, secret_id })))).toMatchObject({ status: 400, reason: "too_many_items", capacity: { now: 2, limit: 1 } });
    expect(w.decrypted).toEqual([]);
  });
});

describe("値を残さない所", () => {
  it("返した値も、復号の失敗の文に入った値も、ログ・操作の記録・ほかの表・エラーに残らない", async () => {
    const w = setup();
    const secret_id = await w.secret(IN_TEAM);
    expect((await w.view(ME, IN_TEAM, secret_id)).ok).toBe(true);
    expect(w.lines.length).toBeGreaterThan(0);
    const broken = setup({ decrypt: async () => Promise.reject(new Error(`復号できない: ${VALUE}`)) });
    const refused = await broken.view(ME, IN_TEAM, await broken.secret(IN_TEAM));
    expect(refused).toMatchObject({ status: 503, reason: "unavailable" });
    expect(broken.views()).toEqual([]);
    for (const at of [w, broken]) {
      const kept = [...at.lines, ...(["audit", "users", "idempotency", "notices"] as const).flatMap((table) => at.table.rows(table).map((row) => JSON.stringify(row)))];
      expect(kept.filter((text) => text.includes(VALUE))).toEqual([]);
    }
    expect(JSON.stringify(refused)).not.toContain(VALUE);
  });

  it("値を見る前に返すものは、値の長さや行数で変わらない", async () => {
    const w = setup();
    const values = ["a", "b".repeat(4_000), "c\n".repeat(500)];
    const ids: string[] = [];
    for (const value of values) ids.push(await w.secret(MINE, value));
    const listed = (await w.read(ME, "secrets.list", MINE)).items.map(({ secret_id: _id, name: _name, ...rest }) => rest);
    expect(listed).toHaveLength(values.length);
    for (const row of listed) expect(row).toEqual(listed[0]);
    const refused = [];
    for (const id of ids) refused.push(await w.view({ ...ME, sessionId: "session-2" }, MINE, id));
    for (const one of refused) expect(one).toEqual(refused[0]);
  });
});

describe("操作の記録", () => {
  it.each([
    ["利用者", MINE, `USER#${OWNER}`, undefined],
    ["プロジェクト", IN_PROJECT, `PROJECT#${PRJ}`, TEAM],
    ["チーム", IN_TEAM, `TEAM#${TEAM}`, TEAM],
  ] as const)("%s の置き場の値を見ると、人・日時・シークレットの名前を 1 件ずつ残す", async (_label, holder, pk, team_id) => {
    const w = setup();
    const secret_id = await w.secret(holder);
    await w.view(ME, holder, secret_id);
    w.now.ms += 1_000;
    await w.view(ME, holder, secret_id);
    const expected = (ms: number) => ({ pk, at: iso(ms), operation: "secret_values.get", actor: { kind: "human", user_id: OWNER }, secret_view: { name: "NPM_TOKEN_1", ...(team_id === undefined ? {} : { team_id }) } });
    expect(w.views()).toMatchObject([expected(T0), expected(T0 + 1_000)]);
    expect(w.views()[0]!["target_ids"]).toContain(secret_id);
  });

  it.each([["プロジェクト", IN_PROJECT, { team_id: TEAM, project_id: PRJ }], ["チーム", IN_TEAM, { team_id: TEAM }]] as const)("%s の置き場の記録を、チームのほかのオーナーが監査ログで読め、通知は出ない", async (_label, holder, place) => {
    const w = setup();
    w.seat(TEAM, MEMBER, "owner");
    const secret_id = await w.secret(holder);
    const notices = w.table.rows("notices").length;
    await w.view(ME, holder, secret_id);
    const { items } = await w.read(HIM, "audit_records.list", place);
    expect(items.filter((item) => item["operation"] === "secret_values.get")).toMatchObject([{ occurred_at: iso(T0), actor: { kind: "human", user_id: OWNER }, target: expect.any(String), secret_name: "NPM_TOKEN_1" }]);
    expect(w.table.rows("notices")).toHaveLength(notices);
  });

  it("記録を書けないときは、値を返さず、回数も進めない", async () => {
    const w = setup({ failing: (items) => items.some(({ table }) => table === "audit") });
    const refused = await w.view(ME, IN_TEAM, await w.secret(IN_TEAM));
    expect(refused).toMatchObject({ status: 503 });
    expect(JSON.stringify(refused)).not.toContain(VALUE);
    expect(w.table.row("users", secretViewsKey({ user_id: OWNER }))).toBeUndefined();
  });
});

describe("回数の上限", () => {
  it("置き場とサインインを替えても直近の 10 分で合わせて 30 件までで、31 件目はまた表示できる時刻を添えて断り、時間がたてばまた返す", async () => {
    const w = setup();
    const other = { ...ME, sessionId: "session-2" };
    w.confirm(other);
    const places: readonly (readonly [object, string])[] = [[MINE, await w.secret(MINE)], [IN_PROJECT, await w.secret(IN_PROJECT)], [IN_TEAM, await w.secret(IN_TEAM)]];
    for (let n = 0; n < SECRET_VIEWS_MAX; n += 1) {
      expect((await w.view(n % 2 === 0 ? ME : other, ...places[n % 3]!)).ok, `${n + 1} 件目`).toBe(true);
      w.now.ms += 1_000;
    }
    const retry_at = iso(T0 + SECRET_VIEWS_WINDOW_MS);
    for (const [holder, id] of places) expect(await w.view(other, holder, id)).toEqual({ ...refusal(429, "too_many_requests"), retry_at });
    expect(w.views()).toHaveLength(SECRET_VIEWS_MAX);
    w.now.ms = Date.parse(retry_at) - 1;
    expect(await w.view(ME, ...places[0]!)).toMatchObject({ reason: "too_many_requests" });
    w.now.ms += 1;
    expect((await w.view(ME, ...places[0]!)).ok).toBe(true);
    // 空いたのは 1 件分だけ
    expect(await w.view(ME, ...places[0]!)).toMatchObject({ reason: "too_many_requests", retry_at: iso(T0 + 1_000 + SECRET_VIEWS_WINDOW_MS) });
  });

  it("同時に送っても 30 件を超えず、超えた分には時刻を添える", async () => {
    const w = setup();
    const secret_id = await w.secret(MINE);
    for (let n = 1; n < SECRET_VIEWS_MAX; n += 1) await w.view(ME, MINE, secret_id);
    const results = await Promise.all([w.view(ME, MINE, secret_id), w.view(ME, MINE, secret_id)]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.find(({ ok }) => !ok)).toEqual({ ...refusal(429, "too_many_requests"), retry_at: iso(T0 + SECRET_VIEWS_WINDOW_MS) });
    expect(w.views()).toHaveLength(SECRET_VIEWS_MAX);
  });
});

describe("値の表示の関数の起点", () => {
  it("受ける操作は値の表示だけで、api-fn はその操作を持たない", () => {
    const deps = secretViewDeps({});
    expect(Object.keys(deps.handlers)).toEqual(["secret_values.get"]);
    expect(deps.machine).toBeUndefined();
    expect(defaultApiDeps({}).handlers).not.toHaveProperty("secret_values.get");
  });
});
