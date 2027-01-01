import { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ApprovalRequest, approvalResponse, approvalTriagesResponse, heartbeatResponse, WAITING_APPROVALS_MAX } from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { localSessionCodec, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import type { NoticeRow } from "@nd-factory/contracts/rows/notices";
import { repositoryCodec, repositoryKey } from "@nd-factory/contracts/rows/projects";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { type DeliverDeps, noticeMessage, readinessOf } from "../../src/modules/notices/deliver.ts";
import { noticeText } from "../../src/modules/notices/text.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { bodyOf, type Env, heartbeatBody, newEnv, register, send } from "./machine-harness.ts";
import { delegation, human, id, INC, MCH, MEMBER, MEMBER_MCH, mission, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// プロジェクトに登録していないリポジトリで出した、質問と検証依頼のほかの承認（#3615）。断らずに待たせ、登録すると出し直さずに回答できるようになる

const DIGEST = "a".repeat(64);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const UNREGISTERED = "acme/new-app";
const TITLE = "新しい一覧を作ってよいか";
const AT = "2026-12-10T03:00:00.000Z";
const HELD = { result: "held", reason: "repository_unregistered", next: "register" };
const MATERIAL: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: { pulls: [], head: HEAD, into: "main", deploys_checked: [], risks: [], reask: null }, unknown_fields: [], truncated: [] };
const GATES = [
  ["要求", "approve_requirement", null],
  ["設計", "approve_design", null],
  ["本番へのマージ", "approve_merge", 80],
  ["リリース", "release", null],
  ["リリースの PR", "release_pull", 81],
] as const;

const requestOf = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ container_id: SES, repository: UNREGISTERED, issue: 7, pr: null, step: "approve_requirement", what: TITLE, digest: DIGEST, material: MATERIAL, ...over });
const place = (digests: string[]) => ({ container_id: SES, repository: UNREGISTERED, digests });
const repository = { schema_version: 1 as const, version: 1, incarnation: INC, repo_id: id("repo", 0x40), project_id: PRJ, github_repo: "Acme/New-App", installation_id: 1001, primary: false, added_at: AT };

