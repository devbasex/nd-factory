import { describe, expect, it } from "vitest";
import { actorOfCreatedUser, AuditUnavailableError, appendAudit, auditItem, isAuditKept, type AuditEntry } from "../src/audit.ts";
import type { Principal } from "../src/auth/authenticate.ts";
import { createClock } from "../src/clock.ts";
import { putIfAbsent, WriteUnavailableError, writeAtomically } from "../src/conditional-write.ts";
import { leakedSecrets, SECRET_SAMPLES } from "./fixtures/secrets.ts";
import { projectsGet, projectsRename, sessionsCreate, reportsCreate } from "./fixtures/operations.ts";
import { fakeTable } from "./fakes/table.ts";

// DynamoDB は呼ばない。記録の行は偽の表へ書き、行の中身を照らす

const AT = "2026-11-21T03:04:05.678Z";
const clock = createClock(() => Date.parse(AT));

const USER = "usr_01890a5d-ac96-774b-bcce-b302099a8057";
const PROJECT = "prj_01890a5d-ac96-774b-bcce-b302099a8058";
const AUDIT = "aud_01890a5d-ac96-774b-bcce-b302099a805a";

const human: Principal = { kind: "human", userId: USER, cognitoSub: "cognito-sub-1", sessionId: "session-1", boundAuthTime: "2026-11-20T00:00:00.000Z", authTime: 1_795_000_000 };

// まだ利用者へ結んでいない人（sessions.create の初回）
const newcomer: Principal = {
  kind: "newcomer",
  login: { cognitoSub: "cognito-sub-new", username: "google_cognito-sub-new", sessionId: "session-new", idp: "google", subject: "g-subject-new", authTime: 0, accountLabel: null, emailVerified: false },
};
const newcomerEntry = (over: Partial<AuditEntry> = {}): AuditEntry =>
  entry({ actor: { principal: newcomer, mcpClientName: null }, operation: "sessions.create", targetIds: {}, projectId: null, ...over });
const NEWCOMER_VALUES = ["cognito-sub-new", "google_cognito-sub-new", "session-new", "g-subject-new"];

const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  auditId: AUDIT,
  requestId: "req-1",
  at: AT,
  actor: { principal: human, mcpClientName: null },
  channel: "screen",
  operation: "projects.rename",
  targetIds: { project_id: PROJECT },
  projectId: PROJECT,
  result: { outcome: "ok", status: 200, reasons: [] },
  itemIndex: 0,
  ...over,
});

