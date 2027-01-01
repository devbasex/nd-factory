import { createHash } from "node:crypto";
import type { DecryptCommand } from "@aws-sdk/client-kms";
import { awsSsoConfig } from "@nd-factory/contracts/aws-sso";
import { type CliFailure, sessionSecrets, sessionSecretsResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { KMS_DIRECT_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import type { Principal } from "@nd-factory/core/auth";
import { createLogger } from "@nd-factory/core/log";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { readSecretsNotice } from "@nd-factory/contracts/secrets-notice";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { sessionInstructions, sessionReportsCreate, sessionSecretsWanted } from "../../src/modules/local/containers.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { deliverSecrets } from "../../src/modules/local/session-secrets.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createSecretDecryptor } from "../../src/modules/secrets/encrypt.ts";
import { bodyOf, heartbeatBody, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, id, INC, MCH, MCH2, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, refusalAtLimit, SES, TEAM, uuid, world } from "./world.ts";

// セッションへのシークレットの受け渡し（#754）。登録・始める操作と受け渡しを、偽の表と、平文をそのまま持つ偽の暗号化の上で動かす

const [ME, HIM, OUT] = [human(OWNER), human(MEMBER), human(OUTSIDER)];
const decrypt = async ({ ciphertext }: { ciphertext: Uint8Array }) => Buffer.from(ciphertext).toString("utf8");
type Holder = "user" | "project" | "team";

// 本物と同じく、4 KB を超える値だけを包んだ暗号文として置く
const envelopeOf = (value: string) => (Buffer.byteLength(value) > KMS_DIRECT_MAX_BYTES ? { envelope: "esdk" as const } : {});

function setup(options: { isPrivate?: () => boolean } = {}) {
  const w = world({ encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)), ...envelopeOf(value) }), ...options });
  w.machine(MCH, OWNER, { containers: "ready" });
  const secret = async (holder: Holder, name: string, value: string | undefined, over: object = {}, who: Principal = ME): Promise<string> => {
    const place = { user: { holder, project_ids: [PRJ] }, project: { holder, project_id: PRJ }, team: { holder, team_id: TEAM, project_ids: [PRJ] } }[holder];
    const made = await w.call(who, "secrets.create", { ...place, name, kind: "env", delivery: "always", description: "見本の用途", ...(value === undefined ? {} : { value }), ...over });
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

  it("tool と value_updated_at の無い前からの行も、ある行も渡す", async () => {
    const w = setup();
    const before = await w.secret("team", "ACME_OLD", "old-value-123");
    const after = await w.secret("team", "NPM_TOKEN", "npm-value-123");
    const row = w.table.rows("secrets").find((r) => r["sk"] === `SECRET#${after}`)!;
    w.table.seed("secrets", { ...row, tool: "npm", value_updated_at: "2026-12-02T00:00:00.000Z" });
    expect(w.table.rows("secrets").find((r) => r["sk"] === `SECRET#${before}`)).not.toHaveProperty("tool");
    const { secrets } = (await w.receive(await w.started())) as { secrets: { name: string; value: string }[] };
    expect(new Map(secrets.map(({ name, value }) => [name, value]))).toEqual(new Map([["ACME_OLD", "old-value-123"], ["NPM_TOKEN", "npm-value-123"]]));
  });

  it("AWS の開始 URL とリージョンで登録したものは、2 つから組み立てた設定ファイルを AWS_CONFIG_FILE で渡し、1 つを変えるとその分だけが変わる", async () => {
    const w = setup();
    const value = { start_url: "https://acme.awsapps.example/start", region: "us-west-2" };
    const secret_id = await w.secret("project", "AWS_CONFIG_FILE", undefined, { kind: "file", value });
    expect(await w.receive(await w.started())).toMatchObject({ secrets: [{ name: "AWS_CONFIG_FILE", kind: "file", value: awsSsoConfig(value) }] });
    const update = (sent: object, version: number) => w.read(ME, "secrets.update", { holder: "project", project_id: PRJ, secret_id, value: sent, version });
    expect(await update({ region: "eu-west-1" }, 1)).toMatchObject({ ok: true });
    expect(await update({ start_url: "https://acme-next.awsapps.example/start" }, 2)).toMatchObject({ ok: true });
    expect(await w.receive(await w.started())).toMatchObject({ secrets: [{ value: awsSsoConfig({ start_url: "https://acme-next.awsapps.example/start", region: "eu-west-1" }) }] });
  });

  it("設定ファイルを貼った前からの登録は、値を入れ直さずに、貼った中身のまま渡す", async () => {
    const w = setup();
    const pasted = "[profile acme]\nsso_session = acme\n[sso-session acme]\nsso_start_url = https://acme.awsapps.example/start\n";
    const secret_id = await w.secret("team", "AWS_CONFIG_FILE", pasted, { kind: "file" });
    // tool も value_updated_at も持たない、前の版が書いた行
    const { value_updated_at: _at, ...before } = w.table.rows("secrets").find((r) => r["sk"] === `SECRET#${secret_id}`)!;
    w.table.seed("secrets", before);
    expect(before).not.toHaveProperty("sso_region");
    expect((await w.read(ME, "secrets.list", { holder: "team", team_id: TEAM })).items).toMatchObject([{ tool: "aws_sso", has_value: true, sso_region: null }]);
    expect(await w.receive(await w.started())).toMatchObject({ secrets: [{ name: "AWS_CONFIG_FILE", kind: "file", value: pasted }] });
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

  it("値の合計が 256 KB を超える組は 1 つも渡さず、ちょうどなら 4 KB を超える値も渡す", async () => {
    const w = setup();
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) ids.push(await w.secret("user", `ACME_FILE_${n}`, String(n).repeat(32_768)));
    expect(await w.receive(await w.started({ secret_ids: ids }))).toMatchObject({ secretIds: ids, secrets: expect.arrayContaining([{ name: "ACME_FILE_8", kind: "env", value: "8".repeat(32_768) }]) });
    const over = await w.secret("user", "ACME_FILE_9", "x");
    expect(await w.receive(await w.started({ secret_ids: [...ids, over] }))).toEqual({ refusal: "secrets_too_large" });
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

  it("再起動（#1494）は選び直させず、今渡している組をそのまま再開へ渡す", async () => {
    const w = setup();
    await w.secret("team", "ACME_TOKEN", "team-value-1");
    const asked = await w.secret("team", "ACME_PROD", "prod-value-1", { delivery: "ask" });
    w.session({ session_id: SES, repository: "acme/Web", state: "running", secret_ids: [asked as never] });
    expect(await w.call(ME, "session_containers.restart", { machine_id: MCH, session_id: SES }, false)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: 2, kind: "stopped" }], w.now.ms, undefined, { userId: OWNER, clock: w.clock, audit: () => [] as never })).toEqual(["recorded"]);
    expect(await w.receive(SES, 3)).toMatchObject({ secretIds: [asked] });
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
    // フロントは、一覧の secret_ids から、まだ渡していないものだけを選ばせる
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
    expect(await give(w, [a])).toEqual(refusalAtLimit("too_many_secrets", { now: 65, limit: 64, unit: "items", reduce: "remove" }));
  });
});

