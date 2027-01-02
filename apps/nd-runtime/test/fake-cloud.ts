import { existsSync, mkdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// 準備のスクリプトのテストが使う、偽の aws と gcloud。`node fake-cloud.ts <aws か gcloud> <引数>` で打つ。
// 様子は環境変数 ND_FAKE_CLOUD の JSON に持ち、打たれた引数を calls に足す。知らない操作は失敗にする

type Binding = { role: string; members: string[] };
export type Role = { RoleName: string; Arn: string; AssumeRolePolicyDocument: unknown; tags: { Key: string; Value: string }[]; attached: string[]; inline: string[] };
type Provider = { name: string; state: string; oidc: { issuerUri: string }; attributeMapping: Record<string, string>; attributeCondition?: string };
export type Pool = { name: string; state: string; disabled?: boolean; description: string; providers: Provider[] };
export type World = {
  calls: string[][];
  /** あれば、ログインするまでほかの操作を断る。code はページに出るコード、secret はログインが HOME に書く認証 */
  signIn?: { code: string; secret: string };
  /** 操作ごとの失敗。done なら、操作を済ませてから失敗する。times の回数だけ失敗する */
  faults: Record<string, { message: string; done?: boolean; times: number }>;
  aws: { account: string; providers: { arn: string; clients: string[] }[]; roles: Role[] };
  /** フォルダと組織の権限は「種類/番号」で引く。null は読めない */
  gcp: { number: string; id: string; services: string[]; pools: Pool[]; bindings: Binding[]; ancestors: Record<string, Binding[] | null>; accounts: { email: string; bindings: Binding[] | null }[] };
};

type Flags = Readonly<Record<string, string>>;
class CloudError extends Error {}

/** 位置で渡す語と、--name=値 か --name 値 */
function parsed(args: readonly string[]): { words: string[]; flags: Flags } {
  const words: string[] = [];
  const flags: Record<string, string> = {};
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!;
    if (!arg.startsWith("--")) words.push(arg);
    else if (arg.includes("=")) flags[arg.slice(2, arg.indexOf("="))] = arg.slice(arg.indexOf("=") + 1);
    else if (args[k + 1] === undefined || args[k + 1]!.startsWith("--")) flags[arg.slice(2)] = "";
    else flags[arg.slice(2)] = args[++k]!;
  }
  return { words, flags };
}

const tagOf = (text: string) => ({ Key: /Key=([^,]+)/.exec(text)![1]!, Value: /Value=(.+)/.exec(text)![1]! });

function aws({ aws: cloud }: World, operation: string, flags: Flags): unknown {
  const role = () => {
    const found = cloud.roles.find(({ RoleName }) => RoleName === flags["role-name"]);
    if (found === undefined) throw new CloudError("An error occurred (NoSuchEntity) when calling the operation: The role cannot be found.");
    return found;
  };
  switch (operation) {
    case "sts get-caller-identity":
      if (flags["query"] === "Arn") return `arn:aws:iam::${cloud.account}:user/ops`;
      return { UserId: "AIDAEXAMPLE", Account: cloud.account, Arn: `arn:aws:iam::${cloud.account}:user/<ops@example.com>` };
    case "iam get-open-id-connect-provider": {
      const found = cloud.providers.find(({ arn }) => arn === flags["open-id-connect-provider-arn"]);
      if (found === undefined) throw new CloudError("An error occurred (NoSuchEntity) when calling the GetOpenIDConnectProvider operation: not found");
      return { ClientIDList: found.clients };
    }
    case "iam list-roles":
      return { Roles: cloud.roles.map(({ RoleName, Arn, AssumeRolePolicyDocument }) => ({ RoleName, Arn, AssumeRolePolicyDocument })) };
    case "iam list-attached-role-policies":
      return { AttachedPolicies: role().attached.map((PolicyArn) => ({ PolicyArn, PolicyName: PolicyArn.split("/").at(-1) })) };
    case "iam list-role-policies":
      return { PolicyNames: role().inline };
    case "iam list-role-tags":
      return { Tags: role().tags };
    case "iam create-open-id-connect-provider":
      cloud.providers.push({ arn: `arn:aws:iam::${cloud.account}:oidc-provider/${flags["url"]!.replace("https://", "")}`, clients: [flags["client-id-list"]!] });
      return {};
    case "iam create-role": {
      const name = flags["role-name"]!;
      if (cloud.roles.some(({ RoleName }) => RoleName === name)) throw new CloudError("An error occurred (EntityAlreadyExists) when calling the CreateRole operation");
      const made: Role = { RoleName: name, Arn: `arn:aws:iam::${cloud.account}:role/${name}`, AssumeRolePolicyDocument: JSON.parse(flags["assume-role-policy-document"]!), tags: [tagOf(flags["tags"]!)], attached: [], inline: [] };
      cloud.roles.push(made);
      return { Role: { RoleName: made.RoleName, Arn: made.Arn } };
    }
    case "iam attach-role-policy":
      role().attached = [...new Set([...role().attached, flags["policy-arn"]!])];
      return undefined;
    case "iam tag-role": {
      const tag = tagOf(flags["tags"]!);
      role().tags = [...role().tags.filter(({ Key }) => Key !== tag.Key), tag];
      return undefined;
    }
    default:
      throw new CloudError(`unknown operation: ${operation}`);
  }
}

