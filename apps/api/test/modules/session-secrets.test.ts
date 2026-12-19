import { createHash } from "node:crypto";
import type { DecryptCommand } from "@aws-sdk/client-kms";
import { sessionSecrets, sessionSecretsResponse } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow } from "@nd-factory/contracts/rows/local";
import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import type { Principal } from "@nd-factory/core/auth";
import { createLogger } from "@nd-factory/core/log";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { sessionInstructions } from "../../src/modules/local/containers.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { deliverSecrets } from "../../src/modules/local/session-secrets.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { createSecretDecryptor } from "../../src/modules/secrets/encrypt.ts";
import { bodyOf, newEnv, register, send } from "./machine-harness.ts";
import { delegation, human, id, MCH, MCH2, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// セッションへのシークレットの受け渡し（#754）。登録・始める操作と受け渡しを、偽の表と、平文をそのまま持つ偽の暗号化の上で動かす

const [ME, HIM, OUT] = [human(OWNER), human(MEMBER), human(OUTSIDER)];
const decrypt = async (ciphertext: Uint8Array) => Buffer.from(ciphertext).toString("utf8");
type Holder = "user" | "project" | "team";

function setup(options: { isPrivate?: () => boolean } = {}) {
  const w = world({ encrypt: async (value) => new Uint8Array(Buffer.from(value)), ...options });
  w.machine(MCH, OWNER, { containers: "ready" });
  const secret = async (holder: Holder, name: string, value: string | undefined, over: object = {}, who: Principal = ME): Promise<string> => {
    const place = { user: { holder, project_ids: [PRJ] }, project: { holder, project_id: PRJ }, team: { holder, team_id: TEAM, project_ids: [PRJ] } }[holder];
    const made = await w.call(who, "secrets.create", { ...place, name, kind: "env", delivery: "always", ...(value === undefined ? {} : { value }), ...over });
    expect(made).toMatchObject({ ok: true });
    return made.item["secret_id"] as string;
  };
  const offered = async (who: Principal = ME) => (await w.read(who, "session_secrets.list", { project_id: PRJ, repository: "acme/web" })).items;
  const create = (item: object = {}) => w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...item });
  const started = async (item: object = {}) => {
    const made = await create(item);
    expect(made).toMatchObject({ ok: true });
    return made.item["session_id"] as string;
  };
  const machineRow = (machineId: string = MCH) => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${machineId}` }) as unknown as MachineRow;
  // 受け取って開いた値。渡らなければ、断った理由
  const receive = async (session_id: string, generation = 1, machineId: string = MCH) => {
    const key = await createOpeningKey("session-secrets");
    const delivered = await deliverSecrets(w.db, machineRow(machineId), { session_id: session_id as never, generation, public_key: key.publicKey }, w.now.ms, decrypt);
    return delivered.ok ? { ...delivered, secrets: sessionSecrets.parse(JSON.parse(await key.open(delivered.sealed))) } : { refusal: delivered.refusal };
  };
  return { ...w, secret, offered, create, started, machineRow, receive };
}

describe("始める前に出す一覧（session_secrets.list）", () => {
  it("同じ名前は、値のある行のうち利用者・プロジェクト・チームの順に 1 つだけ出し、どこにも値が無い名前も知らせる", async () => {
    const w = setup();
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    await w.secret("project", "ACME_TOKEN", "project-value-1");
    const mine = await w.secret("user", "ACME_TOKEN", "my-value-123");
    const shared = await w.secret("team", "ACME_URL", "team-value-2", { kind: "file", delivery: "ask" });
    await w.secret("project", "ACME_URL", undefined);
    await w.secret("project", "ACME_MISSING", undefined);
    expect(await w.offered()).toMatchObject([
      { name: "ACME_MISSING", holder: "project", has_value: false },
      { secret_id: mine, name: "ACME_TOKEN", holder: "user", delivery: "always", has_value: true },
      { secret_id: shared, name: "ACME_URL", holder: "team", kind: "file", delivery: "ask", has_value: true },
    ]);
    // ほかの人には、その人の置き場でなくプロジェクトのものが勝つ。委任には、本人の置き場の名前を出さない
    for (const who of [HIM, delegation(OWNER) as never]) expect((await w.offered(who)).find((s) => s["name"] === "ACME_TOKEN")).toMatchObject({ holder: "project" });
  });

  it("公開リポジトリでは、いつも渡すシークレットも選択制にする", async () => {
    const w = setup({ isPrivate: () => false });
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    expect(await w.offered()).toMatchObject([{ name: "ACME_TOKEN", delivery: "ask" }]);
  });

  it("選んでいないプロジェクトの名前を出さず、ほかのチームの人と、登録していないリポジトリには 404 を返す", async () => {
    const w = setup();
    await w.secret("team", "ACME_TOKEN", "team-value-1", { project_ids: [] });
    expect(await w.offered()).toEqual([]);
    expect(await w.read(OUT, "session_secrets.list", { project_id: PRJ, repository: "acme/web" })).toEqual(refusal(404, "not_found"));
    expect(await w.read(ME, "session_secrets.list", { project_id: PRJ, repository: "acme/elsewhere" })).toEqual(refusal(404, "not_found"));
  });
});

describe("セッションへ渡すシークレット", () => {
  it("選んだものだけを、公開鍵で包んで渡す。省けば、非公開のリポジトリのいつも渡すものだけを渡す", async () => {
    const w = setup();
    const always = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const asked = await w.secret("project", "ACME_PROD", "prod-value-1", { kind: "file", delivery: "ask" });
    const chosen = await w.receive(await w.started({ secret_ids: [asked] }));
    expect(chosen).toMatchObject({ secretIds: [asked], secrets: [{ name: "ACME_PROD", kind: "file", value: "prod-value-1" }] });
    expect(await w.receive(await w.started())).toMatchObject({ secretIds: [always], secrets: [{ name: "ACME_TOKEN", kind: "env", value: "team-value-1" }] });
  });

  it("公開リポジトリで選ばずに始めると、何も渡さない", async () => {
    const w = setup({ isPrivate: () => false });
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    expect(await w.receive(await w.started())).toEqual({ refusal: "nothing_chosen" });
  });

  it("ほかの人・ほかのチーム・選んでいないプロジェクトのシークレットと、値の無いものを指して始められない", async () => {
    const w = setup();
    const his = await w.secret("user", "ACME_HIS", "his-value-123", {}, HIM);
    const unselected = await w.secret("team", "ACME_ELSEWHERE", "team-value-1", { project_ids: [] });
    const empty = await w.secret("project", "ACME_MISSING", undefined);
    const other = await w.secret("team", "ACME_OTHER", "other-value-1", { team_id: OTHER_TEAM, project_ids: [OTHER_PRJ] }, OUT);
    for (const secret of [his, unselected, empty, other]) expect(await w.create({ secret_ids: [secret] })).toEqual(refusal(409, "state_mismatch"));
  });

  it("違うマシン・前の世代・始め終えたか止めているセッションには渡さない", async () => {
    const w = setup();
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    const session = await w.started();
    expect(await w.receive(session, 1, MCH2)).toEqual({ refusal: "not_starting" });
    expect(await w.receive(session, 2)).toEqual({ refusal: "not_starting" });
    await w.call(ME, "session_containers.stop", { machine_id: MCH, session_id: session }, false);
    expect(await w.receive(session, 2)).toEqual({ refusal: "not_starting" });
  });

  it("始めた後に席を外された人・割り当てが移ったプロジェクト・移している途中のプロジェクトには渡さない", async () => {
    const unseated = setup();
    await unseated.secret("team", "ACME_TOKEN", "team-value-1");
    const first = await unseated.started();
    await unseated.unseat(TEAM, OWNER);
    expect(await unseated.receive(first)).toEqual({ refusal: "no_seat" });

    const moved = setup();
    await moved.secret("project", "ACME_TOKEN", "project-value-1");
    const second = await moved.started();
    moved.seat(OTHER_TEAM, OWNER, "member");
    moved.project(PRJ, OTHER_TEAM);
    expect(await moved.receive(second)).toEqual({ refusal: "assignment_changed" });
    moved.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(1)}` as never });
    expect(await moved.receive(second)).toEqual({ refusal: "assignment_changed" });
  });

  it("始めた後に消されたシークレットがあれば、1 つも渡さない", async () => {
    const w = setup();
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    const gone = await w.secret("team", "ACME_GONE", "team-value-2");
    const session = await w.started();
    await w.read(ME, "secrets.delete", { holder: "team", team_id: TEAM, secret_id: gone, version: 1 });
    expect(await w.receive(session)).toEqual({ refusal: "secret_gone" });
  });

  it("再開すると選び直した分を渡し、選ばなければいつも渡す分に戻る", async () => {
    const w = setup();
    const always = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const asked = await w.secret("team", "ACME_PROD", "prod-value-1", { delivery: "ask" });
    w.session({ session_id: SES, repository: "acme/Web", state: "stopped", secret_ids: [asked as never] });
    const resume = (item: object) => w.call(ME, "session_containers.resume", { machine_id: MCH, session_id: SES, ...item }, false);
    expect(await resume({})).toMatchObject({ ok: true });
    expect(await w.receive(SES, 2)).toMatchObject({ secretIds: [always] });
    w.session({ session_id: SES, repository: "acme/Web", state: "stopped", secret_ids: [always as never] });
    expect(await resume({ secret_ids: [] })).toMatchObject({ ok: true });
    expect(await w.receive(SES, 2)).toEqual({ refusal: "nothing_chosen" });
  });

  it("受け取れない前の版の nd ランタイムには始めさせず、更新を案内する失敗にする", async () => {
    const w = setup();
    const plain = await w.started();
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    const session = await w.started();
    const handed = (withSecrets: boolean) => sessionInstructions(w.db, w.machineRow(), { withTeams: true, withSecrets, withConsultations: true, withRuns: true, withClis: true, nowMs: w.now.ms });
    expect((await handed(true)).instructions).toMatchObject([{ session_id: plain }, { session_id: session, secrets: true }]);
    expect((await handed(false)).instructions.map((i) => i.session_id)).toEqual([plain]);
    expect((await w.read(ME, "session_containers.list", {})).items.find((s) => s["session_id"] === session)).toMatchObject({ state: "failed", step: "secrets", problem: { code: "runtime_outdated" } });
  });
});