describe("動いているセッションへ届ける（届ける道と会話への知らせ、#1440）", () => {
  const give = (w: ReturnType<typeof setup>, secret_ids: readonly string[]) => w.call(ME, "session_secrets.give", { machine_id: MCH, session_id: SES, secret_ids }, false);
  const row = (w: ReturnType<typeof setup>) => w.table.rows("local").find((r) => r["session_id"] === SES && r["generation"] !== undefined);
  const wanted = (w: ReturnType<typeof setup>) => sessionSecretsWanted(w.db, { row: w.machineRow() }, w.now.ms);
  const conversation = (w: ReturnType<typeof setup>, role: "organizer" | "butler") =>
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: `${role}-1`, name: "", role, started_at: new Date(w.now.ms).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(w.now.ms / 1000) + 86_400 }));
  const audit = (w: ReturnType<typeof setup>) => (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem(w, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds });
  const audits = (w: ReturnType<typeof setup>) => w.table.rows("audit").filter((r) => r["operation"] === "local_inputs.create");
  const placed = (w: ReturnType<typeof setup>, revision: number, generation = 1, missing?: ("aws" | "gcloud")[], failures?: CliFailure[]) =>
    sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation, kind: "secrets_placed", revision, ...(missing === undefined ? {} : { missing_clis: missing }), ...(failures === undefined ? {} : { cli_failures: failures }) }], w.now.ms, undefined, { userId: OWNER, clock: w.clock, audit: audit(w) });
  const notices = async (w: ReturnType<typeof setup>) => (await readInputs(w.db, MCH, w.now.ms)).map(({ session_id, answers, origin }) => ({ session_id, text: answers[0] ?? "", origin }));
  // 始めた組を置いて動いている、読み込みの仕組みのあるセッション
  const live = (w: ReturnType<typeof setup>, first: string) => w.session({ secret_ids: [first as never], live_secrets: true, resumed_at: new Date(w.now.ms).toISOString(), secrets_placed: { revision: 0, secret_ids: [first as never] } });

  it("足した組の版をハートビートで知らせ、動いているセッションへ今の組のすべてを版と包んで渡す", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "ACME_PROD", "prod-value-1", { kind: "file", delivery: "ask" });
    live(w, first);
    expect(await wanted(w)).toEqual([]);
    expect(await w.receive(SES)).toEqual({ refusal: "not_starting" });
    await give(w, [added]);
    expect(await wanted(w)).toEqual([{ session_id: SES, generation: 1, revision: 1 }]);
    expect(await w.receive(SES)).toMatchObject({ revision: 1, secretIds: [first, added], secrets: [{ name: "ACME_TOKEN", value: "team-value-1" }, { name: "ACME_PROD", kind: "file", value: "prod-value-1" }] });
    // 前の世代と、席を外した人には渡さない
    expect(await w.receive(SES, 2)).toEqual({ refusal: "not_starting" });
    await w.unseat(TEAM, OWNER);
    expect([await wanted(w), await w.receive(SES)]).toEqual([[], { refusal: "no_seat" }]);
  });

  it("読み込みの仕組みの無い前のセッションと、相談のセッションには届けない", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "ACME_PROD", "prod-value-1");
    w.session({ secret_ids: [first as never] });
    await give(w, [added]);
    expect(row(w)).toMatchObject({ secrets_revision: 1 });
    expect([await wanted(w), await w.receive(SES)]).toEqual([[], { refusal: "not_starting" }]);
  });

  it("置けた知らせで版を残し、足した名前・種類・用途をオーガナイザーとバトラーの会話へ送る。値は会話にも記録にも出ない", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "ACME_PROD", "prod-value-1", { kind: "file", delivery: "ask", description: "本番の読み取り用" });
    live(w, first);
    conversation(w, "organizer");
    conversation(w, "butler");
    await give(w, [added]);
    expect(await placed(w, 1)).toEqual(["recorded"]);
    expect(row(w)).toMatchObject({ secrets_placed: { revision: 1, secret_ids: [first, added] } });
    expect(await wanted(w)).toEqual([]);
    const sent = await notices(w);
    expect(sent.map(({ session_id, origin }) => [session_id, origin]).sort()).toEqual([
      ["butler-1", "secrets_given"],
      ["organizer-1", "secrets_given"],
    ]);
    expect(sent[0]!.text).toContain("ACME_PROD（ファイル（環境変数がパスを持つ））: 本番の読み取り用");
    // 前から渡していたものは、足したものとして知らせない
    expect(sent[0]!.text).not.toContain("ACME_TOKEN");
    expect(JSON.stringify([w.table.rows("local"), audits(w)])).not.toContain("prod-value-1");
    expect(audits(w)).toHaveLength(2);
    // 同じ知らせが届き直しても、二度は送らない
    expect(await placed(w, 1)).toEqual(["closed"]);
    expect(await notices(w)).toHaveLength(2);
  });

  it("知らせに、ツールの名前と何の値かと用途を書き、値は書かない。人に見せる名前も読める（#2313）", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const slack = await w.secret("project", "SLACK_BOT_TOKEN", "slack-value-1", { tool: "slack", description: "Slack への投稿" });
    live(w, first);
    conversation(w, "organizer");
    await give(w, [slack]);
    expect(await placed(w, 1)).toEqual(["recorded"]);
    const [sent] = await notices(w);
    expect(sent?.text).toContain("- SLACK_BOT_TOKEN（Slack の Bot User OAuth Token。環境変数）: Slack への投稿");
    expect(sent?.text).not.toContain("slack-value-1");
    expect(readSecretsNotice(sent!.text)).toEqual({ names: ["SLACK_BOT_TOKEN"], missing: [] });
  });

  it("入れられなかったクラウドの CLI があれば、知らせにその名前と次の再開で入れ直すことを添える。入ったときは書かない（#1440）", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "AWS_CONFIG_FILE", "[profile acme]", { kind: "file", tool: "aws_sso", description: undefined });
    live(w, first);
    conversation(w, "organizer");
    await give(w, [added]);
    expect(await placed(w, 1, 1, ["aws"], [{ cli: "aws", step: "signature_verify", exit_code: 1 }])).toEqual(["recorded"]);
    const [sent] = await notices(w);
    expect(sent?.text).toContain("- AWS_CONFIG_FILE（AWS の SSO の設定ファイル。ファイル（環境変数がパスを持つ））\n");
    expect(sent?.text).toContain("`aws`（失敗した段 signature_verify、終了コード 1） を入れられませんでした。値は SDK とほかの道具から使えます。CLI は次の再開で入れ直します。");
    expect(sent?.text).not.toContain("[profile acme]");

    const v = setup();
    const before = await v.secret("team", "ACME_TOKEN", "team-value-1");
    const config = await v.secret("project", "AWS_CONFIG_FILE", "[profile acme]", { kind: "file" });
    live(v, before);
    conversation(v, "organizer");
    await give(v, [config]);
    await placed(v, 1);
    expect((await notices(v))[0]?.text).not.toContain("入れられませんでした");
  });

  it("一度外れたシークレットを渡し直すと、AI への文には名前と用途が載り、人に見せるものは無い。新しいものと一緒なら、新しいものだけを見せる（#2032）", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "ACME_PROD", "prod-value-1", { delivery: "ask", description: "本番の読み取り用" });
    const other = await w.secret("project", "ACME_OTHER", "other-value-1", { delivery: "ask" });
    live(w, first);
    conversation(w, "organizer");
    // 渡す組から外して再開し、動いている状態に戻す。知らせた記録は残る
    const resumedWithout = (generation: number) => {
      const before = row(w)!;
      w.session({ secret_ids: [first as never], live_secrets: true, generation, secrets_revision: before["secrets_revision"] as number, secrets_placed: { revision: before["secrets_revision"] as number, secret_ids: [first as never] }, secrets_noticed: before["secrets_noticed"] as never });
    };
    const texts = async () => (await notices(w)).map(({ text }) => text);
    await give(w, [added]);
    await placed(w, 1);
    expect((await texts()).map(readSecretsNotice)).toEqual([{ names: ["ACME_PROD"], missing: [] }]);

    resumedWithout(2);
    await give(w, [added]);
    expect(await placed(w, 2, 2)).toEqual(["recorded"]);
    const again = (await texts()).filter((text) => readSecretsNotice(text)?.names.length === 0);
    expect(again).toHaveLength(1);
    expect(again[0]).toContain("ACME_PROD（環境変数）: 本番の読み取り用");

    resumedWithout(3);
    await give(w, [added, other]);
    await placed(w, 3, 3);
    expect((await texts()).map((text) => readSecretsNotice(text)?.names)).toContainEqual(["ACME_OTHER"]);
    expect(JSON.stringify([w.table.rows("local"), audits(w)])).not.toMatch(/prod-value-1|other-value-1/);
  });

  it("知らせる会話が無ければ、知らせたことにしない", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const added = await w.secret("project", "ACME_PROD", "prod-value-1");
    live(w, first);
    await give(w, [added]);
    expect(await placed(w, 1)).toEqual(["recorded"]);
    expect(row(w)).not.toHaveProperty("secrets_noticed");
  });

  it("置いた後にまた足していれば、その知らせは受けず、次に届けた組で足したものをまとめて知らせる。バトラーのいないセッションはオーガナイザーだけ", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    const second = await w.secret("project", "ACME_SECOND", "second-value-1");
    const third = await w.secret("project", "ACME_THIRD", "third-value-1");
    live(w, first);
    conversation(w, "organizer");
    await give(w, [second]);
    await give(w, [third]);
    expect(await placed(w, 1)).toEqual(["closed"]);
    expect(await wanted(w)).toEqual([{ session_id: SES, generation: 1, revision: 2 }]);
    expect(await placed(w, 2)).toEqual(["recorded"]);
    const [notice, ...rest] = await notices(w);
    expect([notice?.session_id, rest]).toEqual(["organizer-1", []]);
    expect(notice?.text).toContain("ACME_SECOND");
    expect(notice?.text).toContain("ACME_THIRD");
  });

  it("始めるか再開して動いたら、置いた組と読み込みの仕組みの有無を行に残し、一覧に出す", async () => {
    const w = setup();
    const first = await w.secret("team", "ACME_TOKEN", "team-value-1");
    w.session({ state: "resuming", instruction: "start", secret_ids: [first as never], secrets_revision: 2, live_secrets: true });
    expect(await sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: 1, kind: "running" }], w.now.ms)).toEqual(["recorded"]);
    expect(row(w)).toMatchObject({ state: "running", secrets_placed: { revision: 2, secret_ids: [first] } });
    expect(row(w)).not.toHaveProperty("live_secrets");
    const listed = async () => (await w.read(ME, "session_containers.list", {})).items.find((s) => s["session_id"] === SES);
    expect(await listed()).not.toHaveProperty("live_secrets");
    w.session({ state: "resuming", instruction: "start", generation: 2 });
    expect(await sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: 2, kind: "running", live_secrets: true }], w.now.ms)).toEqual(["recorded"]);
    expect(await listed()).toMatchObject({ live_secrets: true });
  });
});

