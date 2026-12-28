import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { cloudTokens, cloudTokensResponse } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { createLogger } from "@nd-factory/core/log";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { readCloudSigningConfig } from "../../src/modules/cloud-oidc/config.ts";
import type { CloudSigner } from "../../src/modules/cloud-oidc/tokens.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { issueCloudTokens } from "../../src/modules/local/cloud-tokens.ts";
import { sessionInstructions } from "../../src/modules/local/containers.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { publicJwkOf } from "../../src/modules/oidc-signing/keys.ts";
import { bodyOf, newEnv, register, send } from "./machine-harness.ts";
import { delegation, human, MCH, MCH2, MEMBER, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// クラウドの連携（#1019。docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）。プロジェクトの設定の操作と、証明を出す要求を、
// 偽の表と手元の RSA のキーで動かす。値はすべて作り物

const ISSUER = "https://api.example.com/oidc/cloud";
const ROLE = "arn:aws:iam::123456789012:role/acme-deploy";
const PROVIDER = "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory";
const SERVICE_ACCOUNT = "acme-reader@acme-project.iam.gserviceaccount.com";
const PROJECT_KEY = { pk: `PROJECT#${PRJ}`, sk: "PROJECT" };
const SUBJECT = `${TEAM}:${PRJ}`;

const KEYS = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SPKI = new Uint8Array(KEYS.publicKey.export({ format: "der", type: "spki" }));
const SIGNER: CloudSigner = {
  config: { issuer: ISSUER, signingKeys: [{ slot: "k1", keyArn: "acme-key" }], activeSlot: "k1" },
  signer: { publicKey: async () => SPKI, sign: async (_slot, message) => new Uint8Array(sign("sha256", message, KEYS.privateKey)) },
};

// 署名を確かめて、ヘッダーと claim を読む
function opened(token: string) {
  const [header, payload, signature] = token.split(".") as [string, string, string];
  const key = createPublicKey({ key: publicJwkOf(SPKI) as never, format: "jwk" });
  expect(verify("sha256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(true);
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  return { header: read(header), claims: read(payload) };
}

function setup(cloudIssuer: string | null = ISSUER) {
  const w = world({ ...(cloudIssuer === null ? {} : { cloudIssuer }), encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  const version = () => Number(w.table.row("projects", PROJECT_KEY)?.["version"]);
  const update = (item: object, who = human(OWNER)) => w.read(who, "cloud_federations.update", { project_id: PRJ, version: version(), delivery: "always", ...item });
  const aws = (role_arn: string | null = ROLE, who = human(OWNER)) => update({ cloud: "aws", role_arn }, who);
  const gcp = (provider: string | null = PROVIDER, service_account: string | null = null) => update({ cloud: "gcp", provider, service_account });
  const shown = async (who = human(OWNER)) => (await w.read(who, "projects.get", { project_id: PRJ })).item["cloud_federation"];
  const session = (over: Partial<SessionContainerRow> = {}) => w.session({ clouds: ["aws", "gcp"], ...over });
  const machineRow = (id: string) => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${id}` }) as unknown as MachineRow;
  // 受け取って開いた証明。出なければ、断った理由
  const issue = async (over: { generation?: number; machineId?: string; signer?: CloudSigner | undefined } = {}) => {
    const key = await createOpeningKey("cloud-tokens");
    const request = { session_id: SES, generation: over.generation ?? 1, public_key: key.publicKey };
    const issued = await issueCloudTokens(w.db, machineRow(over.machineId ?? MCH), request, w.now.ms, "signer" in over ? over.signer : SIGNER);
    return issued.ok ? { tokens: cloudTokens.parse(JSON.parse(await key.open(issued.sealed))) } : { refusal: issued.refusal };
  };
  return { ...w, version, update, aws, gcp, shown, session, issue };
}

describe("プロジェクトの設定（cloud_federations.update）", () => {
  it("持ち主がクラウドごとに決めて消せ、ほかのクラウドの設定は残る。メンバーは読めるだけ", async () => {
    const w = setup();
    expect(await w.shown()).toEqual({ issuer: ISSUER, subject: SUBJECT, aws: null, gcp: null });
    expect(await w.aws()).toMatchObject({ ok: true, item: { project_id: PRJ, version: 2 } });
    expect(await w.update({ cloud: "gcp", provider: PROVIDER, service_account: SERVICE_ACCOUNT, delivery: "ask" })).toMatchObject({ ok: true });
    const both = { aws: { role_arn: ROLE, delivery: "always" }, gcp: { provider: PROVIDER, service_account: SERVICE_ACCOUNT, delivery: "ask" } };
    expect(await w.shown(human(MEMBER))).toMatchObject(both);
    expect(await w.aws(null)).toMatchObject({ ok: true });
    expect(await w.shown()).toMatchObject({ ...both, aws: null });
    await w.gcp(null);
    expect(w.table.row("projects", PROJECT_KEY)).not.toHaveProperty("cloud_federation");
  });

  it("委任・メンバー・席の無い人・古い版の要求を断る", async () => {
    const w = setup();
    expect(await w.aws(ROLE, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await w.aws(ROLE, human(MEMBER))).toEqual(refusal(403, "role_insufficient"));
    expect(await w.aws(ROLE, human(OUTSIDER))).toEqual(refusal(404, "not_found"));
    await w.aws();
    expect(await w.update({ cloud: "aws", role_arn: null, version: 1 })).toEqual(refusal(409, "version_mismatch"));
    expect(await w.shown()).toMatchObject({ aws: { role_arn: ROLE } });
  });

  it.each([
    ["ロールでない ARN", { cloud: "aws", role_arn: ROLE.replace(":role/", ":user/") }],
    ["証明の対象者が違うパーティションのロール", { cloud: "aws", role_arn: ROLE.replace("arn:aws:", "arn:aws-cn:") }],
    ["プロジェクトの番号でなく ID を書いたプロバイダ", { cloud: "gcp", provider: PROVIDER.replace("123456789012", "acme-project"), service_account: null }],
    ["URL を差し込めるサービスアカウント", { cloud: "gcp", provider: PROVIDER, service_account: "a/../b@acme-project.iam.gserviceaccount.com" }],
  ])("%sは受けない", async (_name, item) => {
    const w = setup();
    expect(await w.update(item)).toMatchObject({ ok: false, status: 400 });
    expect(await w.shown()).toMatchObject({ aws: null, gcp: null });
  });

  it("連携を使わない設置では、設定を出さず、決めることもできない", async () => {
    const w = setup(null);
    expect(await w.shown()).toBeNull();
    expect(await w.aws()).toEqual(refusal(409, "cloud_federation_unconfigured"));
    expect(w.version()).toBe(1);
  });

  it("プロジェクトを別のチームへ移すか、アーカイブすると消える", async () => {
    const moved = setup();
    moved.seat(OTHER_TEAM, OWNER, "member");
    await moved.aws();
    const transfer = await moved.call(human(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: moved.version() });
    expect(await moved.read(human(OUTSIDER), "project_transfers.accept", { transfer_id: transfer.item["transfer_id"], team_id: OTHER_TEAM, version: moved.version() })).toMatchObject({ ok: true });
    expect(await moved.shown(human(OUTSIDER))).toEqual({ issuer: ISSUER, subject: `${OTHER_TEAM}:${PRJ}`, aws: null, gcp: null });

    const archived = setup();
    await archived.aws();
    expect(await archived.read(human(OWNER), "projects.archive", { project_id: PRJ, version: archived.version() })).toMatchObject({ ok: true });
    expect(archived.table.row("projects", PROJECT_KEY)).not.toHaveProperty("cloud_federation");
  });
});

describe("セッションへ渡す証明", () => {
  async function configured() {
    const w = setup();
    await w.aws();
    await w.gcp(PROVIDER, SERVICE_ACCOUNT);
    w.session();
    return w;
  }

  it("クラウドごとに、公開の端点のキーで検証できる期限 1 時間の証明を出す", async () => {
    const w = await configured();
    const { tokens } = await w.issue();
    const iat = Math.floor(w.now.ms / 1000);
    const common = { iss: ISSUER, sub: SUBJECT, iat, nbf: iat, exp: iat + 3600, team_id: TEAM, project_id: PRJ, user_id: OWNER, session_id: SES };
    const [aws, gcp] = [opened(tokens!.aws!.token), opened(tokens!.gcp!.token)];
    expect(aws.header).toEqual({ alg: "RS256", typ: "JWT", kid: publicJwkOf(SPKI).kid });
    expect(aws.claims).toEqual({ ...common, aud: "sts.amazonaws.com", jti: expect.any(String) });
    expect(gcp.claims).toEqual({ ...common, aud: PROVIDER, jti: expect.any(String) });
    expect(aws.claims["jti"]).not.toBe(gcp.claims["jti"]);
    expect(tokens).toMatchObject({ expires_at: new Date((iat + 3600) * 1000).toISOString(), aws: { role_arn: ROLE, session_name: SES } });
    expect(JSON.parse(tokens!.gcp!.credentials)).toMatchObject({
      type: "external_account",
      audience: PROVIDER,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      credential_source: { file: "/run/nd-secrets/cloud/gcp-token" },
      service_account_impersonation_url: expect.stringContaining(`/${SERVICE_ACCOUNT}:generateAccessToken`),
    });
  });

  it("サービスアカウントを決めていなければ、なりすましの URL を付けない", async () => {
    const w = await configured();
    await w.gcp();
    expect(JSON.parse((await w.issue()).tokens!.gcp!.credentials)).not.toHaveProperty("service_account_impersonation_url");
  });

  it("始める途中と動いている間は、決めたクラウドの分だけを出す", async () => {
    const w = await configured();
    for (const over of [{ state: "preparing", instruction: "start" }, { state: "resuming", instruction: "start" }, { state: "running", instruction: null }] as const) {
      w.session({ ...over, clouds: ["aws"] });
      expect(Object.keys((await w.issue()).tokens!).sort(), over.state).toEqual(["aws", "expires_at"]);
    }
  });

  it("止めているか止まったセッション・違うマシン・前の世代・渡すと決めていないセッションには出さない", async () => {
    const w = await configured();
    expect(await w.issue({ machineId: MCH2 })).toEqual({ refusal: "not_live" });
    expect(await w.issue({ generation: 2 })).toEqual({ refusal: "not_live" });
    for (const over of [{ state: "stopping", instruction: "stop" }, { state: "stopped", instruction: null }, { state: "failed", instruction: null }] as const) {
      w.session(over);
      expect(await w.issue(), over.state).toEqual({ refusal: "not_live" });
    }
    for (const clouds of [undefined, []]) {
      w.session({ clouds });
      expect(await w.issue()).toEqual({ refusal: "nothing_chosen" });
    }
  });

  it("席を外された人・移している途中か移ったプロジェクト・設定を消したクラウドがあるセッションには、次の分を出さない", async () => {
    const unseated = await configured();
    expect(await unseated.issue()).toHaveProperty("tokens");
    await unseated.unseat(TEAM, OWNER);
    expect(await unseated.issue()).toEqual({ refusal: "no_seat" });

    const moved = await configured();
    moved.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(1)}` as never });
    expect(await moved.issue()).toEqual({ refusal: "assignment_changed" });
    moved.seat(OTHER_TEAM, OWNER, "member");
    moved.project(PRJ, OTHER_TEAM);
    expect(await moved.issue()).toEqual({ refusal: "assignment_changed" });

    const removed = await configured();
    await removed.aws(null);
    expect(await removed.issue()).toEqual({ refusal: "setting_gone" });
  });

  it.each<[string, CloudName]>([
    ["GOOGLE_APPLICATION_CREDENTIALS", "aws"],
    ["AWS_ROLE_ARN", "gcp"],
  ])("同じ名前のシークレット（%s）を渡すセッションには、そのクラウドの証明を出さない", async (name, left) => {
    const w = await configured();
    const made = await w.call(human(OWNER), "secrets.create", { holder: "project", project_id: PRJ, name, kind: "file", delivery: "ask", description: "見本", value: "acme-value-123" });
    expect(made).toMatchObject({ ok: true });
    w.session({ secret_ids: [made.item["secret_id"] as never] });
    expect(Object.keys((await w.issue()).tokens!).sort()).toEqual([left, "expires_at"].sort());
    w.session({ secret_ids: [made.item["secret_id"] as never], clouds: [left === "aws" ? "gcp" : "aws"] });
    expect(await w.issue()).toEqual({ refusal: "secret_preferred" });
    // 登録してあっても、このセッションに渡さないなら連携の分を出す
    w.session();
    expect(Object.keys((await w.issue()).tokens!).sort()).toEqual(["aws", "expires_at", "gcp"]);
  });

  it("連携を使わない設置では出さない", async () => {
    const w = await configured();
    expect(await w.issue({ signer: undefined })).toEqual({ refusal: "not_configured" });
  });
});

