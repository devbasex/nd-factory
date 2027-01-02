import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { CloudSetupOrder, CloudSetupReport } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudSetupManager } from "../src/cloud-setups.ts";
import { createCommandRunner, createStreamRunner } from "../src/command.ts";
import { readSessionFiles, sessionImageTags } from "../src/session-image.ts";
import { manager } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";
import { LOGIN_CODE, LOGIN_SECRET, setupDocker, type SetupDocker } from "./fixtures/setup-docker.ts";
import { MACHINE_ID } from "./support.ts";

// クラウドの自動設定の、準備のコンテナ（docs/nd-factory/detail/secrets.md の「自動設定の準備のコンテナ」）。
// 準備のスクリプトとログインのコマンドを、偽の aws と gcloud で本当に動かす。サーバーの保存までの通しは apps/api/test/cloud-setup.integration.test.ts にある

const ID = "cst_01935b4e-7c2a-7d10-8f3e-00000000c501";
const ISSUER = "https://api.example.com/oidc/cloud";
const SUBJECT = "team_acme:prj_web";
const PORTAL = { start_url: "https://example.awsapps.com/start", region: "us-west-2" };
const BOX = `nd-cloud-${ID}`;

useSessionRoot();
let docker: SetupDocker;
/** 利用者が自分で使っているログインの置き場 */
let home: string;
const OWN = [".aws/credentials", ".config/gcloud/credentials.db"];
beforeEach(() => {
  docker = setupDocker();
  home = mkdtempSync(join(tmpdir(), "nd-own-home-"));
  for (const path of OWN) {
    mkdirSync(join(home, path, ".."), { recursive: true });
    writeFileSync(join(home, path), `own ${path}`);
  }
  vi.stubEnv("HOME", home);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  docker.remove();
  rmSync(home, { recursive: true, force: true });
});

function runtime() {
  const problems: string[] = [];
  let arrived = (): void => undefined;
  const sessions = manager(docker.base, { docker: docker.runner });
  const setups = createCloudSetupManager({
    docker: docker.runner,
    stream: docker.stream,
    containers: sessions,
    isOn: () => true,
    now: () => Date.now(),
    onReport: () => arrived(),
    onProblem: (reason) => problems.push(reason),
  });
  const told: CloudSetupReport[] = [];
  /** `kind` の知らせが出るまで、知らせを受け取り続ける */
  const until = async <K extends CloudSetupReport["kind"]>(kind: K): Promise<Extract<CloudSetupReport, { kind: K }>> => {
    for (;;) {
      const next = new Promise<void>((resolve) => (arrived = resolve));
      const [report] = setups.reports();
      if (report === undefined) await next;
      else {
        told.push(report);
        setups.sent(report, false);
        if (report.kind === kind) return report as Extract<CloudSetupReport, { kind: K }>;
        if (report.kind === "failed") throw new Error(`失敗した: ${report.problem} ${problems.join()}`);
      }
    }
  };
  const order = (fields: object): void => setups.accept([{ setup_id: ID, ...fields } as CloudSetupOrder]);
  const start = (cloud: CloudName = "aws", portal: typeof PORTAL | null = null): void => order({ kind: "start", cloud, portal, issuer: ISSUER, subject: SUBJECT, expires_at: new Date(Date.now() + 1_800_000).toISOString() });
  const paste = async (code = LOGIN_CODE): Promise<void> => {
    const { public_key } = await until("waiting");
    order({ kind: "code", sealed: await sealCode(public_key!, code) });
  };
  const apply = async (): Promise<Extract<CloudSetupReport, { kind: "checked" }>["check"]> => {
    const { check } = await until("checked");
    order({ kind: "apply", seen: check.seen, candidate: null });
    return check;
  };
  return { setups, sessions, problems, told, until, order, start, paste, apply };
}
/** 準備のコンテナが無く、利用者のログインは初めのまま */
const expectClean = (): void => {
  expect([...docker.boxes.keys()]).toEqual([]);
  expect(OWN.map((path) => readFileSync(join(home, path), "utf8"))).toEqual(OWN.map((path) => `own ${path}`));
};
const loggedOut = (word: string): boolean => docker.world().calls.some((call) => call.join(" ").startsWith(word));