function setup() {
  const posted: string[] = [];
  const github = {
    pullRequest: async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" as const }),
    pullTitles: async () => new Map(),
    commitStatus: async (_installation: number, _repository: string, _sha: string, { state }: { state: string }) => {
      posted.push(state);
      return "set" as const;
    },
  } as unknown as GithubApp;
  const w = world({ github, notices: { send: async () => "sent", secrets: { put: async () => {}, remove: async () => {} } } });
  w.session();
  const approvals = async (principal = human(OWNER), item: object = {}) => (await w.read(principal, "approvals.list", item)).items;
  const detail = async (approval_id: unknown) => (await w.read(human(OWNER), "approvals.get", { approval_id })).item;
  const waitingCount = async (principal = human(OWNER)) => (await w.read(principal, "waiting_counts.get", {})).item["waiting"];
  const answer = async (approval_id: unknown, over: object = {}, principal = human(OWNER)) => {
    const version = w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(approval_id)}`)?.["version"];
    return w.call(principal, "approvals.answer", { approval_id, version, material_digest: DIGEST, answer: "approved", ...over });
  };
  const notices = () => w.table.rows("notices").filter((r) => String(r["sk"]).startsWith("NOTICE#")) as unknown as NoticeRow[];
  const addRepository = () => w.table.seed("projects", writeRow(repositoryCodec, repository));
  const removeRepository = () => w.db.transactWrite([{ op: "delete", table: "projects", key: repositoryKey(repository), condition: { kind: "exists", path: "pk" } } as never]);
  return { ...w, posted, approvals, detail, waitingCount, answer, notices, addRepository, removeRepository };
}

async function held(over: Partial<ApprovalRequest> = {}) {
  const s = setup();
  expect(await s.requestApproval(requestOf(over))).toEqual(HELD);
  const [row] = await s.approvals();
  return { ...s, id: row?.["approval_id"] };
}

describe("登録していないリポジトリの承認を待たせる", () => {
  it.each(GATES)("%sの承認は、登録するまで回答できずに理由と案内を付けて残り、登録すると同じ依頼に回答できる", async (_name, step, pr) => {
    const s = await held({ step, pr });
    expect(await s.approvals(human(OWNER), { state: "waiting" })).toEqual([expect.objectContaining({ approval_id: s.id, title: TITLE, answerable: false, triaged_by: null, hold: HELD })]);
    expect(await s.waitingCount()).toBe(1);
    const item = await s.detail(s.id);
    expect(item).toMatchObject({ hold: HELD, answerable: false, can_answer: false, cannot_answer_reason: null });
    expect((OPERATIONS.find((op) => op.name === "approvals.get")?.result as z.ZodType).safeParse({ ok: true, item }).error).toBeUndefined();
    expect(await s.answer(s.id)).toEqual(refusal(409, "repository_unregistered"));

    s.addRepository();
    expect(await s.approvals(human(OWNER), { state: "waiting" })).toEqual([expect.objectContaining({ approval_id: s.id, answerable: true, hold: null })]);
    expect(await s.detail(s.id)).toMatchObject({ hold: null, can_answer: true });
    expect(await s.answer(s.id)).toMatchObject({ ok: true });
    expect(await s.answers()).toEqual([expect.objectContaining({ container_id: SES, repository: UNREGISTERED, digest: DIGEST, word: "approved" })]);
  });

  it("答える前に登録を外すと、また待たせている状態に戻る", async () => {
    const s = await held();
    s.addRepository();
    expect(await s.detail(s.id)).toMatchObject({ can_answer: true });
    await s.removeRepository();
    expect(await s.detail(s.id)).toMatchObject({ can_answer: false, hold: HELD });
  });

  it("回答の確定の途中で登録が外れたら、確定しない", async () => {
    const s = await held();
    s.addRepository();
    const write = s.db.transactWrite;
    vi.spyOn(s.db, "transactWrite").mockImplementationOnce(async (items) => {
      await write([{ op: "delete", table: "projects", key: repositoryKey(repository), condition: { kind: "exists", path: "pk" } } as never]);
      return await write(items);
    });
    expect(await s.answer(s.id)).toEqual(refusal(409, "repository_unregistered"));
    expect(await s.detail(s.id)).toMatchObject({ state: "waiting", answer: null, hold: HELD });
  });

  it("前に承認した中身と同じでも、登録が外れていれば前の答えを送り直さず、待たせる", async () => {
    const s = await held({ step: "approve_merge", pr: 80 });
    s.addRepository();
    expect(await s.answer(s.id)).toMatchObject({ ok: true });
    await s.answers();
    await s.waits([place([])]);
    await s.removeRepository();
    s.now.ms += 60_000;
    expect(await s.requestApproval(requestOf({ step: "approve_merge", pr: 80 }))).toEqual(HELD);
    expect(await s.answers()).toEqual([]);
  });

  it("本番へのマージの承認のチェックは、登録するまで付けず、登録した後のハートビートで待ちにする", async () => {
    const s = await held({ step: "approve_merge", pr: 80 });
    await s.waits([place([DIGEST])]);
    expect(s.posted).toEqual([]);
    s.addRepository();
    await s.waits([place([DIGEST])]);
    expect(s.posted).toEqual(["pending"]);
  });
});

describe("持ち主本人のほかには、登録の前も後も無いものとして扱う", () => {
  it.each([
    ["ほかのメンバー", human(MEMBER)],
    ["ほかのメンバーの委任", delegation(MEMBER)],
    ["持ち主の委任", delegation(OWNER)],
    ["持ち主のミッションの AI", mission(OWNER)],
  ])("%sには、一覧・詳細・件数・通知・回答のどれにも出ない", async (_name, reader) => {
    for (const [, step, pr] of GATES) {
      const s = await held({ step, pr });
      const expectHidden = async () => {
        expect(await s.approvals(reader)).toEqual([]);
        expect(await s.read(reader, "approvals.get", { approval_id: s.id })).toEqual(refusal(404, "not_found"));
        expect(await s.waitingCount(reader)).toBe(0);
        expect((await s.read(reader, "notices.list", {})).items).toEqual([]);
        expect(await s.answer(s.id, {}, reader)).not.toMatchObject({ ok: true });
      };
      await expectHidden();
      s.addRepository();
      await s.waits([place([DIGEST])]);
      await expectHidden();
    }
  });

  it("ほかのメンバーの回答は、待たせていることを伝えず、無い依頼と同じに断る", async () => {
    const s = await held();
    expect(await s.answer(s.id, {}, human(MEMBER))).toEqual(refusal(404, "not_found"));
  });

  it("要求の承認の受け入れ条件は、同じ持ち主の依頼にだけ写る", async () => {
    const s = await held({ material: { ...MATERIAL, acceptance_criteria: ["月で絞れる"] } });
    s.addRepository();
    expect(await s.answer(s.id)).toMatchObject({ ok: true });
    await s.answers();
    await s.waits([place([])]);
    s.session({ machine_id: MEMBER_MCH });
    const criteriaOf = async (digest: string, machineId: typeof MCH, owner: typeof OWNER) => {
      s.now.ms += 60_000;
      expect(await s.requestApproval(requestOf({ digest }), machineId, owner)).toBe("recorded");
      const row = (await s.approvals(human(owner), { state: "waiting" })).find((r) => r["material_digest"] === digest);
      return ((await s.read(human(owner), "approvals.get", { approval_id: row?.["approval_id"] })).item["material"] as ApprovalMaterial).approved_criteria;
    };
    expect(await criteriaOf("b".repeat(64), MCH, OWNER)).toEqual(["月で絞れる"]);
    expect(await criteriaOf("c".repeat(64), MEMBER_MCH, MEMBER)).toBeUndefined();
  });
});

describe("バトラーとオーガナイザーに捌かせない", () => {
  const RELAY = {
    language: "ja" as const,
    title: "新しい一覧を作ってよいか",
    summary: "一覧が無く、探せない",
    options: [
      { label: "作る", description: "探せる", word: "approved" as const },
      { label: "作らない", description: "今のまま", word: "request_changes" as const },
    ],
    recommendation: { option: "作る", reason: "毎日使う" },
    free_text: true,
    evidence: [],
  };

  it.each(["organizer", "butler"] as const)("%s の会話があっても頼まず、返しは理由を付けて受け付けず、待たせたまま残す", async (role) => {
    const s = setup();
    s.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: `${role}-1`, name: "", role, started_at: new Date(s.now.ms).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(s.now.ms / 1000) + 86_400 }));
    expect(await s.requestApproval(requestOf({ step: "approve_merge", pr: 80, issuer: "worker" }))).toEqual(HELD);
    await s.waits([place([DIGEST])]);
    expect(await readInputs(s.db, MCH, s.now.ms)).toEqual([]);
    const [row] = await s.approvals();
    expect(row).toMatchObject({ hold: HELD, triaged_by: null });

    const ident = { container_id: SES, digest: DIGEST };
    expect(await s.triages([{ ...ident, request_id: uuid(0x7001), action: "answer", word: "approved" }, { ...ident, request_id: uuid(0x7002), action: "escalate", relay: RELAY }])).toEqual([HELD, HELD]);
    expect(await s.approvals()).toEqual([row]);
    expect(await s.detail(row?.["approval_id"])).toMatchObject({ state: "waiting", answer: null, relay: null });
    // 理由は、プロジェクトでなくマシンの持ち主の記録に残る
    const audits = s.table.rows("audit").filter((r) => r["operation"] === "machine.approval_triages.create");
    expect(audits).toHaveLength(2);
    for (const audit of audits) expect(audit).toMatchObject({ pk: `USER#${OWNER}`, result: { reasons: [HELD.reason] } });
  });
});