describe("セッションの一覧の clouds（#2229）", () => {
  it.each<[string, CloudName[] | undefined, object]>([
    ["渡すと決めたクラウドを返す", ["aws"], { clouds: ["aws"] }],
    ["渡すものが空なら返さない", [], {}],
    ["決めていなければ返さない", undefined, {}],
  ])("%s", async (_name, clouds, expected) => {
    const w = setup();
    w.session({ state: "stopped", clouds });
    const row = (await w.read(human(OWNER), "session_containers.list", {})).items.find((s) => s["session_id"] === SES)!;
    expect("clouds" in row ? { clouds: row["clouds"] } : {}).toEqual(expected);
  });
});

describe("始める指示の印（#1020）", () => {
  const handed = async (w: ReturnType<typeof setup>, withCloudTokens?: boolean) =>
    (await sessionInstructions(w.db, machineRow(w), { withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis: true, ...(withCloudTokens === undefined ? {} : { withCloudTokens }), nowMs: w.now.ms })).instructions;
  const machineRow = (w: ReturnType<typeof setup>) => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;

  it("受け取れる nd ランタイムには、渡すと決めたクラウドのある start にだけ印を付ける", async () => {
    const w = setup();
    w.session({ instruction: "start", state: "stopped" });
    expect((await handed(w, true))[0]).toMatchObject({ session_id: SES, kind: "start", cloud_tokens: true });
    w.session({ instruction: "start", state: "stopped", clouds: [] });
    expect((await handed(w, true))[0]).not.toHaveProperty("cloud_tokens");
    w.session({ instruction: "stop" });
    expect((await handed(w, true))[0]).not.toHaveProperty("cloud_tokens");
  });

  it("受け取れない前の版の nd ランタイムには印を付けず、連携を渡さない", async () => {
    const w = setup();
    w.session({ instruction: "start", state: "stopped" });
    for (const withCloudTokens of [false, undefined]) expect((await handed(w, withCloudTokens))[0]).not.toHaveProperty("cloud_tokens");
  });
});

