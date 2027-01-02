import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { readSetupResult, SETUP_TEXTS, type SetupResult, setupScript } from "@nd-factory/contracts/cloud-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Pool, Role, World } from "./fake-cloud.ts";

// 準備のスクリプト（packages/contracts/data/cloud-setup/）を、偽の aws と gcloud で打つ

const ACCOUNT = "123456789012";
const ISSUER = "https://api.example.com/oidc/cloud";
const HOST = "api.example.com/oidc/cloud";
const SUBJECT = "team_acme:prj_web";
const OTHER = "team_acme:prj_other";
const READ_ONLY = "arn:aws:iam::aws:policy/ReadOnlyAccess";
const SECRET = "fake-secret-marker";
// 1 回の実行で何十回も打つので、型は先に 1 回だけ消しておく
const FAKE = stripTypeScriptTypes(readFileSync(new URL("./fake-cloud.ts", import.meta.url), "utf8"));
const WRITES = /^(create|attach|tag|put|delete|update|add|enable|set|remove|detach|untag)/;
const SERVICES = ["iam", "sts", "iamcredentials", "cloudresourcemanager"].map((name) => `${name}.googleapis.com`);

let dir: string;
let world: World;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nd-cloud-setup-"));
  writeFileSync(join(dir, "fake-cloud.mjs"), FAKE);
  for (const cli of ["aws", "gcloud"]) writeFileSync(join(dir, cli), `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "fake-cloud.mjs")}' ${cli} "$@"\n`);
  // 反映の遅れを待つ所で、本物の時間を待たない
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["aws", "gcloud", "sleep"]) chmodSync(join(dir, name), 0o755);
  world = {
    calls: [],
    faults: {},
    aws: { account: ACCOUNT, providers: [], roles: [] },
    gcp: { number: ACCOUNT, id: "acme-prod", services: [...SERVICES], pools: [], bindings: [{ role: "roles/owner", members: ["user:ops@example.com"] }], ancestors: {}, accounts: [] },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// 文は名前と、スクリプトが埋める値だけにする
const PARAMS: Record<string, string> = { progress: "{{step}}", stopped: "{{step}}", denied: "{{permissions}}", permissions: "{{permissions}}", made: "{{value}}", found: "{{value}}" };
const TEXTS = Object.fromEntries(SETUP_TEXTS.map((name) => [name, `[${name}] ${PARAMS[name] ?? ""}`])) as Record<(typeof SETUP_TEXTS)[number], string>;

function run(cloud: CloudName, { subject = SUBJECT, mode = "apply" as "check" | "apply", seen = "" } = {}) {
  const path = join(dir, "world.json");
  writeFileSync(path, JSON.stringify({ ...world, calls: [] }));
  const script = setupScript({ cloud, issuer: ISSUER, subject, mode, seen, notes: ["注記"], texts: TEXTS });
  const env = { PATH: `${dir}:/usr/local/bin:/usr/bin:/bin`, HOME: dir, TMPDIR: dir, ND_FAKE_CLOUD: path, AWS_SECRET_ACCESS_KEY: SECRET, AWS_SESSION_TOKEN: SECRET, CLOUDSDK_AUTH_ACCESS_TOKEN: SECRET };
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script], { env, encoding: "utf8" });
  world = JSON.parse(readFileSync(path, "utf8")) as World;
  const writes = world.calls.filter((call) => call.some((word) => WRITES.test(word)));
  const result = (): SetupResult => {
    // 標準出力は、結果の 1 つだけ
    expect(stdout, stderr).toMatch(/^nd-factory-result\.v1\.[\w-]+\.[0-9a-f]{8}\.end\n$/);
    const reading = readSetupResult(stdout, { cloud, issuer: ISSUER, subject });
    if (!reading.ok) throw new Error(reading.refusal);
    return reading.result;
  };
  return { status, stdout, stderr, writes, result };
}