describe("auditItem", () => {
  it("許した鍵だけを写した 1 行を、記録の表へ無いときだけ足す 1 件にする", () => {
    const item = auditItem(entry(), projectsRename, clock);
    expect(item).toMatchObject({ table: "audit", op: "put", condition: { kind: "not_exists", path: "pk" }, onConflict: "fail" });
    expect(item.item).toEqual({
      pk: `PROJECT#${PROJECT}`,
      sk: `${AT}#${AUDIT}#000`,
      schema_version: 1,
      audit_id: AUDIT,
      request_id: "req-1",
      at: AT,
      actor: { kind: "human", user_id: USER },
      channel: "screen",
      operation: "projects.rename",
      target_ids: [PROJECT],
      project_id: PROJECT,
      item_index: 0,
      result: { outcome: "ok", status: 200, reasons: [] },
      expire_at: Math.floor(Date.parse(AT) / 1000) + 90 * 86_400,
    });
  });

  it("要素の行も要約の行も、書いてから 90 日を期限にする", () => {
    const expireAt = Math.floor(Date.parse(AT) / 1000) + 90 * 86_400;
    expect(auditItem(entry(), projectsRename, clock).item).toMatchObject({ expire_at: expireAt });
    expect(auditItem(entry({ itemIndex: null }), projectsRename, clock).item).toMatchObject({ expire_at: expireAt });
  });

  it("要約の行は要素の番号を持たず、並びの鍵が要素の行と重ならない", () => {
    const summary = auditItem(entry({ itemIndex: null }), projectsRename, clock);
    expect(summary.item?.sk).toBe(`${AT}#${AUDIT}`);
    expect(summary.item).not.toHaveProperty("item_index");
    expect(summary.key).not.toEqual(auditItem(entry(), projectsRename, clock).key);
  });

  it("見られたプロジェクトが無ければ主体の区切り、主体の無い 401 は日ごとの区切り", () => {
    const pkOf = (e: AuditEntry) => auditItem(e, projectsRename, clock).item?.pk;
    expect(pkOf(entry({ projectId: null }))).toBe(`USER#${USER}`);
    expect(pkOf(entry({ projectId: null, actor: { principal: null, mcpClientName: null } }))).toBe("ANON#2026-11-21");
    expect(pkOf(entry({ projectId: null, actor: { principal: { kind: "machine", userId: USER, machineId: "mch_01890a5d-ac96-774b-bcce-b302099a805b" }, mcpClientName: null } }))).toBe(`USER#${USER}`);
  });

  it("主体の無い 401 の行は主体の種類を空にする", () => {
    const item = auditItem(entry({ projectId: null, itemIndex: null, operation: null, actor: { principal: null, mcpClientName: null }, result: { outcome: "rejected", status: 401, reasons: ["unauthorized"] } }), null, clock);
    expect(item.item).toMatchObject({ pk: "ANON#2026-11-21", actor: { kind: null }, operation: "", target_ids: [], result: { outcome: "rejected", status: 401, reasons: ["unauthorized"] } });
  });

  it("委任の行は委任の ID と MCP の名乗りを持ち、委任のクライアントの名前と委任の範囲を持たない", () => {
    const delegation: Principal = {
      kind: "delegation",
      userId: USER,
      delegationId: "dlg_01890a5d-ac96-774b-bcce-b302099a805c",
      scope: { projectIds: [PROJECT], operations: "run" },
      clientName: "acme-agent",
    };
    const item = auditItem(entry({ channel: "mcp", actor: { principal: delegation, mcpClientName: "acme-mcp" } }), projectsRename, clock);
    expect(item.item?.["actor"]).toEqual({ kind: "delegation", user_id: USER, delegation_id: "dlg_01890a5d-ac96-774b-bcce-b302099a805c", mcp_client_name: "acme-mcp" });
  });

  it("ミッションの証明の行は、利用者とミッションのセッションの ID を持ち、見られたプロジェクトが無ければ利用者の区切りへ置く", () => {
    const sessionId = "ses_01890a5d-ac96-774b-bcce-b302099a805d";
    const item = auditItem(entry({ channel: "api", projectId: null, actor: { principal: { kind: "mission", userId: USER, sessionId }, mcpClientName: null } }), projectsRename, clock);
    expect(item.item).toMatchObject({ pk: `USER#${USER}`, actor: { kind: "mission", user_id: USER, session_id: sessionId } });
  });

  // #150: 自由入力の名前に紛れた個人情報を記録に残さない
  it("委任のクライアントの名前がメールアドレスの形でも、記録の行に残らない", () => {
    const delegation: Principal = { kind: "delegation", userId: USER, delegationId: "dlg_01890a5d-ac96-774b-bcce-b302099a805c", scope: { projectIds: [PROJECT], operations: "run" }, clientName: "ops@example.com" };
    const item = auditItem(entry({ channel: "mcp", actor: { principal: delegation, mcpClientName: null } }), projectsRename, clock);
    expect(JSON.stringify(item)).not.toContain("ops@example.com");
  });

  it.each([
    ["メールアドレス", "ops@example.com"],
    ["空白を含む呼び名", "Taro Yamada"],
    ["英数字で始まらない", "-acme"],
    ["65 字", "a".repeat(65)],
    ["空", ""],
  ])("MCP の名乗りが形の外（%s）なら記録の行に写さない", (_label, value) => {
    const item = auditItem(entry({ channel: "mcp", actor: { principal: human, mcpClientName: value } }), projectsRename, clock);
    expect(item.item?.["actor"]).toEqual({ kind: "human", user_id: USER });
  });

  it.each(["acme-mcp", "acme.agent_2", "a".repeat(64)])("MCP の名乗りが形の中（%s）なら記録の行に写す", (value) => {
    const item = auditItem(entry({ channel: "mcp", actor: { principal: human, mcpClientName: value } }), projectsRename, clock);
    expect(item.item?.["actor"]).toEqual({ kind: "human", user_id: USER, mcp_client_name: value });
  });

  // 受け入れ条件 4（I9）: 秘密の形の値が記録の行に残らない
  it("本文・秘密・メールを渡しても行に残らない", () => {
    const targetIds = {
      project_id: PROJECT,
      name: "acme secret project",
      email: "ops@example.com",
      token: SECRET_SAMPLES["delegation_token"],
      body: { note: SECRET_SAMPLES["github_app_token"] },
    };
    const item = auditItem(entry({ targetIds, result: { outcome: "partial", status: 200, reasons: ["not_found", `bad ${SECRET_SAMPLES["github_app_token"]}`] } }), projectsRename, clock);
    const text = JSON.stringify(item);
    expect(leakedSecrets(text)).toEqual([]);
    expect(text).not.toContain("ops@example.com");
    expect(text).not.toContain("acme secret project");
    expect(item.item?.["target_ids"]).toEqual([PROJECT]);
    expect(item.item?.["result"]).toEqual({ outcome: "partial", status: 200, reasons: ["not_found"] });
  });

  it("許した鍵の欄に秘密の形の値を入れても写さない", () => {
    const item = auditItem(entry({ targetIds: { project_id: SECRET_SAMPLES["github_app_token"] } }), projectsRename, clock);
    expect(leakedSecrets(JSON.stringify(item))).toEqual([]);
    expect(item.item?.["target_ids"]).toEqual([]);
  });

  it.each([
    ["メールアドレス", "ops@example.com"],
    ["呼び名", "Taro Yamada"],
    ["IP アドレス", "203.0.113.7"],
    ["頭の無い UUIDv7", "01890a5d-ac96-774b-bcce-b302099a8058"],
    ["集まりに無い頭", "foo_01890a5d-ac96-774b-bcce-b302099a8058"],
    ["大文字の ID", PROJECT.toUpperCase()],
  ])("許した鍵の欄に ID の形でない値（%s）を入れても写さない", (_label, value) => {
    const item = auditItem(entry({ targetIds: { project_id: value } }), projectsRename, clock);
    expect(JSON.stringify(item.item?.["target_ids"])).not.toContain(value);
    expect(item.item?.["target_ids"]).toEqual([]);
  });

  it("許した鍵の配列は ID の形の要素だけを写す", () => {
    const MESSAGE = "msg_01890a5d-ac96-774b-bcce-b302099a805d";
    const item = auditItem(entry({ targetIds: { project_id: PROJECT, message_id: [MESSAGE, "ops@example.com", 42] } }), reportsCreate, clock);
    expect(item.item?.["target_ids"]).toEqual([PROJECT, MESSAGE]);
  });

  it("委任のクライアントの名前に秘密の形の値を入れても伏せる", () => {
    const delegation: Principal = { kind: "delegation", userId: USER, delegationId: "dlg_01890a5d-ac96-774b-bcce-b302099a805c", scope: { projectIds: [], operations: "read" }, clientName: SECRET_SAMPLES["jwt"] ?? "" };
    const item = auditItem(entry({ actor: { principal: delegation, mcpClientName: SECRET_SAMPLES["machine_token"] ?? "" } }), projectsGet, clock);
    expect(leakedSecrets(JSON.stringify(item))).toEqual([]);
  });

  it("まだ結んでいない人が利用者を作った要素と要約の行は、作った利用者の人の主体で本人の区切りへ置く", () => {
    const actor = actorOfCreatedUser({ principal: newcomer, mcpClientName: null }, USER);
    expect(actor.principal).toEqual({ kind: "human", userId: USER, cognitoSub: "cognito-sub-new", sessionId: "session-new", boundAuthTime: "1970-01-01T00:00:00.000Z", authTime: 0 });
    for (const itemIndex of [0, null]) {
      const item = auditItem(newcomerEntry({ actor, itemIndex }), sessionsCreate, clock).item;
      expect(item).toMatchObject({ pk: `USER#${USER}`, actor: { kind: "human", user_id: USER } });
      const text = JSON.stringify(item);
      for (const value of NEWCOMER_VALUES) expect(text).not.toContain(value);
    }
  });

  it("まだ結んでいない人の利用者を作らなかった行は、種類だけを持って主体の無い 401 と同じ区切りに置く", () => {
    const item = auditItem(newcomerEntry({ result: { outcome: "partial", status: 200, reasons: ["state_mismatch"] } }), sessionsCreate, clock).item;
    expect(item).toMatchObject({ pk: `ANON#${AT.slice(0, 10)}`, actor: { kind: "newcomer" } });
    const text = JSON.stringify(item);
    for (const value of NEWCOMER_VALUES) expect(text).not.toContain(value);
  });

  it("newcomer でない主体は actorOfCreatedUser で変えない", () => {
    const actor = { principal: human, mcpClientName: null };
    expect(actorOfCreatedUser(actor, "usr_01890a5d-ac96-774b-bcce-b302099a8099")).toBe(actor);
    const unknown = { principal: null, mcpClientName: null };
    expect(actorOfCreatedUser(unknown, USER)).toBe(unknown);
  });

  // 現状固定: 省ける事実は、渡したものだけが決まった名前の列になる
  const WAIT = "a".repeat(64);
  const SHA = "b".repeat(40);
  const SESSION = "ses_01890a5d-ac96-774b-bcce-b302099a8061";
  const setting = { scope: "repo", key: "queue", action: "change" } as const;
  it.each([
    ["owner_id", { ownerId: USER }, USER],
    ["setting", { setting }, setting],
    ["settings", { settings: [setting] }, [setting]],
    ["github", { github: { repository_id: null, kind: "push", outcome: "refused" } }, { repository_id: null, kind: "push", outcome: "refused" }],
    ["browser", { browser: { event: "connected", origins: ["https://example.com"], reason: null } }, { event: "connected", origins: ["https://example.com"], reason: null }],
    ["context_extension", { contextExtension: { wait_id: WAIT, answer: "extend" } }, { wait_id: WAIT, answer: "extend" }],
    ["connector", { connector: { connector: null, tool: null, outcome: "done" } }, { connector: null, tool: null, outcome: "done" }],
    ["placed_plugins", { placedPlugins: [{ session_id: SESSION, plugins: [] }] }, [{ session_id: SESSION, plugins: [] }]],
    ["plugin", { plugin: { name: "acme", repository: "acme/web", path: "plugins/acme", before_commit_sha: null, after_commit_sha: SHA } }, { name: "acme", repository: "acme/web", path: "plugins/acme", before_commit_sha: null, after_commit_sha: SHA }],
    ["mfa", { mfa: { event: "codes_locked" } }, { event: "codes_locked" }],
    ["feature", { feature: "session_move" }, "session_move"],
    ["saas", { saas: [{ kind: "owner", user_id: USER, action: "add" }] }, [{ kind: "owner", user_id: USER, action: "add" }]],
  ] as const)("事実の列 %s は、渡したときだけ足す", (column, over, value) => {
    const { pk: _pk, ...plain } = auditItem(entry(), projectsRename, clock).item!;
    const { pk: _with, ...row } = auditItem(entry(over as Partial<AuditEntry>), projectsRename, clock).item!;
    expect(row).toEqual({ ...plain, [column]: value });
  });

  it("SaaS 管理の変更の並びが空なら、列を持たない", () => {
    expect(auditItem(entry({ saas: [] }), projectsRename, clock)).toEqual(auditItem(entry(), projectsRename, clock));
  });

  it("UTC でない時刻と負の要素の番号は投げる", () => {
    expect(() => auditItem(entry({ at: "2026-11-21T12:04:05+09:00" }), projectsGet, clock)).toThrow();
    expect(() => auditItem(entry({ itemIndex: -1 }), projectsGet, clock)).toThrow();
  });
});