describe("終わり方によらず、準備のログインを残さない", () => {
  it.each([
    ["aws", "aws logout"],
    ["gcp", "gcloud auth revoke"],
  ] as const)("成功: %s のログインを外してコンテナを消してから、結果を知らせる。認証は引数にも知らせにも出ない", async (cloud, out) => {
    const at = runtime();
    at.start(cloud);
    await at.paste();
    await at.apply();
    const { result } = await at.until("result");
    expectClean();
    expect(result.candidates).toMatchObject([{ created: true }]);
    expect(at.told.findLast((report) => report.kind === "step")).toMatchObject({ step: "save" });
    expect(loggedOut(out)).toBe(true);
    for (const secret of [LOGIN_CODE, LOGIN_SECRET]) expect(JSON.stringify([docker.calls, at.told, at.problems])).not.toContain(secret);
  });

  it("会社のアクセスポータル: 選んだアカウントとロールで作り、ログインを外す", async () => {
    const at = runtime();
    at.start("aws", PORTAL);
    expect(await at.until("waiting")).toMatchObject({ user_code: "ABCD-EFGH", public_key: null, url: expect.stringContaining("user_code=ABCD-EFGH") });
    const { targets } = await at.until("choosing");
    expect(targets.map(({ role }) => role)).toEqual(["Admin", "Reader"]);
    at.order({ kind: "check", target: { target_id: targets[0]!.target_id, role: "Admin" } });
    await at.apply();
    await at.until("result");
    expectClean();
    expect(loggedOut("aws sso logout")).toBe(true);
    expect(JSON.stringify([docker.calls, docker.world().calls, at.told])).not.toContain(LOGIN_SECRET);
  });

  it("失敗: 権限が足りずに止まったら、片付けてから理由を知らせる", async () => {
    docker.change((world) => (world.faults["iam create-role"] = { message: "An error occurred (AccessDenied): not authorized to perform: iam:CreateRole", times: 9 }));
    const at = runtime();
    at.start();
    await at.paste();
    await at.apply();
    await expect(at.until("result")).rejects.toThrow("denied");
    expectClean();
    expect(loggedOut("aws logout")).toBe(true);
    // 止まった段と、足りない権限の名前
    expect(at.told.flatMap((report) => (report.kind === "step" ? [report.step] : [])).at(-1)).toBe("role");
    expect(at.told.at(-1)).toMatchObject({ kind: "failed", problem: "denied", missing_permissions: ["iam:CreateRole"] });
  });

  it("取り消し: ログインの後に止めても、外してから止め終えたと知らせる", async () => {
    const at = runtime();
    at.start("gcp");
    await at.paste();
    await at.until("checked");
    at.order({ kind: "stop" });
    await at.until("stopped");
    expectClean();
    expect(loggedOut("gcloud auth revoke")).toBe(true);
  });

  it("時間切れ: 人が確かめないまま全体の期限を過ぎたら、片付ける", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const at = runtime();
    at.start();
    await at.paste();
    await at.until("checked");
    vi.advanceTimersByTime(1_800_000);
    await at.setups.idle();
    expectClean();
    expect(loggedOut("aws logout")).toBe(true);
    expect(at.setups.busy()).toBe(false);
  });
});

it("nd ランタイムが途中で落ちても、次に起きたときに、残りのログインを外してコンテナを消し、準備を失敗で閉じる", async () => {
  const before = runtime();
  before.start("gcp");
  await before.paste();
  await before.until("checked");
  expect([...docker.boxes.keys()]).toEqual([BOX]);

  const after = runtime();
  after.setups.refresh();
  await after.setups.idle();
  expectClean();
  expect(loggedOut("gcloud auth revoke")).toBe(true);
  expect(after.setups.reports()).toEqual([{ setup_id: ID, kind: "failed", problem: "other" }]);
});

