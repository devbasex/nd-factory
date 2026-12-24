import { type Settings, infraValues } from "@nd-factory/contracts/settings";
import { TABLES } from "@nd-factory/contracts/tables";
import { TAG_KEYS, appResourceNames, idpResponseUrl, resourceName } from "../lib/naming.ts";
import type { CostAllocationTagStatus, OrganizationManager, SaasMigrationStatus, Target } from "./aws-reader.ts";

// diff の出力の最後に出す、足りない設定の一覧。足りない設定があっても反映はでき、終了コードは変えない。
// 照らしは関数の配列で持ち、ほかの課題は MISSING_CHECKS へ照らしを足すだけにする。AWS は読むだけで書かない

export type MissingContext = {
  settings: Settings;
  target: Target;
  readCostAllocationTags: (target: Target, keys: string[]) => Promise<Record<string, CostAllocationTagStatus>>;
  readOrganizationManager: (target: Target) => Promise<OrganizationManager>;
  readGetAzsCount: (target: Target) => Promise<number>;
  readSaasMigration: (target: Target, tables: { saas: string; users: string }) => Promise<SaasMigrationStatus>;
};

// key は照らしの種類（テストと後の課題が行を見分ける）。text は利用者へ出す 1 行
export type MissingItem = { key: string; text: string };

// label は利用者へ出す照らしの名前（照らしが投げたときの「<label> を確かめられない」の行に使う）
export type MissingCheck = { label: string; run: (ctx: MissingContext) => Promise<MissingItem[]> };

const IDP_DOC = "docs/operations/idp-and-apps.md";

async function checkGoogleClientId(ctx: MissingContext): Promise<MissingItem[]> {
  if (ctx.settings.login.google.client_id) return [];
  return [
    {
      key: "google_client_id",
      text: `Google のクライアントの ID が無い。フロントはログインの設定を待つ。${IDP_DOC} の順でクライアントを作り、設定のファイルの login.google.client_id に書いて diff と deploy を打ち直す`,
    },
  ];
}

// login.github があっても client_id が無い間は、スタックは秘密の器だけを作り、GitHub の IdP を作らない
async function checkGithubClientId(ctx: MissingContext): Promise<MissingItem[]> {
  const github = ctx.settings.login.github;
  if (!github || github.client_id) return [];
  const callback = idpResponseUrl(ctx.settings, ctx.target.region);
  const secret = appResourceNames(ctx.settings).githubSecret;
  return [
    {
      key: "github_client_id",
      text: `GitHub の OAuth App の client ID が無い。GitHub でのサインインはまだ使えない。${IDP_DOC} の「GitHub の OAuth App」の順で App を作り、Authorization callback URL に ${callback} を登録し、client secret を秘密の器 ${secret} に入れる。その後に設定のファイルの login.github.client_id に書いて diff と deploy を打ち直す`,
    },
  ];
}

// github_app があっても app が無い間は、スタックは秘密の器だけを作り、プロジェクトにリポジトリを登録できない
async function checkGithubApp(ctx: MissingContext): Promise<MissingItem[]> {
  const github = ctx.settings.github_app;
  if (github?.app) return [];
  const names = appResourceNames(ctx.settings);
  const next = github
    ? `${IDP_DOC} の「GitHub App」の順で App を作り、client secret を秘密の器 ${names.githubAppClientSecret} に、秘密鍵を ${names.githubAppPrivateKey} に入れ、設定のファイルの github_app.app を書いて diff と deploy を打ち直す`
    : `設定のファイルに github_app: {} を書いて deploy し、できた秘密の器へ ${IDP_DOC} の「GitHub App」の順で値を入れる`;
  return [{ key: "github_app", text: `リポジトリの GitHub App の設定が無い。プロジェクトを作れない。${next}` }];
}