const trust = (subject: string | string[], more: Record<string, unknown> = {}) => ({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Federated: `arn:aws:iam::${ACCOUNT}:oidc-provider/${HOST}` }, Action: "sts:AssumeRoleWithWebIdentity", Condition: { StringEquals: { [`${HOST}:aud`]: "sts.amazonaws.com", [`${HOST}:sub`]: subject } }, ...more }],
});
const role = (name: string, document: unknown, more: Partial<Role> = {}): Role => ({ RoleName: name, Arn: `arn:aws:iam::${ACCOUNT}:role/${name}`, AssumeRolePolicyDocument: document, tags: [], attached: [], inline: [], ...more });
const poolPath = (id: string) => `projects/${ACCOUNT}/locations/global/workloadIdentityPools/${id}`;
const pool = (id: string, condition?: string, more: Partial<Pool> = {}): Pool => ({
  name: poolPath(id),
  state: "ACTIVE",
  description: "",
  providers: [{ name: `${poolPath(id)}/providers/main`, state: "ACTIVE", oidc: { issuerUri: ISSUER }, attributeMapping: { "google.subject": "assertion.sub" }, ...(condition === undefined ? {} : { attributeCondition: condition }) }],
  ...more,
});
const withProvider = () => world.aws.providers.push({ arn: `arn:aws:iam::${ACCOUNT}:oidc-provider/${HOST}`, clients: ["sts.amazonaws.com"] });