it("プロジェクトの Dockerfile から作ったイメージがあっても、共通のイメージだけで、何もマウントせずに準備する", async () => {
  for (const tag of ["nd-project:0123456789ab", "nd-project:latest"]) docker.base.images.add(tag);
  const at = runtime();
  at.start();
  await at.until("waiting");
  const [args] = docker.made;
  expect(docker.made).toHaveLength(1);
  expect(args).toContain(sessionImageTags(await readSessionFiles()).session);
  expect(args?.join(" ")).not.toMatch(/nd-project|--mount|--volume/);
  at.order({ kind: "stop" });
  await at.until("stopped");
});

it("既にあるロールを使うと、今付いている権限が、確かめと結果の両方に入る", async () => {
  docker.change(({ aws }) => {
    const host = ISSUER.replace("https://", "");
    const arn = `arn:aws:iam::${aws.account}:oidc-provider/${host}`;
    aws.providers.push({ arn, clients: ["sts.amazonaws.com"] });
    const trust = { Statement: [{ Effect: "Allow", Principal: { Federated: arn }, Action: "sts:AssumeRoleWithWebIdentity", Condition: { StringEquals: { [`${host}:aud`]: "sts.amazonaws.com", [`${host}:sub`]: SUBJECT } } }] };
    aws.roles.push({ RoleName: "example", Arn: `arn:aws:iam::${aws.account}:role/example`, AssumeRolePolicyDocument: trust, tags: [], attached: ["arn:aws:iam::aws:policy/AdministratorAccess"], inline: ["extra"] });
  });
  const at = runtime();
  at.start();
  await at.paste();
  const check = await at.apply();
  const { result } = await at.until("result");
  const held = [{ created: false, permissions: ["AdministratorAccess", "inline:extra"] }];
  expect([check.candidates, result.candidates]).toMatchObject([held, held]);
});

it("Google Cloud の既にあるプロバイダでも、今の権限と、読めない範囲があることが、確かめと結果に入る", async () => {
  docker.change(({ gcp }) => {
    const pool = `projects/${gcp.number}/locations/global/workloadIdentityPools/example`;
    gcp.pools.push({ name: pool, state: "ACTIVE", description: "", providers: [{ name: `${pool}/providers/example`, state: "ACTIVE", oidc: { issuerUri: ISSUER }, attributeMapping: { "google.subject": "assertion.sub" } }] });
    gcp.bindings.push({ role: "roles/editor", members: [`principalSet://iam.googleapis.com/${pool}/*`] });
    gcp.ancestors["folder/1"] = null;
  });
  const at = runtime();
  at.start("gcp");
  await at.paste();
  const check = await at.apply();
  const { result } = await at.until("result");
  const held = { hidden: true, candidates: [{ created: false, permissions: ["roles/editor"] }] };
  expect([check, result]).toMatchObject([held, held]);
});

describe("本物の Docker", () => {
  const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
  const sh = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 });
  afterEach(() => void sh("rm", "--force", BOX));

  it("準備のコンテナはメモリの上の置き場だけを持ち、次に起きた nd ランタイムが消す", async () => {
    const args = await runtime().sessions.cloudSetupArgs(BOX, 120);
    const common = sessionImageTags(await readSessionFiles()).session;
    // 共通のイメージの代わりに、道具のあるイメージで起こす。手順のファイルが無いので、待つコマンドだけを替える
    const made = sh(...args.slice(0, args.indexOf(common)), IMAGE, "sleep", "120");
    expect(made.status, made.stderr).toBe(0);
    expect(JSON.parse(sh("container", "inspect", BOX).stdout)).toMatchObject([{ Mounts: [], HostConfig: { Binds: null, AutoRemove: true, Tmpfs: { "/run/nd-secrets": expect.any(String) } } }]);
    expect(sh("exec", "--user", "1000", BOX, "sh", "-c", "echo login > /run/nd-secrets/token && df --output=fstype /run/nd-secrets | tail -1").stdout.trim()).toBe("tmpfs");

    const real = createCommandRunner("docker");
    const setups = createCloudSetupManager({ docker: real, stream: createStreamRunner("docker"), containers: manager(docker.base, { docker: real, machineId: MACHINE_ID }), isOn: () => true, now: () => Date.now(), onReport: () => undefined, onProblem: () => undefined });
    setups.refresh();
    await setups.idle();
    expect(sh("container", "inspect", BOX).status).not.toBe(0);
  });
});