describe("シークレットの値の表示の記録（#3500）", () => {
  const TEAM = "team_01890a5d-ac96-774b-bcce-b302099a8064";

  it.each([
    ["利用者の置き場は、本人の区切り", { projectId: null, secretView: { name: "NPM_TOKEN" } }, `USER#${USER}`],
    ["プロジェクトの置き場は、プロジェクトの区切り", { projectId: PROJECT, secretView: { name: "NPM_TOKEN", team_id: TEAM } }, `PROJECT#${PROJECT}`],
    ["チームの置き場は、チームの区切り", { projectId: null, secretView: { name: "NPM_TOKEN", team_id: TEAM } }, `TEAM#${TEAM}`],
  ] as const)("名前と登録したチームを、伏せずに残す: %s", (_what, over, pk) => {
    expect(auditItem(entry(over), projectsGet, clock).item).toMatchObject({ pk, actor: { kind: "human", user_id: USER }, at: AT, secret_view: over.secretView });
  });

  it("名前の形でない値は、記録に書かずに断る", () => {
    expect(() => auditItem(entry({ secretView: { name: "ghp_value" } }), projectsGet, clock)).toThrow();
  });
});

describe("isAuditKept", () => {
  const READ = { access: "read", periodic: false } as const;
  const WRITE = { access: "write", periodic: false } as const;
  const PERIODIC = { access: "write", periodic: true } as const;
  const SES = "ses_01890a5d-ac96-774b-bcce-b302099a8060";
  const by = (principal: AuditEntry["actor"]["principal"], over: Partial<AuditEntry> = {}) => entry({ actor: { principal, mcpClientName: null }, itemIndex: null, ...over });
  const machine: Principal = { kind: "machine", userId: USER, machineId: "mch_01890a5d-ac96-774b-bcce-b302099a8061" };
  const delegation: Principal = { kind: "delegation", userId: USER, delegationId: "dlg_01890a5d-ac96-774b-bcce-b302099a8062", scope: { projectIds: [PROJECT], operations: "read" }, clientName: "acme-agent" };
  const refused = (status: number) => ({ result: { outcome: "rejected", status, reasons: ["not_found"] } }) as const;

  it.each([
    ["人のフロントの読むだけの要求", by(human), READ],
    ["人のフロントの読むだけの要求の 5xx", by(human, refused(503)), READ],
    ["認証の依存先に届かず主体の決まらない、フロントの読むだけの要求の 5xx", by(null, refused(503)), READ],
    ["人のフロントの成功した定期の通信", by(human), PERIODIC],
    ["手元のマシンの成功した定期の通信", by(machine, { channel: "machine" }), PERIODIC],
  ] as const)("書かない: %s", (_what, given, op) => {
    expect(isAuditKept(given, op)).toBe(false);
  });

  it.each([
    ["印の無い、読むだけでない操作", by(human), WRITE],
    ["手元のマシンの、印の無い操作", by(machine, { channel: "machine" }), WRITE],
    ["断った読み取り", by(human, refused(404)), READ],
    ["一部の要素を断った読み取り", by(human, { result: { outcome: "partial", status: 200, reasons: ["not_found"] } }), READ],
    ["主体の決まらない 401 の読み取り", by(null, refused(401)), READ],
    ["断った定期の通信", by(machine, { channel: "machine", ...refused(401) }), PERIODIC],
    ["断った理由を持つ、outcome が ok の定期の通信", by(machine, { channel: "machine", result: { outcome: "ok", status: 200, reasons: ["unavailable"] } }), PERIODIC],
    ["人のフロントの定期の通信の 5xx", by(human, refused(503)), PERIODIC],
    ["委任の読み取り", by(delegation, { channel: "api" }), READ],
    ["委任の読み取りの 5xx", by(delegation, { channel: "api", ...refused(503) }), READ],
    ["ミッションの証明の読み取り", by({ kind: "mission", userId: USER, sessionId: SES }, { channel: "api" }), READ],
    ["決まった事実を持つハートビート", by(machine, { channel: "machine", placedPlugins: [] }), PERIODIC],
    ["機能の名前を持つ読み取り", by(human, { feature: "onboarding" }), READ],
    ["シークレットの値の表示", by(human, { secretView: { name: "NPM_TOKEN" } }), READ],
    ["操作の表に無い経路", by(human), null],
  ] as const)("書く: %s", (_what, given, op) => {
    expect(isAuditKept(given, op)).toBe(true);
  });

  it.each([
    ["つないだタブ", { kind: "mission", userId: USER, sessionId: SES, isTab: true }],
    ["開発者モードの接続の AI", { ...human, developer: { kind: "agent", connectionId: "bcn_01890a5d-ac96-774b-bcce-b302099a8063", sessionId: SES } }],
    ["開発者モードの接続中の本人", { ...human, developer: { kind: "connected" } }],
  ] satisfies [string, Principal][])("書く: %sの読み取りと定期の通信", (_what, principal) => {
    expect([READ, PERIODIC].map((op) => isAuditKept(by(principal), op))).toEqual([true, true]);
  });
});