describe("登録を頼む通知", () => {
  const deps = (s: ReturnType<typeof setup>) => ({ db: s.db, clock: s.clock, github: null, flags: { isOn: async () => true } }) satisfies Pick<DeliverDeps, "db" | "clock" | "github" | "flags">;

  it("持ち主だけに 1 つ作り、送り直しても増えず、登録した後に今の承認の通知が 1 つ届く", async () => {
    const s = await held();
    expect(s.notices()).toEqual([expect.objectContaining({ user_id: OWNER, kind: "approval", target_id: s.id, hold: HELD.reason })]);
    expect(await s.requestApproval(requestOf())).toEqual(HELD);
    await s.waits([place([DIGEST])]);
    expect(s.notices()).toHaveLength(1);

    s.addRepository();
    expect(await s.requestApproval(requestOf())).toBe("recorded");
    for (let beat = 0; beat < 2; beat += 1) await s.waits([place([DIGEST])]);
    expect(s.notices().map(({ hold }) => hold ?? null).sort()).toEqual([null, HELD.reason].sort());
  });

  it("登録を頼む文にし、題・番号・リポジトリ・プロジェクトの名前を載せない", async () => {
    const s = await held();
    const message = await noticeMessage({ db: s.db, github: null, webOrigin: "https://app.example.com" }, s.notices()[0]!, true);
    // 文の出典は docs/nd-factory/detail/decisions.md の「登録していないリポジトリの承認」
    for (const kind of ["web_push", "slack"] as const) {
      for (const show_details of [true, false]) {
        expect(noticeText(message, "ja", { kind, show_details })).toEqual({ title: "登録: リポジトリを追加してください", body: "プロジェクトに登録するまで、答えられず進みません。" });
        expect(noticeText(message, "en", { kind, show_details })).toEqual({ title: "Setup: Add the repository", body: "Add the repository to the project to continue." });
      }
    }
    expect(JSON.stringify(message)).not.toMatch(/new-app|acme-web|新しい一覧/);
  });

  it("待たせている間は送り、送る前に登録が済んでいれば送らない", async () => {
    const s = await held();
    const [notice] = s.notices();
    expect(await readinessOf(deps(s), notice!)).toBe("ready");
    s.addRepository();
    expect(await readinessOf(deps(s), notice!)).toBe("gone");
  });

  it("持ち主が席を失っていたら、チームの持ち主へ回さない", async () => {
    const s = setup();
    s.session({ machine_id: MEMBER_MCH });
    await s.unseat(TEAM, MEMBER);
    expect(await s.requestApproval(requestOf(), MEMBER_MCH, MEMBER)).toEqual(HELD);
    expect(s.notices()).toEqual([]);
  });
});