// web_push があっても public_key が無い間は、スタックは秘密鍵の器だけを作り、フロントはこの端末を通知先に足せない
async function checkWebPush(ctx: MissingContext): Promise<MissingItem[]> {
  const webPush = ctx.settings.web_push;
  // 書いていなければ Web Push を使わない設置
  if (!webPush || webPush.public_key) return [];
  return [
    {
      key: "web_push",
      text: `Web Push の公開鍵が無い。通知を端末へ送れない。docs/operations/settings.md の「Web Push」の順で VAPID の鍵の組を作り、秘密鍵を秘密の器 ${appResourceNames(ctx.settings).webPushPrivateKey} に入れ、設定のファイルの web_push.public_key に公開鍵を書いて diff と deploy を打ち直す`,
    },
  ];
}

// タグを有効にする先。組織のメンバーのアカウントでは有効にできないため、組織の管理のアカウントを示す
function activationTarget(org: OrganizationManager): string {
  if (org === "unknown") return "組織に入っていなければこのアカウント、組織のメンバーなら組織の管理のアカウント";
  if (!org.member) return "このアカウント（請求の画面のコスト配分タグ）";
  return `${managerName(org.managementAccount)}（メンバーのアカウントでは有効にできない）`;
}

function managerName(id: string | null): string {
  return id ? `組織の管理のアカウント ${id}` : "組織の管理のアカウント";
}

const RETRY_WITH_PERMISSION = "ce:ListCostAllocationTags を許した profile で diff を打ち直す";

function askManager(id: string | null): string {
  const who = id ? `組織の管理のアカウント ${id} に` : "組織の管理のアカウントに";
  return `${who}タグの有効化を確かめて頼む（メンバーのアカウントでは権限を足しても有効にできない）。頼めなければ設定のファイルの budget.scope を account にする`;
}

// タグを読めないときの次の操作。権限の不足と組織の制限は SDK の例外では分けられないため、組織の読みで分ける
function unreadableAction(org: OrganizationManager): string {
  if (org === "unknown") {
    return `組織に入っていなければ ${RETRY_WITH_PERMISSION}。組織のメンバーなら${askManager(null)}`;
  }
  if (!org.member) return RETRY_WITH_PERMISSION;
  return askManager(org.managementAccount);
}

async function checkCostAllocationTags(ctx: MissingContext): Promise<MissingItem[]> {
  if (infraValues(ctx.settings).budgetScope !== "tags") return [];
  const keys = [...TAG_KEYS];
  let statuses: Record<string, CostAllocationTagStatus>;
  try {
    statuses = await ctx.readCostAllocationTags(ctx.target, keys);
  } catch {
    const org = await ctx.readOrganizationManager(ctx.target);
    return [
      {
        key: "cost_allocation_tags",
        text: `コスト配分タグ ${keys.join("・")} が有効かを確かめられない。有効でなければ予算は 0 を数え続け、予算の知らせは鳴らない。次の操作: ${unreadableAction(org)}`,
      },
    ];
  }
  const notActive = keys.filter((k) => statuses[k] !== "Active");
  if (notActive.length === 0) return [];
  // Missing は請求の画面のコスト配分タグの一覧にキーが無いことだけを示す。タグの付いた資源がまだ無いときのほか、
  // 資源はあるが一覧への反映を待っているとき（資源ができてから最大 24 時間）も Missing になるため、両方の次の操作を示す
  const missing = notActive.filter((k) => statuses[k] === "Missing");
  const wait =
    missing.length > 0
      ? `${missing.join("・")} は請求の画面のコスト配分タグの一覧にまだ出ていないため、まだ有効にできない。タグの付いた資源がまだ無ければ deploy で作り、すでにあれば一覧への反映を待つ（資源ができてから最大 24 時間）。一覧にキーが出てから有効にする。`
      : "";
  const org = await ctx.readOrganizationManager(ctx.target);
  return [
    {
      key: "cost_allocation_tags",
      text: `コスト配分タグ ${notActive.join("・")} が有効でない。有効になるまで予算は 0 を数え続け、予算の知らせは鳴らない。${wait}有効にする先: ${activationTarget(org)}。有効にできなければ設定のファイルの budget.scope を account にする（アカウントの全体を数える）`,
    },
  ];
}

async function checkOpsNotifyEmails(ctx: MissingContext): Promise<MissingItem[]> {
  if (infraValues(ctx.settings).opsEmails.length > 0) return [];
  return [
    {
      key: "ops_notify_emails",
      text: "運用の知らせの宛先が空。予算と運用の知らせがどこにも届かない。設定のファイルの ops.notify_emails に宛先のメールを書く",
    },
  ];
}