describe("appendAudit", () => {
  it("1 行を追記する", async () => {
    const table = fakeTable();
    await appendAudit(table.db, entry({ itemIndex: null, operation: "projects.get" }), projectsGet, clock);
    expect(table.rows("audit")).toHaveLength(1);
  });

  it("断った要求の行を書く", async () => {
    const table = fakeTable();
    await appendAudit(table.db, entry({ itemIndex: null, result: { outcome: "rejected", status: 403, reasons: ["human_only"] } }), projectsRename, clock);
    expect(table.rows("audit")[0]).toMatchObject({ result: { outcome: "rejected", status: 403, reasons: ["human_only"] } });
  });

  it("書けなければ AuditUnavailableError を投げる", async () => {
    const table = fakeTable();
    table.failNext("unavailable");
    await expect(appendAudit(table.db, entry({ itemIndex: null }), projectsGet, clock)).rejects.toBeInstanceOf(AuditUnavailableError);
  });

  it("表が断った失敗（rejected）も AuditUnavailableError に包む", async () => {
    const table = fakeTable();
    table.failNext("invalid");
    const error = await appendAudit(table.db, entry({ itemIndex: null }), projectsGet, clock).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuditUnavailableError);
    expect((error as Error).cause).toMatchObject({ name: "ValidationException" });
  });

  it("同じ記録の行が既にあれば上書きせず AuditUnavailableError を投げる", async () => {
    const table = fakeTable();
    await appendAudit(table.db, entry({ itemIndex: null }), projectsGet, clock);
    await expect(appendAudit(table.db, entry({ itemIndex: null, operation: "x" }), projectsGet, clock)).rejects.toBeInstanceOf(AuditUnavailableError);
    expect(table.rows("audit")[0]).toMatchObject({ operation: "projects.rename" });
  });
});