describe("AWS", () => {
  it("1 回で準備が済み、新しく付ける権限は ReadOnlyAccess だけ。2 回目は何も作らず、同じロールを返す", () => {
    const first = run("aws");
    const [made] = world.aws.roles;
    expect(made).toMatchObject({ AssumeRolePolicyDocument: trust(SUBJECT), attached: [READ_ONLY], inline: [], tags: [{ Key: "nd-factory-setup", Value: "done" }] });
    expect(made!.RoleName).toMatch(/^nd-factory-[0-9a-f]{16}$/);
    expect(first.result()).toMatchObject({ account: { number: ACCOUNT, id: null }, candidates: [{ value: made!.Arn, created: true, permissions: ["ReadOnlyAccess"] }], hidden: false });
    const second = run("aws");
    expect(second.writes).toEqual([]);
    expect(second.result().candidates).toEqual([expect.objectContaining({ value: made!.Arn, created: false, permissions: ["ReadOnlyAccess"] })]);
  });

  it("どの段の直後で止まっても、次の実行で続きから最後まで進む", () => {
    const empty = structuredClone(world);
    for (const operation of ["create-open-id-connect-provider", "create-role", "attach-role-policy", "tag-role"]) {
      world = structuredClone(empty);
      world.faults[`iam ${operation}`] = { message: "Connection was closed", done: true, times: 1 };
      const stopped = run("aws");
      expect([stopped.status, stopped.stdout], operation).toEqual([1, ""]);
      expect(stopped.stderr).toContain("[stopped]");
      const next = run("aws");
      expect(next.result().candidates, operation).toEqual([expect.objectContaining({ permissions: ["ReadOnlyAccess"] })]);
      expect(world.aws.roles, operation).toEqual([expect.objectContaining({ attached: [READ_ONLY], tags: [{ Key: "nd-factory-setup", Value: "done" }] })]);
    }
  });

  it("名前の違うロールも、信頼の設定で見つける。権限が無くても足さず、今の権限を返す", () => {
    withProvider();
    world.aws.roles = [
      role("acme-admin", trust([OTHER, SUBJECT]), { attached: [`arn:aws:iam::${ACCOUNT}:policy/acme-admin`, "arn:aws:iam::aws:policy/AdministratorAccess"], inline: ["extra"] }),
      role("acme-bare", trust("ignored", { Action: ["sts:AssumeRole*"], Condition: { StringLike: { [`${HOST}:SUB`]: "team_acme:*", [`${HOST}:aud`]: "sts.amazonaws.com" } } })),
      role("acme-other", trust(OTHER)),
    ];
    const before = structuredClone(world.aws);
    const { writes, result } = run("aws");
    expect(writes).toEqual([]);
    expect(world.aws).toEqual(before);
    expect(result().candidates.map(({ value, permissions }) => [value.split("/")[1], permissions])).toEqual([
      ["acme-admin", [`${ACCOUNT}:policy/acme-admin`, "AdministratorAccess", "inline:extra"]],
      ["acme-bare", []],
    ]);
  });

  it("拒否の文・読めない条件・sub の条件の無い信頼は、使えるものに数えず、件数を返す", () => {
    withProvider();
    const allow = trust(SUBJECT).Statement[0]!;
    world.aws.roles = [
      role("denied", { Statement: [allow, { Effect: "Deny", Principal: "*", Action: "sts:*" }] }),
      role("odd", trust(SUBJECT, { Condition: { ...allow.Condition, IpAddress: { "aws:SourceIp": "192.0.2.0/24" } } })),
      role("open", trust(SUBJECT, { Condition: { StringEquals: { [`${HOST}:aud`]: "sts.amazonaws.com" } } })),
    ];
    const { result } = run("aws");
    expect(result()).toMatchObject({ undecided: 3, candidates: [{ created: true }] });
  });

  it("2 つ目のプロジェクトでも通り、1 つ目のロールと ID プロバイダを変えない", () => {
    run("aws", { subject: OTHER });
    const before = structuredClone(world.aws);
    expect(run("aws").result().candidates).toHaveLength(1);
    expect(world.aws.providers).toEqual(before.providers);
    expect(world.aws.roles[0]).toEqual(before.roles[0]);
    expect(world.aws.roles).toHaveLength(2);
  });

  it("名前が別の信頼を持つロールに使われていれば、末尾に番号を付ける", () => {
    run("aws");
    const name = world.aws.roles[0]!.RoleName;
    world.aws.roles = [role(name, trust(OTHER))];
    run("aws").result();
    expect(world.aws.roles.map(({ RoleName }) => RoleName)).toEqual([name, `${name}-2`]);
  });

  it("ID プロバイダに対象者が無ければ、足さずに止まる", () => {
    withProvider();
    world.aws.providers[0]!.clients = ["other"];
    const { status, stdout, stderr, writes } = run("aws");
    expect([status, stdout, writes]).toEqual([1, "", []]);
    expect(stderr).toContain("[audience]");
  });

  it("権限が足りなければ、止まった段と、足りない権限の名前を出す。名前を読めなければ、その段に要る権限を出す", () => {
    world.faults["iam create-role"] = { message: `An error occurred (AccessDenied) when calling the CreateRole operation: User: arn:aws:iam::${ACCOUNT}:user/<利用者> is not authorized to perform: iam:TagRole on resource: x`, times: 9 };
    const named = run("aws");
    expect([named.status, named.stdout]).toEqual([1, ""]);
    expect(named.stderr).toContain("[stopped] [stepRole]");
    expect(named.stderr).toMatch(/\[denied\] iam:TagRole\s*\n/);
    world.faults["iam create-role"] = { message: "An error occurred (AccessDenied)", times: 9 };
    expect(run("aws").stderr).toContain("[denied] iam:CreateRole iam:TagRole");
    world.faults["iam create-role"] = { message: "AccessDenied: with an explicit deny in a service control policy", times: 9 };
    expect(run("aws").stderr).toContain("[organization]");
  });

  it("作った直後の反映の遅れは試し直し、続けば 60 秒で諦める", () => {
    world.faults["iam attach-role-policy"] = { message: "An error occurred (NoSuchEntity)", times: 3 };
    expect(run("aws").result().candidates).toHaveLength(1);
    world.aws.roles = [];
    world.faults["iam attach-role-policy"] = { message: "An error occurred (NoSuchEntity)", times: 99 };
    const late = run("aws");
    expect([late.status, late.stdout]).toEqual([1, ""]);
    expect(late.writes.filter((call) => call.includes("attach-role-policy"))).toHaveLength(13);
  });

  it("check は何も作らずに様子を返し、その後に様子が変わっていれば apply は作らない", () => {
    const { stdout, writes } = run("aws", { mode: "check" });
    expect(writes).toEqual([]);
    const { seen, state } = JSON.parse(stdout) as { seen: string; state: SetupResult };
    expect(state).toMatchObject({ cloud: "aws", candidates: [] });
    withProvider();
    world.aws.roles = [role("acme-new", trust(SUBJECT))];
    const changed = run("aws", { seen });
    expect([changed.status, changed.stdout, changed.writes]).toEqual([1, "", []]);
    expect(changed.stderr).toContain("[changed]");
    Object.assign(world.aws, { roles: [], providers: [] });
    expect(run("aws", { seen }).result().candidates).toHaveLength(1);
  });
});