describe("動いているセッションへ後から渡す（session_secrets.give、#1440）", () => {
  const give = (w: ReturnType<typeof setup>, secret_ids: readonly string[], who: Principal = ME) => w.call(who, "session_secrets.give", { machine_id: MCH, session_id: SES, secret_ids }, false);
  const row = (w: ReturnType<typeof setup>) => w.table.rows("local").find((r) => r["session_id"] === SES && r["generation"] !== undefined);

  it("選んだ ID を行の secret_ids に足して渡す組の版を上げ、もう渡した ID だけなら何も書かない", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "ACME_PROD", "prod-value-1", { kind: "file", delivery: "ask" });
    w.session({ secret_ids: [first as never] });
    expect(await give(w, [added])).toEqual({ ok: true, item: { session_id: SES, state: "running" } });
    expect(row(w)).toMatchObject({ secret_ids: [first, added], secrets_revision: 1, version: 2 });
    // 画面は、一覧の secret_ids から、まだ渡していないものだけを選ばせる
    expect((await w.read(ME, "session_containers.list", {})).items.find((s) => s["session_id"] === SES)).toMatchObject({ secret_ids: [first, added] });
    expect(await give(w, [added, first])).toMatchObject({ ok: true });
    expect(row(w)).toMatchObject({ secrets_revision: 1, version: 2 });
  });

  it("席の無い人・ほかのチームへ移したプロジェクトは無いときと同じに断り、移している途中は 409 で断る", async () => {
    const unseated = setup();
    const a = await unseated.secret("team", "ACME_TOKEN", "team-value-1");
    unseated.session();
    await unseated.unseat(TEAM, OWNER);
    expect(await give(unseated, [a])).toEqual(refusal(404, "not_found"));

    const moved = setup();
    const b = await moved.secret("project", "ACME_TOKEN", "project-value-1");
    moved.session();
    moved.seat(OTHER_TEAM, OWNER, "member");
    moved.project(PRJ, OTHER_TEAM);
    expect(await give(moved, [b])).toEqual(refusal(404, "not_found"));
    moved.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(1)}` as never });
    expect(await give(moved, [b])).toEqual(refusal(409, "project_transfer_in_progress"));
    expect(row(moved)).not.toHaveProperty("secrets_revision");
  });

  it("委任（AI のエージェント）からの操作は 403 で断り、行を変えない", async () => {
    const w = setup();
    const a = await w.secret("team", "ACME_TOKEN", "team-value-1");
    w.session();
    expect(await give(w, [a], delegation(OWNER))).toMatchObject({ kind: "problem", status: 403 });
    expect(row(w)).not.toHaveProperty("secret_ids");
  });

  it("ほかの人のシークレット・値の無いもの・ほかの人のセッションは渡せない", async () => {
    const w = setup();
    const his = await w.secret("user", "ACME_HIS", "his-value-123", {}, HIM);
    const empty = await w.secret("project", "ACME_MISSING", undefined);
    w.session();
    for (const secret of [his, empty]) expect(await give(w, [secret])).toEqual(refusal(409, "state_mismatch"));
    const mine = await w.secret("team", "ACME_TOKEN", "team-value-1");
    expect(await give(w, [mine], HIM)).toEqual(refusal(404, "not_found"));
  });

  it("動いていないセッションと相談のセッションには渡さず、止めたセッションは再開で選ぶ", async () => {
    const w = setup();
    const a = await w.secret("team", "ACME_TOKEN", "team-value-1");
    for (const state of ["stopped", "preparing", "resuming", "deleting"] as const) {
      w.session({ state });
      expect(await give(w, [a]), state).toEqual(refusal(409, "state_mismatch"));
    }
    w.session({ consultation: { theme_id: `thm_${uuid(1)}` as never, web: false } as never });
    expect(await give(w, [a])).toEqual(refusal(409, "state_mismatch"));
  });

  it("足した後で 64 件を超えれば断る", async () => {
    const w = setup();
    const a = await w.secret("team", "ACME_TOKEN", "team-value-1");
    w.session({ secret_ids: Array.from({ length: 64 }, (_, k) => `sec_${uuid(0x9000 + k)}` as never) });
    expect(await give(w, [a])).toEqual(refusal(409, "too_many_secrets"));
  });
});

describe("クラウドの CLI の要るセッション（#872）", () => {
  const handed = async (w: ReturnType<typeof setup>, withClis = true) => (await sessionInstructions(w.db, w.machineRow(), { withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis, nowMs: w.now.ms })).instructions;

  it("渡すと決めた AWS と Google Cloud の設定の分だけを知らせ、渡さないものと、ほかのシークレットでは知らせない", async () => {
    const w = setup();
    const file = { kind: "file", delivery: "ask" };
    const other = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const gcp = await w.secret("user", "GOOGLE_APPLICATION_CREDENTIALS", '{"type":"authorized_user"}', file);
    const aws = await w.secret("project", "AWS_CONFIG_FILE", "[profile acme]", file);
    const sessions = [];
    for (const secret_ids of [[other], [aws], [gcp, aws, other], []]) sessions.push(await w.started({ secret_ids }));
    const clis = async (withClis?: boolean) => new Map((await handed(w, withClis)).map((i) => [i.session_id as string, i.clis]));
    const found = await clis();
    expect(sessions.map((s) => found.get(s))).toEqual([undefined, ["aws"], ["aws", "gcloud"], undefined]);
    // 入れられない前の版にも、CLI の無いまま始めさせる
    const before = await clis(false);
    expect(sessions.map((s) => [before.has(s), before.get(s)])).toEqual(sessions.map(() => [true, undefined]));
  });

  it("登録で選べるクラウドのツールのうち、設定のファイルを渡すものは、どれも CLI を入れる", async () => {
    const files = SECRET_TOOLS.flatMap((tool) => (tool.group === "cloud" && tool.kind === "file" ? tool.names : []));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const w = setup();
      await w.started({ secret_ids: [await w.secret("user", name, "acme-config", { kind: "file" })] });
      expect((await handed(w))[0]?.clis, name).toHaveLength(1);
    }
  });
});

describe("HTTP の経路", () => {
  const PATH = "/v1/machine/session_secrets/list";
  const VALUE = "acme-registry-value-1";

  // 始める途中のセッションと登録を、エンドポイント machine の環境へ写して要求を送る
  async function exchange() {
    const w = setup();
    const secret = await w.secret("team", "ACME_TOKEN", VALUE);
    const mine = await w.secret("user", "ACME_MINE", "my-value-123");
    const session = await w.started();
    const e = await newEnv();
    for (const name of ["teams", "projects", "secrets"] as const) for (const row of w.table.rows(name)) e.table.seed(name, row);
    e.table.seed("local", w.table.rows("local").find((r) => String(r["sk"]).startsWith("CONTAINER#"))!);
    const lines: string[] = [];
    const handler = createMachineHandler({ ...e.deps, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes({ decrypt }), createApprovalMachineRoutes({ github: null }));
    const { token, nonce } = await register(e);
    const key = await createOpeningKey("session-secrets");
    const ask = (generation: number) => send({ ...e, handler }, { path: PATH, body: { session_id: session, generation, public_key: key.publicKey }, token, nonce });
    const audits = () => e.table.rows("audit").filter((r) => r["operation"] === "machine.session_secrets.list");
    return { w, e, lines, key, session, secret, mine, ask, audits };
  }

  it("包んだ値だけを返し、渡したセッションと ID を操作の記録に残す。値もその要約値も、応答・記録・表・ログに出ない", async () => {
    const { w, e, lines, key, session, secret, mine, ask, audits } = await exchange();
    const response = await ask(1);
    expect(response.statusCode).toBe(200);
    const { sealed } = sessionSecretsResponse.parse(bodyOf(response));
    expect(JSON.parse(await key.open(sealed!))).toContainEqual({ name: "ACME_TOKEN", kind: "env", value: VALUE });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ target_ids: expect.arrayContaining([session, secret, mine]), result: { outcome: "ok" } });
    const digest = createHash("sha256").update(VALUE).digest();
    const seen = JSON.stringify([response, audits(), e.table.rows("local"), lines]);
    for (const trace of [VALUE, digest.toString("hex"), digest.toString("base64"), Buffer.from(VALUE).toString("base64")]) expect(seen).not.toContain(trace);
    expect(JSON.stringify([audits(), lines])).not.toContain("ACME_TOKEN");

    // チームの持ち主は、その人へ渡したことのある名前を読める。本人の置き場のものは残らない
    for (const row of e.table.rows("local").filter((r) => String(r["sk"]).startsWith("GIVEN#"))) w.table.seed("local", row);
    const given = { team_id: TEAM, user_id: OWNER };
    expect((await w.read(ME, "given_secrets.list", given)).items).toMatchObject([{ secret_id: secret, name: "ACME_TOKEN" }]);
    expect(await w.read(HIM, "given_secrets.list", given)).toMatchObject({ ok: false, status: 403 });
    expect(await w.read(OUT, "given_secrets.list", given)).toEqual(refusal(404, "not_found"));
  });

  it("渡せなければ、値も名前も理由も返さない", async () => {
    const { secret, ask, audits } = await exchange();
    const response = await ask(2);
    expect(bodyOf(response)).toEqual({ sealed: null, request_interval_seconds: expect.any(Number) });
    expect(audits()[0]!["target_ids"]).not.toContain(secret);
  });
});

it("暗号文を、登録したときと同じ文脈と専用の鍵で復号する", async () => {
  const sent: DecryptCommand["input"][] = [];
  const client = { send: async (command: DecryptCommand) => (sent.push(command.input), { Plaintext: Buffer.from("acme-value") }) };
  const ref = { holder_id: id("team", 1), secret_id: `sec_${uuid(1)}` };
  expect(await createSecretDecryptor("acme-key", client as never)(new Uint8Array([9]), ref)).toBe("acme-value");
  expect(sent).toEqual([{ KeyId: "acme-key", CiphertextBlob: new Uint8Array([9]), EncryptionContext: { purpose: "secret", ...ref } }]);
});