function gcloud({ gcp: cloud }: World, operation: string, rest: readonly string[], flags: Flags): unknown {
  const poolName = (id: string) => `projects/${cloud.number}/locations/global/workloadIdentityPools/${id}`;
  const pool = (id: string) => {
    const found = cloud.pools.find(({ name }) => name === poolName(id));
    if (found === undefined) throw new CloudError("ERROR: (gcloud) NOT_FOUND: Requested entity was not found.");
    return found;
  };
  const ancestor = (key: string) => {
    const bindings = cloud.ancestors[key];
    if (bindings == null) throw new CloudError(`ERROR: (gcloud) [ops@example.com] does not have permission to access ${key} (or it may not exist): The caller does not have permission`);
    return { bindings };
  };
  switch (operation) {
    case "config get-value project":
      return cloud.id;
    case "projects describe":
      return { projectNumber: cloud.number, projectId: cloud.id };
    case "services list":
      return cloud.services.map((name) => ({ config: { name }, state: "ENABLED" }));
    case "services enable":
      cloud.services.push(...rest);
      return undefined;
    case "projects get-iam-policy":
      return { bindings: cloud.bindings };
    case "projects get-ancestors":
      return [{ id: cloud.id, type: "project" }, ...Object.keys(cloud.ancestors).map((key) => ({ type: key.split("/")[0], id: key.split("/")[1] }))];
    case "resource-manager folders get-iam-policy":
      return ancestor(`folder/${rest[0]}`);
    case "organizations get-iam-policy":
      return ancestor(`organization/${rest[0]}`);
    case "iam service-accounts list":
      return cloud.accounts.map(({ email }) => ({ email }));
    case "iam service-accounts get-iam-policy": {
      const { bindings } = cloud.accounts.find(({ email }) => email === rest[0])!;
      if (bindings === null) throw new CloudError("ERROR: (gcloud) PERMISSION_DENIED: Permission 'iam.serviceAccounts.getIamPolicy' denied on resource");
      return { bindings };
    }
    case "iam workload-identity-pools list":
      if (!cloud.services.includes("iam.googleapis.com")) throw new CloudError("ERROR: (gcloud) PERMISSION_DENIED: SERVICE_DISABLED");
      return cloud.pools.map(({ providers: _, ...shown }) => shown);
    case "iam workload-identity-pools create":
      if (cloud.pools.some(({ name }) => name === poolName(rest[0]!))) throw new CloudError("ERROR: (gcloud) ALREADY_EXISTS: Requested entity already exists");
      cloud.pools.push({ name: poolName(rest[0]!), state: "ACTIVE", description: flags["description"]!, providers: [] });
      return undefined;
    case "iam workload-identity-pools update":
      pool(rest[0]!).description = flags["description"]!;
      return undefined;
    case "iam workload-identity-pools providers list":
      return pool(flags["workload-identity-pool"]!).providers;
    case "iam workload-identity-pools providers create-oidc": {
      const parent = pool(flags["workload-identity-pool"]!);
      parent.providers.push({
        name: `${parent.name}/providers/${rest[0]}`,
        state: "ACTIVE",
        oidc: { issuerUri: flags["issuer-uri"]! },
        attributeMapping: Object.fromEntries(flags["attribute-mapping"]!.split(",").map((pair) => pair.split("=") as [string, string])),
        attributeCondition: flags["attribute-condition"]!,
      });
      return undefined;
    }
    case "projects add-iam-policy-binding":
      if (flags["condition"] !== "None") throw new CloudError("ERROR: (gcloud) Adding a binding without specifying a condition is prohibited in non-interactive mode");
      cloud.bindings.push({ role: flags["role"]!, members: [flags["member"]!] });
      return { bindings: cloud.bindings };
    default:
      throw new CloudError(`unknown operation: ${operation}`);
  }
}

// 3 語以上の操作。ほかは初めの 2 語が操作で、残りは位置で渡す名前
const LONG_OPERATIONS = ["config get-value project", "resource-manager folders get-iam-policy", "iam service-accounts list", "iam service-accounts get-iam-policy", "iam workload-identity-pools providers list", "iam workload-identity-pools providers create-oidc", "iam workload-identity-pools list", "iam workload-identity-pools create", "iam workload-identity-pools update"];

// ---- ログイン。認証は HOME の下に書き、外すと消す ----