// 受け入れ条件 4（I9）: 記録の書き込みの失敗で操作が成功を返さない
describe("状態と記録を 1 つのトランザクションで書く", () => {
  const state = () => putIfAbsent({ table: "projects", item: { pk: `PROJECT#${PROJECT}`, sk: "PROJECT", schema_version: 1, version: 1, name: "acme" }, onConflict: "fail" });

  it("状態と記録の行がどちらも書かれる", async () => {
    const table = fakeTable();
    expect(await writeAtomically(table.db, [state(), auditItem(entry(), projectsRename, clock)])).toEqual({ ok: true });
    expect(table.rows("projects")).toHaveLength(1);
    expect(table.rows("audit")).toHaveLength(1);
  });

  it("利用者を作った要素の記録を利用者の行と同じトランザクションで書き、本人の区切りから読める", async () => {
    const table = fakeTable();
    const user = putIfAbsent({ table: "users", item: { pk: `USER#${USER}`, sk: "USER", schema_version: 1, version: 1, user_id: USER }, onConflict: "fail" });
    const actor = actorOfCreatedUser({ principal: newcomer, mcpClientName: null }, USER);
    expect(await writeAtomically(table.db, [user, auditItem(newcomerEntry({ actor }), sessionsCreate, clock)])).toEqual({ ok: true });
    expect(table.rows("audit").map((r) => r.pk)).toEqual([`USER#${USER}`]);
  });

  it("記録の表に届かなければ投げ、状態も書かれない", async () => {
    const table = fakeTable();
    table.failNext("unavailable");
    const error = await writeAtomically(table.db, [state(), auditItem(entry(), projectsRename, clock)]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WriteUnavailableError);
    // 記録の行を含むため、呼び手は 503 audit_unavailable にする
    expect((error as WriteUnavailableError).includesAudit).toBe(true);
    expect(table.rows("projects")).toEqual([]);
    expect(table.rows("audit")).toEqual([]);
  });

  it("記録の行が書けない（条件の外れ）と ok にならず、状態も書かれない", async () => {
    const table = fakeTable();
    const audit = auditItem(entry(), projectsRename, clock);
    table.seed("audit", { ...audit.item });
    const outcome = await writeAtomically(table.db, [state(), audit]);
    expect(outcome).toEqual({ ok: false, failed: [{ index: 1, onConflict: "fail" }] });
    expect(table.rows("projects")).toEqual([]);
  });
});