describe("変えた値と消した値を、動いているセッションへ届ける（値の変更と削除、#2185）", () => {
  const row = (w: ReturnType<typeof setup>) => w.table.rows("local").find((r) => r["session_id"] === SES && r["generation"] !== undefined);
  const wanted = (w: ReturnType<typeof setup>) => sessionSecretsWanted(w.db, { row: w.machineRow() }, w.now.ms);
  const place = { holder: "team", team_id: TEAM };
  const kept = { kind: "env", delivery: "always", project_ids: [PRJ] };
  const update = async (w: ReturnType<typeof setup>, secret_id: string, over: object, version = 1) => expect(await w.read(ME, "secrets.update", { ...place, secret_id, ...kept, version, ...over })).toMatchObject({ ok: true });
  const remove = async (w: ReturnType<typeof setup>, secret_id: string) => expect(await w.read(ME, "secrets.delete", { ...place, secret_id, version: 1 })).toMatchObject({ ok: true });
  const placed = (w: ReturnType<typeof setup>, revision: number) => sessionReportsCreate(w.db, MCH, [{ session_id: SES, generation: 1, kind: "secrets_placed", revision }], w.now.ms, undefined, { userId: OWNER, clock: w.clock, audit: () => [] as never });
  // 2 つを渡して動いている、読み込みの仕組みのあるセッション。登録と変更の間は時刻を進める
  const running = async (over: object = {}) => {
    const w = setup();
    const ids = [await w.secret("team", "ACME_TOKEN", "old-value-123"), await w.secret("team", "ACME_URL", "url-value-123")] as const;
    w.session({ secret_ids: [...ids] as never, live_secrets: true, resumed_at: new Date(w.now.ms).toISOString(), secrets_placed: { revision: 0, secret_ids: [...ids] as never }, ...over });
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(w.now.ms).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(w.now.ms / 1000) + 86_400 }));
    w.now.ms += 1000;
    return { w, ids };
  };

  it("値を入れ直すと、次のハートビートで版を上げて今の組を届け、置けたら止まる。会話には知らせない", async () => {
    const { w, ids } = await running();
    expect(await wanted(w)).toEqual([]);
    await update(w, ids[0], { value: "new-value-123" });
    w.now.ms += 1000;
    expect(await wanted(w)).toEqual([{ session_id: SES, generation: 1, revision: 1 }]);
    // 置くまでは同じ版を待たせ、ハートビートのたびに版を上げない
    w.now.ms += 1000;
    expect(await wanted(w)).toEqual([{ session_id: SES, generation: 1, revision: 1 }]);
    expect(await w.receive(SES)).toMatchObject({ revision: 1, secrets: [{ name: "ACME_TOKEN", value: "new-value-123" }, { name: "ACME_URL", value: "url-value-123" }] });
    expect(await placed(w, 1)).toEqual(["recorded"]);
    expect(await wanted(w)).toEqual([]);
    expect(await readInputs(w.db, MCH, w.now.ms)).toEqual([]);
    expect(JSON.stringify([w.table.rows("local"), w.table.rows("audit")])).not.toContain("new-value-123");
  });

  it("受け取った後、置けたと知らせる前にまた変えた値も、見落とさずに次の版で届ける", async () => {
    const { w, ids } = await running();
    await update(w, ids[0], { value: "new-value-123" });
    w.now.ms += 1000;
    await wanted(w);
    await w.receive(SES);
    w.now.ms += 1000;
    await update(w, ids[0], { value: "newer-value-1" }, 2);
    w.now.ms += 1000;
    expect(await placed(w, 1)).toEqual(["recorded"]);
    expect(await wanted(w)).toMatchObject([{ revision: 2 }]);
    expect(await w.receive(SES)).toMatchObject({ revision: 2, secrets: [{ value: "newer-value-1" }, {}] });
  });

  it("消したものは組から先に外し、残りを届ける。すべて消えれば空の組を届ける", async () => {
    const { w, ids } = await running();
    await remove(w, ids[0]);
    expect(await wanted(w)).toMatchObject([{ revision: 1 }]);
    expect(row(w)).toMatchObject({ secret_ids: [ids[1]] });
    expect(await w.receive(SES)).toMatchObject({ revision: 1, secrets: [{ name: "ACME_URL" }] });
    await placed(w, 1);
    await remove(w, ids[1]);
    expect(await wanted(w)).toMatchObject([{ revision: 2 }]);
    expect(await w.receive(SES)).toMatchObject({ revision: 2, secrets: [] });
    expect(await placed(w, 2)).toEqual(["recorded"]);
    expect(await wanted(w)).toEqual([]);
    expect(await readInputs(w.db, MCH, w.now.ms)).toEqual([]);
  });

  it("渡すプロジェクトから外しただけでは、渡した組を変えない。ほかの値を届けるときは、外したものを組から先に外して残りを届ける", async () => {
    const { w, ids } = await running();
    await update(w, ids[0], { project_ids: [] });
    expect(await wanted(w)).toEqual([]);
    expect(row(w)).toMatchObject({ secret_ids: [...ids] });
    await update(w, ids[1], { value: "new-url-value" });
    expect(await wanted(w)).toMatchObject([{ revision: 1 }]);
    expect(await w.receive(SES)).toMatchObject({ secretIds: [ids[1]], secrets: [{ name: "ACME_URL", value: "new-url-value" }] });

    // 後から足したときも、外したものが残りの受け渡しを止めない
    const other = await running();
    await update(other.w, other.ids[0], { project_ids: [] });
    const added = await other.w.secret("team", "ACME_ADDED", "added-value-1");
    expect(await other.w.call(ME, "session_secrets.give", { machine_id: MCH, session_id: SES, secret_ids: [added] }, false)).toMatchObject({ ok: true });
    expect(await wanted(other.w)).toMatchObject([{ revision: 2 }]);
    expect(await other.w.receive(SES)).toMatchObject({ secretIds: [other.ids[1], added] });
  });

  it("値を入れ替えた日時のある行は、その日時だけを見て、値のほかの変更では届け直さない", async () => {
    const { w, ids } = await running();
    const seeded = w.table.rows("secrets").find((r) => r["sk"] === `SECRET#${ids[0]}`)!;
    const at = (ms: number) => new Date(ms).toISOString();
    w.table.seed("secrets", { ...seeded, value_updated_at: at(w.now.ms - 5000), updated_at: at(w.now.ms) });
    expect(await wanted(w)).toEqual([]);
    w.table.seed("secrets", { ...seeded, value_updated_at: at(w.now.ms), updated_at: at(w.now.ms) });
    expect(await wanted(w)).toMatchObject([{ revision: 1 }]);
  });

  it("読み込みの仕組みの無いセッション・止まったセッション・席を外された人・移している途中のプロジェクトでは、組も版も変えない", async () => {
    const untouched = async ({ w, ids }: Awaited<ReturnType<typeof running>>, before: () => unknown = () => undefined) => {
      await remove(w, ids[0]);
      await before();
      expect(await wanted(w)).toEqual([]);
      expect(row(w)).toMatchObject({ secret_ids: [...ids] });
      expect(row(w)).not.toHaveProperty("secrets_revision");
    };
    await untouched(await running({ live_secrets: undefined }));
    await untouched(await running({ state: "stopped" }));
    const unseated = await running();
    await untouched(unseated, () => unseated.w.unseat(TEAM, OWNER));
    const moving = await running();
    await untouched(moving, () => moving.w.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(1)}` as never }));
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
    const { sealed, revision } = sessionSecretsResponse.parse(bodyOf(response));
    // 始めるときの組は、後から足していないので版 0
    expect(revision).toBe(0);
    expect(JSON.parse(await key.open(sealed!))).toContainEqual({ name: "ACME_TOKEN", kind: "env", value: VALUE });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ target_ids: expect.arrayContaining([session, secret, mine]), result: { outcome: "ok" } });
    const digest = createHash("sha256").update(VALUE).digest();
    const seen = JSON.stringify([response, audits(), e.table.rows("local"), lines]);
    for (const trace of [VALUE, digest.toString("hex"), digest.toString("base64"), Buffer.from(VALUE).toString("base64")]) expect(seen).not.toContain(trace);
    expect(JSON.stringify([audits(), lines])).not.toContain("ACME_TOKEN");

    // チームの持ち主は、その人へ渡したことのある名前を読める。本人の置き場のものは残らない
    const givenRows = e.table.rows("local").filter((r) => String(r["sk"]).startsWith("GIVEN#"));
    // 名前の期限は、操作の記録（90 日）と別の 1 年
    expect(givenRows.map((r) => Number(r["expire_at"]) - Math.floor(Date.parse(String(r["given_at"])) / 1000))).toEqual([365 * 86_400]);
    for (const row of givenRows) w.table.seed("local", row);
    const given = { team_id: TEAM, user_id: OWNER };
    expect((await w.read(ME, "given_secrets.list", given)).items).toMatchObject([{ secret_id: secret, name: "ACME_TOKEN" }]);
    expect(await w.read(HIM, "given_secrets.list", given)).toMatchObject({ ok: false, status: 403 });
    expect(await w.read(OUT, "given_secrets.list", given)).toEqual(refusal(404, "not_found"));
  });

  it("ミッションのセッションには、1 回に収まらない分を next_after で知らせ、after で続きを返す（#2413）", async () => {
    const w = setup();
    for (let k = 0; k < 65; k += 1) await w.secret("user", `ACME_KEY_${k}`, `value-${k}`, { project_ids: [] });
    w.session({ instruction: "start", state: "preparing", consultation: { theme_id: `thm_${uuid(1)}` as never, web: false, mission: true } });
    const e = await newEnv();
    for (const name of ["teams", "projects", "secrets"] as const) for (const row of w.table.rows(name)) e.table.seed(name, row);
    e.table.seed("local", w.table.rows("local").find((r) => String(r["sk"]).startsWith("CONTAINER#"))!);
    const handler = createMachineHandler(e.deps, createLocalMachineRoutes({ decrypt }), createApprovalMachineRoutes({ github: null }));
    const features = "mission,account_secrets";
    const first = await send({ ...e, handler }, { body: heartbeatBody({}, e.key), features });
    const key = await createOpeningKey("session-secrets");
    const token = String(bodyOf(first)["token"]);
    let nonce = serverNonceOf(first);
    const ask = async (more: object) => {
      const response = await send({ ...e, handler }, { path: PATH, body: { session_id: SES, generation: 1, public_key: key.publicKey, ...more }, token, nonce, features });
      expect(response.statusCode).toBe(200);
      nonce = serverNonceOf(response);
      const { sealed, next_after } = sessionSecretsResponse.parse(bodyOf(response));
      return { next_after, count: sessionSecrets.parse(JSON.parse(await key.open(sealed!))).length };
    };
    const { next_after, count } = await ask({});
    expect([count, next_after]).toEqual([64, expect.stringMatching(/^sec_/)]);
    expect(await ask({ after: next_after })).toEqual({ count: 1, next_after: undefined });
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
  expect(await createSecretDecryptor("acme-key", client as never)({ ciphertext: new Uint8Array([9]) }, ref)).toBe("acme-value");
  expect(sent).toEqual([{ KeyId: "acme-key", CiphertextBlob: new Uint8Array([9]), EncryptionContext: { purpose: "secret", ...ref } }]);
});