const AWS_URL = "https://signin.example.com/v1/authorize?state=EXAMPLE";
const PORTAL_URL = "https://example.awsapps.com/start/#/device";
const GOOGLE_URL = "https://accounts.example.com/o/oauth2/auth?state=EXAMPLE";
const held = (place: string): string => join(process.env["HOME"]!, place);
const LOGINS = { aws: held(".aws/login/cache/login.json"), portal: held(".aws/sso/cache/token.json"), gcloud: held(".config/gcloud/credentials.db") };
const keepLogin = (path: string, secret: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ accessToken: secret }));
};
/** 標準入力の 1 行。閉じられるまで待たない */
function readLine(): string {
  const byte = Buffer.alloc(1);
  let line = "";
  while (readSync(0, byte, 0, 1, null) === 1 && byte[0] !== 10) line += byte.toString("latin1");
  return line;
}
function askCode({ code, secret }: NonNullable<World["signIn"]>, url: string, path: string): string {
  process.stdout.write(`Please visit the following URL:\n\n${url}\n\nEnter the code: `);
  if (readLine() !== code) throw new CloudError("ERROR: invalid_grant");
  keepLogin(path, secret);
  // 本物の CLI の出力に認証が出ても、外へ流れないことを見る
  return `logged in with ${secret}`;
}

/** ログインに関わる操作の答え。関わらない操作なら null */
function signedIn(world: World, cli: string, operation: string, flags: Flags): { readonly answer: unknown } | null {
  const { signIn } = world;
  if (signIn === undefined) return null;
  const { secret } = signIn;
  switch (`${cli} ${operation}`) {
    case "aws login":
      return { answer: askCode(signIn, AWS_URL, LOGINS.aws) };
    case "aws sso login":
      process.stdout.write(`Please visit the following URL:\n\n${PORTAL_URL}\n\nThen enter the code:\n\nABCD-EFGH\n\n${PORTAL_URL}?user_code=ABCD-EFGH\n`);
      keepLogin(LOGINS.portal, secret);
      return { answer: undefined };
    case "gcloud auth login":
      return { answer: askCode(signIn, GOOGLE_URL, LOGINS.gcloud) };
    case "aws logout":
      rmSync(LOGINS.aws, { force: true });
      return { answer: undefined };
    case "aws sso logout":
      rmSync(LOGINS.portal, { force: true });
      return { answer: undefined };
    case "gcloud auth list":
      return { answer: existsSync(LOGINS.gcloud) ? "ops@example.com" : "" };
    case "gcloud auth revoke":
      rmSync(LOGINS.gcloud);
      return { answer: undefined };
    case "gcloud config get-value":
      return { answer: "ops@example.com" };
    case "gcloud projects list":
      return { answer: [{ projectId: world.gcp.id, name: "Acme" }] };
    case "aws sso list-accounts":
    case "aws sso list-account-roles": {
      if (readFileSync(flags["access-token"]!.replace("file://", ""), "utf8") !== secret) throw new CloudError("UnauthorizedException");
      if (operation === "sso list-accounts") return { answer: { accountList: [{ accountId: world.aws.account, accountName: "acme" }] } };
      return { answer: { roleList: ["Admin", "Reader"].map((roleName) => ({ roleName, accountId: flags["account-id"] })) } };
    }
    default: {
      const config = held(".aws/config");
      const isPortal = existsSync(LOGINS.portal) && existsSync(config) && readFileSync(config, "utf8").includes("sso_role_name = Admin");
      if (cli === "aws" ? existsSync(LOGINS.aws) || isPortal : existsSync(LOGINS.gcloud)) return null;
      throw new CloudError(cli === "aws" ? "Unable to locate credentials" : "ERROR: gcloud auth login");
    }
  }
}

function main(path: string, cli: string, args: readonly string[]): void {
  const world = JSON.parse(readFileSync(path, "utf8")) as World;
  const { words, flags } = parsed(args);
  const line = words.join(" ");
  const operation = LONG_OPERATIONS.find((name) => line === name || line.startsWith(`${name} `)) ?? words.slice(0, 2).join(" ");
  world.calls.push([cli, ...args]);
  const fault = world.faults[operation];
  const failing = fault !== undefined && fault.times > 0;
  if (failing) fault.times -= 1;
  try {
    if (failing && fault.done !== true) throw new CloudError(fault.message);
    const session = signedIn(world, cli, operation, flags);
    const answer = session !== null ? session.answer : cli === "aws" ? aws(world, operation, flags) : gcloud(world, operation, words.slice(operation.split(" ").length), flags);
    if (failing) throw new CloudError(fault.message);
    // 本物の CLI と同じく、進み具合を標準エラー出力へ書く
    process.stderr.write("Updated.\n");
    if (answer !== undefined) process.stdout.write(typeof answer === "string" ? `${answer}\n` : `${JSON.stringify(answer, null, 2)}\n`);
  } catch (error) {
    if (!(error instanceof CloudError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 254;
  } finally {
    writeFileSync(path, JSON.stringify(world));
  }
}

const [path, [cli, ...args]] = [process.env["ND_FAKE_CLOUD"], process.argv.slice(2)];
if (path !== undefined && cli !== undefined) main(path, cli, args);