describe("Google Cloud", () => {
  const principal = (id: string, subject = SUBJECT) => `principal://iam.googleapis.com/${poolPath(id)}/subject/${subject}`;
  const wanted = (id: string, more: object) => expect.objectContaining({ value: `//iam.googleapis.com/${poolPath(id)}/providers/main`, ...more });

  it("無効な API を有効にし、1 回で準備が済む。付ける権限は roles/viewer だけ。2 回目は何も作らない", () => {
    world.gcp.services = [];
    const owners = structuredClone(world.gcp.bindings);
    const first = run("gcp");
    const [made] = world.gcp.pools;
    const id = made!.name.split("/").at(-1)!;
    expect(id).toMatch(/^nd-factory-[0-9a-f]{16}$/);
    expect(world.gcp.services).toEqual(SERVICES);
    expect(made).toMatchObject({ description: "nd-factory-setup:done", providers: [{ attributeCondition: `assertion.sub == '${SUBJECT}'`, oidc: { issuerUri: ISSUER } }] });
    expect(world.gcp.bindings).toEqual([...owners, { role: "roles/viewer", members: [principal(id)] }]);
    expect(first.result()).toMatchObject({ account: { number: ACCOUNT, id: "acme-prod" }, hidden: false, candidates: [{ value: `//iam.googleapis.com/${poolPath(id)}/providers/nd-factory`, service_account: null, created: true, permissions: ["roles/viewer"] }] });
    const second = run("gcp");
    expect(second.writes).toEqual([]);
    expect(second.result().candidates).toEqual([expect.objectContaining({ created: false, permissions: ["roles/viewer"] })]);
  });

  it("どの段の直後で止まっても、次の実行で続きから最後まで進む", () => {
    world.gcp.services = ["iam.googleapis.com"];
    const empty = structuredClone(world);
    for (const operation of ["services enable", "iam workload-identity-pools create", "iam workload-identity-pools providers create-oidc", "projects add-iam-policy-binding", "iam workload-identity-pools update"]) {
      world = structuredClone(empty);
      world.faults[operation] = { message: "ERROR: connection reset", done: true, times: 1 };
      const stopped = run("gcp");
      expect([stopped.status, stopped.stdout], operation).toEqual([1, ""]);
      run("gcp").result();
      expect(world.gcp.pools, operation).toEqual([expect.objectContaining({ description: "nd-factory-setup:done", providers: [expect.anything()] })]);
      expect(world.gcp.bindings.filter(({ role: name }) => name === "roles/viewer").length, operation).toBeGreaterThan(0);
    }
  });

  it("既にあるプロバイダの今の権限に、プールの全体と属性・フォルダに付いたものも数え、何も変えない", () => {
    world.gcp.pools = [pool("acme-pool", `google.subject=="${SUBJECT}"`), pool("other-pool", `assertion.sub == '${OTHER}'`)];
    world.gcp.bindings.push(
      { role: "roles/browser", members: [principal("acme-pool")] },
      { role: "roles/editor", members: [`principalSet://iam.googleapis.com/${poolPath("acme-pool")}/*`] },
      { role: "roles/storage.admin", members: [`principalSet://iam.googleapis.com/${poolPath("acme-pool")}/attribute.user_id/usr_1`] },
      { role: "roles/run.admin", members: [principal("acme-pool", OTHER), `principalSet://iam.googleapis.com/${poolPath("other-pool")}/*`] },
    );
    world.gcp.ancestors = { "folder/1": [{ role: "roles/logging.viewer", members: [principal("acme-pool")] }] };
    const before = structuredClone(world.gcp);
    const { writes, result } = run("gcp");
    expect(writes).toEqual([]);
    expect(world.gcp).toEqual(before);
    expect(result()).toMatchObject({ hidden: false, undecided: 0 });
    expect(result().candidates).toEqual([wanted("acme-pool", { created: false, permissions: ["roles/browser", "roles/editor", "roles/logging.viewer", "roles/storage.admin"] })]);
  });

  it("サービスアカウントを通す形は、アドレスとそのロールを返す。直に使う形もあれば、別の候補にする", () => {
    const email = "deploy@acme-prod.iam.gserviceaccount.com";
    world.gcp.pools = [pool("acme-pool")];
    world.gcp.accounts = [
      { email, bindings: [{ role: "roles/iam.workloadIdentityUser", members: [`principalSet://iam.googleapis.com/${poolPath("acme-pool")}/*`] }] },
      { email: "unused@acme-prod.iam.gserviceaccount.com", bindings: [] },
    ];
    world.gcp.bindings.push({ role: "roles/editor", members: [`serviceAccount:${email}`] });
    expect(run("gcp").result().candidates).toEqual([wanted("acme-pool", { service_account: email, permissions: ["roles/editor"] })]);
    world.gcp.bindings.push({ role: "roles/viewer", members: [principal("acme-pool")] });
    expect(run("gcp").result().candidates).toEqual([
      wanted("acme-pool", { service_account: null, permissions: [`roles/iam.workloadIdentityUser (${email})`, "roles/viewer"] }),
      wanted("acme-pool", { service_account: email, permissions: ["roles/editor", "roles/viewer"] }),
    ]);
  });

  it.each([
    ["組織", () => void (world.gcp.ancestors = { "organization/1": null })],
    ["サービスアカウント", () => void (world.gcp.accounts = [{ email: "deploy@acme-prod.iam.gserviceaccount.com", bindings: null }])],
  ])("読めない%sがあれば、ほかにも権限があるかもしれない印を返す", (_label, hide) => {
    world.gcp.pools = [pool("acme-pool")];
    hide();
    const { stderr, result } = run("gcp");
    expect(result().hidden).toBe(true);
    expect(stderr).toContain("[hidden]");
  });

  it("無効か削除済みか、読めない条件のプロバイダは使わない。削除済みのプールの名前は避ける", () => {
    run("gcp");
    const id = world.gcp.pools[0]!.name.split("/").at(-1)!;
    world.gcp.pools = [pool(id, undefined, { state: "DELETED" }), pool("disabled", undefined, { disabled: true }), pool("odd", `assertion.sub.startsWith('team_acme')`)];
    const { result } = run("gcp");
    expect(result()).toMatchObject({ undecided: 1, candidates: [{ value: `//iam.googleapis.com/${poolPath(`${id}-2`)}/providers/nd-factory`, created: true }] });
  });

  it("2 つ目のプロジェクトでも通り、1 つ目のプールと権限を変えない", () => {
    run("gcp", { subject: OTHER });
    const before = structuredClone(world.gcp);
    expect(run("gcp").result().candidates).toHaveLength(1);
    expect(world.gcp.pools[0]).toEqual(before.pools[0]);
    expect(world.gcp.bindings.slice(0, before.bindings.length)).toEqual(before.bindings);
    expect(world.gcp.pools).toHaveLength(2);
  });

  it("権限の不足と、課金・プロジェクトの無いことを見分ける", () => {
    world.faults["iam workload-identity-pools create"] = { message: "ERROR: (gcloud) PERMISSION_DENIED: Permission 'iam.workloadIdentityPools.create' denied on resource '//iam.googleapis.com/projects/acme-prod'", times: 9 };
    const denied = run("gcp");
    expect([denied.status, denied.stdout]).toEqual([1, ""]);
    expect(denied.stderr).toContain("[stopped] [stepPool]");
    expect(denied.stderr).toMatch(/\[denied\] iam\.workloadIdentityPools\.create\s*\n/);
    world.gcp.services = [];
    world.faults["services enable"] = { message: "ERROR: (gcloud) FAILED_PRECONDITION: Billing account for project is not found. Billing must be enabled", times: 9 };
    expect(run("gcp").stderr).toContain("[billing]");
    world.gcp.id = "";
    world.faults["projects list"] = { message: "ERROR: (gcloud) You do not currently have an active account selected. Please run: gcloud auth login", times: 9 };
    expect(run("gcp").stderr).toContain("[login]");
  });
});

it.each(["aws", "gcp"] as const)("返す文字に、認証とログインした人の情報を入れない（%s）", (cloud) => {
  const text = JSON.stringify(run(cloud).result());
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("ops@example.com");
});