describe("HTTP の経路", () => {
  async function exchange(cloudSigner: CloudSigner | null) {
    const w = setup();
    await w.aws();
    w.session();
    w.session({ clouds: ["aws"] });
    const e = await newEnv();
    for (const name of ["teams", "projects"] as const) for (const row of w.table.rows(name)) e.table.seed(name, row);
    e.table.seed("local", w.table.rows("local").find((r) => String(r["sk"]).startsWith("CONTAINER#"))!);
    const lines: string[] = [];
    const handler = createMachineHandler({ ...e.deps, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes(cloudSigner === null ? {} : { cloudSigner }), createApprovalMachineRoutes({ github: null }));
    const { token, nonce } = await register(e);
    const key = await createOpeningKey("cloud-tokens");
    const ask = () => send({ ...e, handler }, { path: "/v1/machine/cloud_tokens/list", body: { session_id: SES, generation: 1, public_key: key.publicKey }, token, nonce });
    const audits = () => e.table.rows("audit").filter((r) => r["operation"] === "machine.cloud_tokens.list");
    return { e, lines, key, ask, audits };
  }

  it("包んだ証明だけを返し、セッション・プロジェクト・証明の ID を操作の記録に残す。証明は応答・記録・表・ログに平文で出ない", async () => {
    const { e, lines, key, ask, audits } = await exchange(SIGNER);
    const response = await ask();
    expect(response.statusCode).toBe(200);
    const tokens = cloudTokens.parse(JSON.parse(await key.open(cloudTokensResponse.parse(bodyOf(response)).sealed!)));
    const token = tokens.aws!.token;
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ target_ids: expect.arrayContaining([SES, PRJ, opened(token).claims["jti"]]), result: { outcome: "ok" } });
    expect(JSON.stringify([response, audits(), e.table.rows("local"), lines])).not.toContain(token.split(".")[2]);
  });

  it("連携を使わない設置では、理由を返さずに null を返し、理由はログにだけ残す", async () => {
    const { lines, ask, audits } = await exchange(null);
    expect(bodyOf(await ask())).toEqual({ sealed: null, request_interval_seconds: expect.any(Number) });
    expect(lines.join("\n")).toContain("not_configured");
    expect(audits()[0]).toMatchObject({ result: { reasons: ["cloud_tokens_unavailable"] } });
  });
});

describe("readCloudSigningConfig", () => {
  const env = { CLOUD_OIDC_ISSUER: ISSUER, CLOUD_SIGNING_KEYS: JSON.stringify([{ slot: "k1", key_arn: "acme-key" }]), CLOUD_ACTIVE_SIGNING_KEY: "k1" };

  it("3 つの環境変数がそろえば設定を返し、無いか、使う枠が枠の中に無ければ null", () => {
    expect(readCloudSigningConfig(env)).toEqual(SIGNER.config);
    expect(readCloudSigningConfig({})).toBeNull();
    expect(readCloudSigningConfig({ ...env, CLOUD_ACTIVE_SIGNING_KEY: "k2" })).toBeNull();
  });
});