describe("ハートビートで返す、今待たせている承認の一覧", () => {
  it("待たせている間は載り、登録すると消える。読めない版には返さない", async () => {
    const s = await held();
    const beat = (tellsHeld: boolean) => s.waits([place([DIGEST])], [SES], MCH, tellsHeld);
    expect(await beat(true)).toEqual({ approvals_held: [{ container_id: SES, digest: DIGEST, reason: HELD.reason, next: HELD.next }] });
    expect(await beat(false)).toEqual({});
    s.addRepository();
    expect(await beat(true)).toEqual({ approvals_held: [] });
  });

  it("上限を超えたら、残りの数を添える", async () => {
    const s = setup();
    const digests = Array.from({ length: WAITING_APPROVALS_MAX + 2 }, (_, n) => n.toString(16).padStart(64, "0"));
    for (const [n, digest] of digests.entries()) await s.requestApproval(requestOf({ digest, issue: n + 1 }));
    const reply = await s.waits([{ ...place(digests.slice(0, WAITING_APPROVALS_MAX)), complete: false }], [SES], MCH, true);
    expect(reply.approvals_held).toHaveLength(WAITING_APPROVALS_MAX);
    expect(reply.approvals_held_remaining).toBe(2);
  });
});

describe("エンドポイント machine の版ごとの応答と記録", () => {
  const NEW = "approval_refusals";
  const seedSession = (e: Env) =>
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT } as never));

  async function post(e: Env, route: string, body: unknown, features?: string) {
    const { token, nonce } = await register(e);
    const response = await send(e, { path: `/v1/machine/${route}`, token, nonce, body, ...(features === undefined ? {} : { features }) });
    expect(response.statusCode).toBe(200);
    return bodyOf(response);
  }
  const auditsOf = (e: Env, route: string) => e.table.rows("audit").filter((row) => row["operation"] === `machine.${route}`);

  it.each([
    ["待たせた承認", true, NEW, HELD],
    ["待たせた承認", true, undefined, { result: "recorded" }],
    ["断った依頼", false, NEW, { result: "refused", reason: "not_found", next: "none" }],
    ["断った依頼", false, undefined, { result: "closed" }],
  ])("%s（セッションの行: %s・知らせた機能: %s）の応答と、持ち主の記録の理由", async (_name, hasSession, features, reply) => {
    const e = await newEnv();
    if (hasSession) seedSession(e);
    const body = await post(e, "approvals/create", requestOf(), features);
    expect(body).toEqual({ ...reply, request_interval_seconds: expect.any(Number) as number });
    expect(approvalResponse.safeParse(body).success).toBe(true);
    const audits = auditsOf(e, "approvals.create");
    expect(audits).toEqual([expect.objectContaining({ pk: `USER#${OWNER}`, result: { outcome: "ok", status: 200, reasons: [hasSession ? HELD.reason : "not_found"] } })]);
    expect(JSON.stringify(audits)).not.toContain(UNREGISTERED);
    expect(e.table.rows("audit").filter((row) => String(row["pk"]).startsWith("PROJECT#"))).toEqual([]);
  });

  it.each([
    [NEW, HELD],
    [undefined, { result: "refused", status: 409, reason: "triage_closed" }],
  ])("待たせている承認を捌く返しの応答（知らせた機能: %s）", async (features, result) => {
    const e = await newEnv();
    seedSession(e);
    const first = await register(e);
    const created = await send(e, { path: "/v1/machine/approvals/create", token: first.token, nonce: first.nonce, body: requestOf() });
    const triages = [{ request_id: uuid(0x7003), container_id: SES, digest: DIGEST, action: "answer", word: "approved" }];
    const response = await send(e, { path: "/v1/machine/approval_triages/create", token: first.token, nonce: created.headers["DPoP-Nonce"] ?? "", body: { triages }, ...(features === undefined ? {} : { features }) });
    const body = bodyOf(response);
    expect(body["results"]).toEqual([result]);
    expect(approvalTriagesResponse.safeParse(body).success).toBe(true);
  });

  it.each([
    ["読めなかったリポジトリの名前を載せた", { approvals_unread_repositories: [{ container_id: SES, repositories: ["acme/old"] }] }, "canceled"],
    ["名前を載せない前の版の", {}, "waiting"],
  ])("%sハートビートで、一部だけ読めた一覧に無い依頼は %s になる（#3868）", async (_name, over, state) => {
    const e = await newEnv();
    seedSession(e);
    const first = await register(e);
    const created = await send(e, { path: "/v1/machine/approvals/create", token: first.token, nonce: first.nonce, body: requestOf() });
    const waiting = { ...place([]), complete: false, unread: [{ reason: "output_broken", count: 1 }] };
    const beat = await send(e, { token: first.token, nonce: created.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ approvals_waiting: [waiting], ...over }) });
    expect(beat.statusCode).toBe(200);
    expect(e.table.rows("decisions").filter((row) => row["material_digest"] === DIGEST).map((row) => row["state"])).toEqual([state]);
  });

  it.each([
    [NEW, [{ container_id: SES, digest: DIGEST, reason: HELD.reason, next: HELD.next }]],
    [undefined, undefined],
  ])("ハートビートの approvals_held（知らせた機能: %s）", async (features, expected) => {
    const e = await newEnv();
    seedSession(e);
    const first = await register(e);
    const created = await send(e, { path: "/v1/machine/approvals/create", token: first.token, nonce: first.nonce, body: requestOf() });
    const beat = await send(e, { token: first.token, nonce: created.headers["DPoP-Nonce"] ?? "", body: heartbeatBody({ approvals_waiting: [place([DIGEST])] }), ...(features === undefined ? {} : { features }) });
    const body = bodyOf(beat);
    expect(body["approvals_held"]).toEqual(expected);
    expect(heartbeatResponse.safeParse(body).success).toBe(true);
  });
});