// AZ は Fn::GetAZs から 2 つ選ぶため、返す AZ が 2 つ未満だと反映がネットワークを作れずに止まる
const MIN_GET_AZS = 2;

// 値をシェルの 1 つの引数にする。安全な文字だけならそのまま、ほかは単一引用符で囲み、中の ' は '\'' にする
export function shellArg(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function checkGetAzs(ctx: MissingContext): Promise<MissingItem[]> {
  let count: number;
  try {
    count = await ctx.readGetAzsCount(ctx.target);
  } catch {
    return [
      {
        key: "get_azs",
        text: "Fn::GetAZs が返す AZ の数を確かめられない（ec2:DescribeSubnets・ec2:DescribeAvailabilityZones を許した profile で読む）",
      },
    ];
  }
  if (count >= MIN_GET_AZS) return [];
  return [
    {
      key: "get_azs",
      text: `Fn::GetAZs が返す AZ が ${count} つで、反映がネットワークを作れずに止まる。既定の VPC の別の AZ に既定のサブネットを作る（aws ec2 create-default-subnet --profile=${shellArg(ctx.target.profile)} --region=${shellArg(ctx.target.region)} --availability-zone <AZ>）か、既定のサブネットをすべて消す`,
    },
  ];
}

// 利用者が居るのに導入の時の移行が済んでいない環境では、SaaS 管理ページがだれにも出ないか、通知のトグルの値の無い人が On のまま残る
async function checkSaasMigration(ctx: MissingContext): Promise<MissingItem[]> {
  const names = { saas: resourceName(ctx.settings, TABLES.saas.suffix), users: resourceName(ctx.settings, TABLES.users.suffix) };
  if ((await ctx.readSaasMigration(ctx.target, names)) !== "pending") return [];
  return [
    {
      key: "saas_migration",
      text: `利用者が居るのに、導入の時の移行が済んでいない。済むまで、SaaS 管理ページがだれにも出ないか、通知のトグルが既定の Off にならない。アプリのスタックの反映の後にスケジュール ${appResourceNames(ctx.settings).saasMigrateSchedule} が自動で流し、失敗しても 1 時間ごとに流し直す。反映から 1 時間を過ぎても出るなら、docs/operations/saas-owner.md の「流れていないとき」の順で調べる`,
    },
  ];
}

export const MISSING_CHECKS: readonly MissingCheck[] = [
  { label: "Google のクライアントの ID", run: checkGoogleClientId },
  { label: "GitHub の OAuth App の client ID", run: checkGithubClientId },
  { label: "リポジトリの GitHub App", run: checkGithubApp },
  { label: "Web Push", run: checkWebPush },
  { label: "コスト配分タグ", run: checkCostAllocationTags },
  { label: "運用の知らせの宛先", run: checkOpsNotifyEmails },
  { label: "Fn::GetAZs が返す AZ の数", run: checkGetAzs },
  { label: "導入の時の移行", run: checkSaasMigration },
];

function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

// 照らしを順に打つ。1 つの照らしが投げても、ほかの照らしは続け、その照らしを「確かめられない」の 1 行にする
export async function collectMissingSettings(ctx: MissingContext, checks: readonly MissingCheck[]): Promise<MissingItem[]> {
  const items: MissingItem[] = [];
  for (const check of checks) {
    try {
      items.push(...(await check.run(ctx)));
    } catch (e) {
      items.push({
        key: "check_failed",
        text: `${check.label} を確かめられない（${errorText(e)}）。括弧の中の例外で原因を確かめる。AWS の読みの失敗なら profile の認証と通信を直し、権限が足りなければ docs/operations/setup.md の「足りない設定」の許しを足して diff を打ち直す`,
      });
    }
  }
  return items;
}

export function printMissingSettings(items: MissingItem[], out: (line: string) => void): void {
  if (items.length === 0) {
    out("足りない設定: 無し");
    return;
  }
  out("足りない設定:");
  for (const item of items) out(`  - ${item.text}`);
}
